import AVFoundation
import AppKit
import Carbon.HIToolbox

/// The voice loop: ⌘J -> speech-to-text -> Enter -> brain (Agent SDK) -> text-to-speech -> follow-up.
///
/// The microphone is only open while Bol is listening to you; the rest of the time it's released
/// for other apps. Main thread only.
final class Controller {
	enum ListenMode: Equatable {
		/// ⌘J pressed.
		case manual
		/// Right after a reply, no ⌘J needed.
		case followUp
		/// The dictation key: what you say is pasted into `app` (the app in front), not sent to Bol.
		case dictation(app: String?)
		/// ⌥⇧E: what to do with the text selected in `app`. The text itself isn't here, as modes are logged.
		case selection(app: String?)

		/// What's said goes to the conversation (not to an app, or about text in one).
		var isForBol: Bool {
			switch self {
			case .manual, .followUp: return true
			case .dictation, .selection: return false
			}
		}

		/// A finishing dictation goes to another app, even if the conversation changes.
		func shouldAbortOnStop(isFinishing: Bool) -> Bool {
			if case .dictation = self { return !isFinishing }
			return true
		}

		/// Esc or × while talking to Bol also stops the request it's working on; a dictation leaves it alone.
		func shouldStopWorkOnCancel(isWorking: Bool) -> Bool { isForBol && isWorking }
	}

	enum State: Equatable {
		case starting
		case idle
		case listening(ListenMode)
		/// A request is being typed in the voice bar.
		case typing
		case thinking
		/// Claude is working on text outside the conversation: a selection, or Polish.
		case rewriting
		/// Reading a reply aloud; `then` is what to listen for afterwards.
		case speaking(then: ListenMode?)

		/// `isInterruptible`: Bol may listen for you while it speaks (a trial, see hands-free.swift; false without it).
		/// `isWakeable`: Bol waits for its wake phrase (a trial too, see wake-phrase.swift).
		func needsMic(isInterruptible: Bool, isWakeable: Bool = false) -> Bool {
			switch self {
			case .listening: return true
			case .speaking: return isInterruptible
			case .idle, .thinking: return isWakeable
			case .starting, .typing, .rewriting: return false
			}
		}

		enum Dismissal { case cancelListening, closeTyping, cancelRewrite, stop, hide }

		var dismissal: Dismissal {
			switch self {
			case .listening: return .cancelListening
			case .typing: return .closeTyping
			case .rewriting: return .cancelRewrite
			case .thinking, .speaking: return .stop
			case .starting, .idle: return .hide
			}
		}
	}

	/// What the brain is doing with the last request.
	private enum BrainTask {
		case idle
		case working
	}

	/// One utterance being captured. Callbacks from an older one are ignored by identity.
	private final class Listening {
		let mode: ListenMode
		let session: SpeechToTextSession
		/// Nobody pressed a key to start it, so it may not be you talking.
		let isHandsFree: Bool
		/// The wake phrase started it: a pause sends it, and the phrase isn't part of it.
		let isWoken: Bool
		let startedAt = Date()
		var lastChangeAt = Date()
		var segments: [String] = []
		var interim = ""
		/// Batch transcribers give no live text, so speech is detected from the mic level.
		var hasHeardSpeech = false
		var isFinishing = false
		/// "Talk to Bol" on a thread waits for an already submitted dictation to paste.
		var isContinuingThread = false
		/// Shown on screen and ducking other apps. A dictation waits a moment first, since a quick
		/// fn shortcut (fn-Delete) is dropped and shouldn't flash the bar or dip the music.
		var isRevealed = true
		var tick: Timer?

		init(mode: ListenMode, session: SpeechToTextSession, isHandsFree: Bool, isWoken: Bool) {
			self.mode = mode
			self.session = session
			self.isHandsFree = isHandsFree
			self.isWoken = isWoken
		}

		var rawText: String {
			(segments + [interim]).joined(separator: " ")
				.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
				.trimmingCharacters(in: .whitespacesAndNewlines)
		}

		/// The utterance, or "" if it has no actual words.
		var commandText: String {
			var raw = rawText
			#if BOL_HANDS_FREE
				if isWoken { raw = WakeText.request(in: raw) }
			#endif
			let words = raw.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
			return words.isEmpty ? "" : raw
		}
	}

	/// Text Claude is working on outside the conversation. An answer to an older one is ignored by id.
	private struct Rewrite {
		enum Kind {
			case edit(TextSelection, instruction: String)
			/// `pid`: the app it's meant for.
			case polish(text: String, original: String, app: String?, pid: pid_t?)
		}

		let id = UUID().uuidString
		let kind: Kind
	}

	/// One reply being spoken. Callbacks from an older one are ignored by identity.
	final class Speech {
		/// What it answers, shown above it.
		let prompt: String
		var jobs: Set<String>

		init(prompt: String, jobs: Set<String>) {
			self.prompt = prompt
			self.jobs = jobs
		}

		func concerns(jobs stopped: Set<String>?) -> Bool {
			guard let stopped else { return !jobs.isEmpty }
			return !jobs.isEmpty && jobs.isSubset(of: stopped)
		}
	}

	var config: Config
	let audio = AudioCapture()
	let brain: BrainBridge
	let speaker = Speaker()
	let hud = HUD()
	let approvals = ApprovalCards()
	let computer = ComputerControl()
	let ducker = AudioDucker()
	let dictationKeys = DictationKeyMonitor()
	let dictations = DictationHistory()
	let routines = RoutinesModel(fetch: PlanUsage.fetch)
	let phones = PhonesModel()
	let undo = UndoModel()

	/// Fired on every state or activity change (menu bar icon + menu).
	var onStateChange: (() -> Void)?
	var onBrainState: ((BrainState) -> Void)?
	var onMCPStatus: ((MCPStatusReport) -> Void)?
	var onSkills: (([BrainBridge.Skill]) -> Void)?
	/// An MCP sign-in started (`isWaiting`) or ended, for Settings.
	var onMCPSignIn: ((_ name: String, _ isWaiting: Bool) -> Void)?
	/// You spelled a name for Bol ("Priyanka is spelled…").
	var onWordSpelled: ((String) -> Void)?

	private(set) var state = State.starting {
		didSet {
			if state != oldValue { Log.info(message: "state: \(oldValue) -> \(state)") }
			updateEscKey()
			updateEnterKeys()
			updateMic()
			updateDucking()
			onStateChange?()
			if state == .idle, !deferred.isEmpty {
				DispatchQueue.main.async { [weak self] in self?.showDeferredBackground() }
			}
		}
	}

	/// Something Bol brings back once you're free: a reply or a task's result.
	struct DeferredSpeech {
		enum Event {
			/// `isQuiet`: shown, not spoken, as it answers something typed.
			case result(
				prompt: String, text: String, isError: Bool, jobs: Set<String>, isTask: Bool = false,
				isQuiet: Bool = false)
		}

		var results: [Event] = []
		var announcement: (text: String, at: Date, jobs: Set<String>)?
		var isEmpty: Bool { results.isEmpty && announcement == nil }

		mutating func enqueue(command: BrainBridge.CommandResult, stops: ControlStops) {
			guard command.notificationSeq > stops.throughSeq else { return }
			results.append(
				.result(prompt: "Background command", text: command.text, isError: command.isError, jobs: []))
		}

		mutating func nextResult(state: State, isTranscribing: Bool) -> Event? {
			guard state == .idle, !isTranscribing, !results.isEmpty else { return nil }
			return results.removeFirst()
		}

		/// A thread switch also stops replies waiting for the microphone to become free.
		mutating func discardForeground(isKeepingAnswers: Bool = false) {
			announcement = nil
			guard !isKeepingAnswers else { return }
			results.removeAll { event in
				switch event {
				case .result(_, _, _, _, let isTask, _): return !isTask
				}
			}
		}

		/// Answered on its card before it could be asked out loud.
		mutating func discard(question: String, job: String?) {
			results.removeAll { event in
				switch event {
				case .result(_, let text, _, let owners, let isTask, _):
					return text == question && (job.map { owners.contains($0) } ?? !isTask)
				}
			}
		}

		/// Voice Stop clears everything. Menu Stop addresses jobs by id, even across duplicate names.
		mutating func discard(jobs: Set<String>?) {
			guard let jobs else {
				self = DeferredSpeech()
				return
			}
			// Keep the remaining owners so separate menu stops can retire them one at a time.
			results = results.compactMap { event in
				switch event {
				case .result(let prompt, let text, let isError, let owners, let isTask, let isQuiet):
					guard !owners.isDisjoint(with: jobs) else { return event }
					let remaining = owners.subtracting(jobs)
					guard !remaining.isEmpty else { return nil }
					return .result(
						prompt: prompt, text: text, isError: isError, jobs: remaining, isTask: isTask, isQuiet: isQuiet)
				}
			}
			if let announcement, !announcement.jobs.isEmpty {
				let remaining = announcement.jobs.subtracting(jobs)
				self.announcement = remaining.isEmpty ? nil : (announcement.text, announcement.at, remaining)
			}
		}
	}

	private(set) var lastReply = ""
	/// The last reply as Claude wrote it (with its paragraphs and lists), for the voice bar.
	private var lastReplyText = ""
	private var lastReplyPrompt = ""
	/// Files dropped on the voice bar, sent with the next request.
	private var pendingFiles: [URL] = []
	private(set) var lastPrompt = ""
	/// What the brain is doing right now (latest tool), for the menu.
	private(set) var activity = ""
	/// Tasks the thread started that are still running, oldest first. They never hold the mic.
	private(set) var tasks: [RunningTask] = [] {
		didSet { if tasks != oldValue { hud.model.tasks = tasks.filter { $0.steps != nil } } }
	}
	/// When the voice bar last came up by itself to show how tasks are going.
	private var progressShownAt = Date.distantPast

	/// What the thread is doing with your latest request.
	private var brainTask = BrainTask.idle
	/// You asked Bol to stay with you on this request ("in the foreground"): its work shows in the voice
	/// bar. Otherwise Bol works out of sight and comes back when it's done or has a question.
	private var isThreadShown = false
	/// Numbers each request sent to the brain; an `idle` for an older one is stale.
	private var requestSeq = 0
	/// Reject controls and replies already in the pipe when Stop was pressed.
	private var stops = ControlStops()
	/// The latest request when a reply last arrived.
	private var answeredSeq = 0
	/// The latest request whose handoff was announced, and what was said about it.
	private var announcedSeq = 0
	private var announcements = SpokenAnnouncements()
	/// What answers something typed is shown, not spoken: those requests, and the tasks they went to.
	private var quietSeqs: Set<Int> = []
	private var quietJobs: Set<String> = []
	/// The reply in the voice bar was never spoken, so it needs its time on screen.
	private var isReplyUnspoken = false
	/// The tasks the last spoken reply was about.
	private var lastSpokenJobs: Set<String> = []
	private var deferred = DeferredSpeech()
	/// What's running, for the spoken updates.
	private var progress = ProgressTracker()
	private var progressTimer: Timer?
	private var listening: Listening?
	private let selectionReader = SelectionReader()
	/// What you selected, while you say what to do with it.
	private var selection: TextSelection?
	private var rewrite: Rewrite?
	private var speech: Speech?
	private var hasStarted = false
	/// Settings is playing a voice sample: other apps go quiet for it as for a reply.
	private var isPlayingSample = false
	private var escKey: HotKey?
	/// Return and keypad Enter, captured only while Bol listens: they send what you said.
	private var enterKeys: [HotKey] = []

	// Audio fan-out, guarded by audioQueue: a short ring buffer (audio from before speech-to-text
	// connects) and the session currently receiving audio.
	private let audioQueue = DispatchQueue(label: "bol.audio")
	private var ring = Data()
	private let ringCapacity = Int(Constants.micRingBufferSeconds) * Constants.micBytesPerSecond
	private var audioTarget: SpeechToTextSession?
	#if BOL_HANDS_FREE
		private let handsFree = HandsFree.shared
		private var handsFreeCheck: Timer?
		private let wake = WakeListener.shared
		/// The mic failed while Bol waited for the phrase: not before then again.
		private var wakeRetryAt = Date.distantPast
	#endif

	init(config: Config) {
		self.config = config
		brain = BrainBridge(config: config)
		hud.model.inputLevel = { [weak self] in self?.audio.level ?? 0 }
		hud.model.outputLevel = { [weak self] in self?.speaker.level ?? 0 }
		hud.model.isSilent = config.isSilentMode
		applyDucking(config: config)
		// Esc is captured while the bar is up, so a second Esc can close a reply.
		hud.model.onVisibilityChange = { [weak self] _ in self?.updateEscKey() }
		hud.model.onClose = { [weak self] in self?.closeFromHUD() }
		hud.model.onDrop = { [weak self] urls in self?.attach(files: urls) }
		hud.model.onSubmit = { [weak self] text in self?.submitTyped(text: text) }
		hud.onTypingLeft = { [weak self] in self?.closeTyping() }
		approvals.onAnswer = { [weak self] card, answer in self?.answer(card: card, answer: answer) }
		approvals.isFromRoutine = { [weak self] card in
			card.job != nil && self?.routines.routines.contains { $0.last?.job == card.job } == true
		}
		routines.model = { [weak self] in self?.config.claudeModel ?? .opus }
		routines.onAct = { [weak self] id, action, key in self?.brain.act(routine: id, action: action, key: key) }
		phones.onPair = { [weak self] in self?.brain.pairPhone() }
		phones.onAllow = { [weak self] isAllowed in self?.brain.allowPhone(isAllowed: isAllowed) }
		phones.onCancel = { [weak self] in self?.brain.cancelPairing() }
		phones.onRemove = { [weak self] id in self?.brain.remove(phone: id) }
		undo.onCheck = { [weak self] id in self?.brain.check(undo: id) }
		undo.onUndo = { [weak self] id, isReplacing in self?.brain.undo(changes: id, isReplacing: isReplacing) }
		routines.onPlanUsed = { [weak self] percent in
			guard let self else { return }
			self.brain.tell(planUsed: percent, limit: self.config.routinePlanLimit)
		}
		// The voice bar would cover what's under it, and invite clicks on itself.
		computer.onCapturing = { [weak self] isCapturing in self?.hud.setHiddenFromCapture(isHidden: isCapturing) }
		computer.onSendingKeys = { isSending in HotKey.setAllSuspended(isSuspended: isSending) }
	}

	// MARK: Startup

	func start() {
		guard !hasStarted else { return }
		hasStarted = true
		audio.onPCM16k = { [weak self] data in
			guard let self else { return }
			#if BOL_HANDS_FREE
				let capturedAt = self.audio.capturedAt
			#endif
			self.audioQueue.async {
				#if BOL_HANDS_FREE
					self.handsFree.hear(pcm: data, at: capturedAt)
					self.wake.hear(pcm: data)
				#endif
				self.ring.append(data)
				if self.ring.count > self.ringCapacity { self.ring.removeFirst(self.ring.count - self.ringCapacity) }
				self.audioTarget?.send(pcm: data)
			}
		}
		#if BOL_HANDS_FREE
			startHandsFree()
		#endif
		audio.onError = { [weak self] error in self?.micFailed(error: error) }
		brain.onEvent = { [weak self] event in self?.handleBrain(event: event) }
		dictationKeys.onOutput = { [weak self] output in self?.handleDictation(output: output) }
		dictations.load()
		applyDictation(settings: config.dictation)

		// The brain doesn't need the mic: start it now rather than after a permission prompt is answered.
		brain.start()
		goIdle()
		TextToSpeechProviders.warmUp(config: config)
		Log.info(message: "bol: ready")
		AVCaptureDevice.requestAccess(for: .audio) { isGranted in
			DispatchQueue.main.async {
				if isGranted {
					self.updateMic()
				} else {
					self.hud.error(
						title: "Microphone access denied",
						detail: "Enable Bol in System Settings → Privacy & Security → Microphone.")
				}
			}
		}
	}

	// MARK: Public actions (menu / hotkeys / settings)

	/// ⌘J: start talking. Interrupts speech. It never sends: Enter does (see `enterPressed`).
	func talkNow() {
		settleRewrite()
		switch state {
		case .listening(.dictation), .listening(.selection):
			abortListening()  // talk to Bol instead
			beginListening(mode: .manual)
		case .listening:
			break  // already listening; Enter sends, Esc cancels
		case .typing:
			hud.stopTyping()  // what's typed so far stays for next time
			beginListening(mode: .manual)
		case .speaking, .starting, .idle, .thinking, .rewriting:
			stopSpeaking()
			beginListening(mode: .manual)
		}
	}

	/// ⌥⇧J or "Type to Bol…": a field in the voice bar instead of the microphone.
	func typeNow() {
		settleRewrite()
		switch state {
		case .starting: return
		case .listening: abortListening()
		case .speaking: stopSpeaking()
		case .typing, .idle, .thinking, .rewriting: break
		}
		hud.model.attachments = pendingFiles
		state = .typing
		hud.typing()
	}

	/// Return in the typed field. From here it's a request like a spoken one, except that its replies are shown.
	private func submitTyped(text: String) {
		// Bol can type on this Mac too, and a typed "yes" counts as the user's.
		guard HandInput.isByHand(.keyDown) else {
			Log.info(message: "typed request: ignored a Return that wasn't pressed by hand")
			return
		}
		submit(text: text)
	}

	func submit(text: String) {
		let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !text.isEmpty || !pendingFiles.isEmpty else {
			closeTyping()
			return
		}
		hud.model.draft = ""
		hud.stopTyping()
		state = workingState
		Log.info(message: "typed: \(Log.size(of: text))")
		handleRequest(text: text, isTyped: true)
	}

	private func closeTyping() {
		guard state == .typing else { return }
		hud.stopTyping()
		resumeAfterListening()
	}

	/// `isKeepingAnswers`: finished replies waiting for the microphone to close are still delivered.
	func stopEverything(isKeepingAnswers: Bool = false) {
		pendingFiles = []
		hud.model.attachments = []
		hud.stopTyping()
		settleRewrite()
		// Stop the foreground. Voice Stop also calls stopTasks. Switching threads leaves jobs alone.
		stops.throughSeq = requestSeq
		computer.cancel(job: nil)
		stopSpeaking()
		// Enter leaves the listening state before the final transcript arrives.
		if let listening {
			listening.isContinuingThread = false
			if listening.mode.shouldAbortOnStop(isFinishing: listening.isFinishing) { abortListening() }
		}
		// Claude can still have a background command running after it replied.
		brainTask = .idle
		answeredSeq = requestSeq
		brain.interrupt()
		deferred.discardForeground(isKeepingAnswers: isKeepingAnswers)
		progress.end(id: ProgressTracker.conversationId)
		hud.notice(title: "Stopped", icon: "stop.fill", hideAfter: 1.0)
		goIdle(lingerSeconds: 1.0)
	}

	/// One line for logs and scripted tests.
	var debugDescription: String {
		"state=\(state) task=\(brainTask) shown=\(isThreadShown) tasks=\(tasks.count) deferred=\(deferred.results.count) listening=\(listening != nil) speech=\(speech != nil) mic=\(audio.isRunning)"
	}

	/// The request on screen can be moved out of sight.
	var canSendToBackground: Bool { brainTask == .working && isThreadShown }

	/// The thread is working on a request out of sight.
	var isWorkingInBackground: Bool { brainTask == .working && !isThreadShown }

	/// "Send it to the background": Bol keeps working on it, out of sight, and you're free right away.
	func sendToBackground() {
		guard canSendToBackground else {
			hud.notice(title: "Nothing to send to the background", icon: "tray", hideAfter: 1.8)
			goIdle(lingerSeconds: 1.8)
			return
		}
		isThreadShown = false
		hud.notice(
			title: "Working on it in the background", detail: lastPrompt, icon: "tray.and.arrow.down", hideAfter: 2.2)
		goIdle(lingerSeconds: 2.2)
		onStateChange?()
	}

	func forgetThread(sessionId: String) {
		stops.forgottenThreads.insert(sessionId)
		computer.cancel(threadId: sessionId)
		brain.forget(thread: sessionId)
	}

	func stopTasks(jobs: [String]? = nil) {
		stops.stop(jobs: jobs)
		if let jobs {
			for job in jobs { computer.cancel(job: job) }
		} else {
			computer.cancelTasks()
		}
		brain.stopTasks(jobs: jobs)
		stopTaskSpeech(jobs: jobs.map { Set($0) })
		let stopped = tasks.filter { stops.contains(job: $0.job) }
		guard !stopped.isEmpty else { return }
		for task in stopped { progress.end(id: task.job) }
		let count = stopped.count
		tasks.removeAll { stops.contains(job: $0.job) }
		onStateChange?()
		guard state != .typing else { return }
		hud.notice(title: count == 1 ? "Task stopped" : "\(count) tasks stopped", icon: "stop.fill", hideAfter: 1.6)
	}

	/// A follow-up typed into a task in the Threads window.
	func message(task job: String, text: String) {
		let isByHand = HandInput.isByHand(.keyDown) || HandInput.isByHand(.leftMouseUp)
		brain.message(task: job, text: text, isByHand: isByHand)
	}

	/// Yes or No on a card. Whoever asked carries on from there; the conversation's answer is a request of its own.
	func answer(card: Approval, answer: ApprovalCards.Answer) {
		let isApproved = answer.isApproved
		Log.info(
			message:
				"card: \(answer.isAlways ? "always" : isApproved ? "yes" : "no")\(answer.edits.isEmpty ? "" : ", with changes")"
		)
		stopAsking(about: card)
		Notifications.shared.withdraw(kind: .approval(id: card.id, job: card.job))
		var seq: Int?
		if card.job == nil {
			let isQuiet = quietSeqs.contains(requestSeq)
			begin(prompt: card.title, isShown: false, isQuiet: isQuiet)
			seq = requestSeq
		}
		if state == .idle {
			hud.notice(
				title: answer.isAlways ? "Always allowed" : isApproved ? "Yes" : "No", detail: card.title,
				icon: isApproved ? "checkmark" : "xmark",
				hideAfter: 1.4)
		}
		if !brain.answer(approval: card.id, answer: answer, seq: seq) {
			if let seq { handleBrain(event: .interrupted(seq: seq)) }
			approvals.add(card: card)
			if state != .typing { hud.error(title: "Couldn't answer", detail: "Try again in a moment.") }
		}
		onStateChange?()
	}

	/// The question is answered: Bol stops asking it, or listening for its answer.
	private func stopAsking(about card: Approval) {
		deferred.discard(question: card.question, job: card.job)
		let isAboutThis = card.job.map { lastSpokenJobs.contains($0) } ?? lastSpokenJobs.isEmpty
		guard isAboutThis else { return }
		switch state {
		case .speaking:
			stopSpeaking()
			goIdle()
		case .listening(.followUp) where listening?.commandText.isEmpty == true:
			abortListening()
			goIdle()
		case .starting, .idle, .thinking, .listening, .typing, .rewriting: break
		}
	}

	/// Files dropped on the voice bar: they go out with what you say next, so Bol starts listening (or
	/// keeps listening) for what to do with them. Claude runs on this Mac, so it reads them by path.
	func attach(files urls: [URL]) {
		let new = urls.filter { !pendingFiles.contains($0) }
		guard !new.isEmpty else { return }
		pendingFiles += new
		hud.model.attachments = pendingFiles
		hud.model.isDragActive = false
		Log.info(message: "attached: \(new.count) file(s)")
		settleRewrite()
		switch state {
		case .listening(.manual), .listening(.followUp):
			listening?.lastChangeAt = Date()  // more time to say what to do with it
		case .typing:
			hud.typing()  // the keyboard may be with the app the files came from
		case .listening(.dictation), .listening(.selection):
			abortListening()
			beginListening(mode: .manual)
		case .speaking, .starting, .idle, .thinking, .rewriting:
			stopSpeaking()
			beginListening(mode: .manual)
		}
	}

	/// Sends what you said to the thread, with any dropped files. Unless you asked Bol to stay with you, it
	/// works out of sight and comes back when it's done or has a question.
	private func sendToThread(
		text: String, isShown: Bool, isTyped: Bool = false, selection: TextSelection? = nil, isHandsFree: Bool = false
	) {
		if !isTyped { NSSound(named: "Pop")?.play() }
		let files = pendingFiles
		pendingFiles = []
		hud.model.attachments = files  // shown with the request while Bol works on it
		let isAddedToTask = brainTask == .working
		let shownText = text.isEmpty ? (files.count == 1 ? files[0].lastPathComponent : "\(files.count) files") : text
		begin(prompt: shownText, isShown: isShown, isQuiet: isTyped)
		if isShown {
			hud.thinking(prompt: shownText, isAddedToTask: isAddedToTask)
			state = .thinking
		} else {
			hud.notice(title: "On it", detail: shownText, icon: "tray.and.arrow.down", hideAfter: 1.4)
			goIdle(lingerSeconds: 1.4)
			if !isTyped { acknowledgeIfSlow(seq: requestSeq) }
		}
		// A launch failure can call handleBrain synchronously. Set up the UI before sending.
		brain.say(
			text: Self.message(text: text, files: files), seq: requestSeq, selection: selection,
			isHandsFree: isHandsFree)
		onStateChange?()
	}

	/// A new request for the thread, numbered `requestSeq`.
	private func begin(prompt: String, isShown: Bool, isQuiet: Bool) {
		lastPrompt = prompt
		activity = ""
		brainTask = .working
		isThreadShown = isShown
		requestSeq += 1
		if isQuiet { quietSeqs.insert(requestSeq) }
		announcements = SpokenAnnouncements()
		follow(id: ProgressTracker.conversationId, name: nil)
	}

	/// What the brain receives: one "[Attached file: …]" line per dropped file, then what you said.
	static func message(text: String, files: [URL]) -> String {
		guard !files.isEmpty else { return text }
		let lines = files.map { "[Attached file: \($0.path)]" }.joined(separator: "\n")
		let request =
			text.isEmpty ? "(Dropped on Bol without a request: take a look and briefly say what it is.)" : text
		return lines + "\n\n" + request
	}

	/// "Talk to Bol" on a thread in the Threads window: that thread becomes the conversation, and Bol listens.
	func continueConversation(sessionId: String) {
		stopEverything()
		brain.continueConversation(sessionId: sessionId)
		brainTask = .idle
		isThreadShown = false
		if let listening {
			// beginListening replaces the current transcription session.
			listening.isContinuingThread = true
			return
		}
		listenInContinuedThread()
	}

	private func listenInContinuedThread() {
		beginListening(mode: .manual)
		hud.listening(status: "Listening · continuing this thread")
	}

	func newConversation() {
		stopEverything()
		brain.reset()
		brainTask = .idle
		isThreadShown = false
		hud.notice(
			title: "New conversation", detail: "Bol starts fresh from here", icon: "square.and.pencil", hideAfter: 1.6)
	}

	func reloadConfig(config newConfig: Config) {
		let wasSilent = config.isSilentMode
		let isPlanLimitChanged = config.routinePlanLimit != newConfig.routinePlanLimit
		let isPhoneChanged = config.phone != newConfig.phone
		config = newConfig
		if isPlanLimitChanged { routines.limitChanged() }
		if isPhoneChanged { brain.tell(phone: newConfig.phone) }
		hud.model.isSilent = newConfig.isSilentMode
		if brain.update(config: newConfig) { onBrainState?(.restarting) }
		if wasSilent != newConfig.isSilentMode { silentModeChanged() }
		applyDucking(config: newConfig)
		updateDucking()
		if hasStarted {
			applyDictation(settings: newConfig.dictation)
			#if BOL_HANDS_FREE
				if newConfig.handsFree.isInterruptEnabled { handsFree.prepare() }
				if newConfig.handsFree.isWakeEnabled { wake.prepare() }
				updateMic()
			#endif
			TextToSpeechProviders.warmUp(config: newConfig)
		}
	}

	/// Settings "Play Sample": speak without touching the conversation.
	/// Returns false if Bol is busy (listening or speaking a reply).
	func testVoice(text: String, onEvent: @escaping (Speaker.Event) -> Void, completion: @escaping () -> Void) -> Bool {
		guard !isBusyTalking else { return false }
		isPlayingSample = true
		updateDucking()
		speaker.speak(text: text, config: config, onEvent: onEvent) { [weak self] in
			self?.isPlayingSample = false
			self?.updateDucking()
			completion()
		}
		return true
	}

	func stopTestVoice() {
		if !isBusyTalking { speaker.stop() }
	}

	/// Listening or speaking: the mic or speaker is in use by the conversation.
	var isBusyTalking: Bool {
		switch state {
		case .listening, .speaking: return true
		case .starting, .idle, .thinking, .typing, .rewriting: return false
		}
	}

	#if BOL_DEV_HOOKS
		/// Say `instruction` about `selection` as if it had been selected in an app that's gone since.
		func rehearse(selection text: String, instruction: String) {
			brain.prepareRewrite()
			selection = TextSelection(text: text, place: TextPlace(pid: -1, app: "Notes", focus: nil), isCopied: false)
			handleUtterance(text: instruction, mode: .selection(app: "Notes"))
		}

		/// Dictate `text`, up to where it would be pasted.
		func rehearse(dictation text: String) {
			if config.dictation.isPolishEnabled { brain.prepareRewrite() }
			handleUtterance(text: text, mode: .dictation(app: "Notes"))
		}

		/// Play a typed request as if it had been dictated, for demo recordings.
		func inject(text: String, isInstant: Bool = false) {
			if state == .typing { closeTyping() }
			if isInstant {
				// Scripted tests: no typing animation, so requests can land milliseconds apart.
				stopSpeaking()
				handleUtterance(text: text, mode: .manual)
				return
			}
			stopSpeaking()
			hud.listening()
			let words = text.split(separator: " ").map(String.init)
			for i in words.indices {
				DispatchQueue.main.asyncAfter(deadline: .now() + 0.7 + Double(i) * 0.16) { [weak self] in
					self?.hud.transcript(text: words[0...i].joined(separator: " "))
				}
			}
			DispatchQueue.main.asyncAfter(deadline: .now() + 0.7 + Double(words.count) * 0.16 + 0.6) { [weak self] in
				self?.handleUtterance(text: text, mode: .manual)
			}
		}
	#endif

	// MARK: State helpers

	/// Esc and × close the microphone and stop a request in progress. Answers that arrived meanwhile are kept.
	private func closeFromHUD() {
		switch state.dismissal {
		case .cancelListening:
			if listening?.mode.shouldStopWorkOnCancel(isWorking: brainTask == .working) == true {
				stopEverything(isKeepingAnswers: true)
				return
			}
			if listening?.mode.isForBol == true {
				pendingFiles = []
				hud.model.attachments = []
			}
			abortListening()
			resumeAfterListening()
		case .closeTyping:
			pendingFiles = []
			hud.model.attachments = []
			closeTyping()
		case .cancelRewrite: settleRewrite()
		case .stop: stopEverything()
		case .hide: hud.hide()
		}
	}

	/// Silent mode turned on or off (from the menu or Settings).
	private func silentModeChanged() {
		let isSilent = config.isSilentMode
		if isSilent, case .speaking = state {
			let prompt = speech?.prompt ?? lastPrompt
			stopSpeaking()
			let linger = readingSeconds(text: lastReply)
			hud.replied(reply: lastReplyText, prompt: prompt, hideAfter: linger)
			goIdle(lingerSeconds: linger)
		}
		if state == .idle {
			hud.notice(
				title: isSilent ? "Silent mode on" : "Silent mode off",
				detail: isSilent ? "Replies appear here without being spoken" : "Bol will speak its replies again",
				icon: isSilent ? "speaker.slash.fill" : "speaker.wave.2.fill", hideAfter: 1.8)
		}
		onStateChange?()
	}

	/// Where Bol rests between conversations: thinking only while you watch a request it's working on.
	private var workingState: State { brainTask == .working && isThreadShown ? .thinking : .idle }

	private func goIdle(lingerSeconds: TimeInterval = 0.6) {
		state = workingState
		// Replies and notices manage their own auto-dismiss timers.
		if state == .idle, !hud.model.phase.isSelfDismissing { hud.hide(after: lingerSeconds) }
	}

	/// Seconds to keep a reply on screen so it can be read.
	private func readingSeconds(text: String) -> TimeInterval {
		let words = text.split(separator: " ").count
		return min(45, max(3, Double(words) * 0.3))
	}

	/// Esc is only captured while Bol is busy or its voice bar is up, so it works normally in other
	/// apps otherwise.
	private func updateEscKey() {
		let isWanted: Bool
		switch state {
		case .speaking, .thinking, .listening, .rewriting: isWanted = true
		case .typing: isWanted = false  // the field handles it, and other apps keep theirs
		case .starting, .idle: isWanted = hud.model.isVisible && !hud.model.isPassive
		}
		if isWanted, escKey == nil {
			escKey = HotKey(keyCode: kVK_Escape, modifiers: 0) { [weak self] in self?.escapePressed() }
		} else if !isWanted {
			escKey = nil
		}
	}

	/// Return / Enter are only captured while Bol listens, so they work normally in other apps the
	/// rest of the time.
	private func updateEnterKeys() {
		let isWanted: Bool
		switch state {
		case .listening(.dictation): isWanted = false  // Enter belongs to the app you're dictating into
		case .listening: isWanted = true
		case .starting, .idle, .typing, .thinking, .rewriting, .speaking: isWanted = false
		}
		if isWanted, enterKeys.isEmpty {
			enterKeys = [kVK_Return, kVK_ANSI_KeypadEnter].compactMap { key in
				HotKey(keyCode: key, modifiers: 0) { [weak self] in self?.enterPressed() }
			}
		} else if !isWanted {
			enterKeys = []
		}
	}

	/// Enter while listening sends what was said; with nothing said, it just closes the bar.
	private func enterPressed() {
		guard case .listening = state, let current = listening, !current.isFinishing else { return }
		finishListening()
	}

	/// Esc while Bol talks silences it and leaves the reply on screen; Esc again closes it.
	/// Otherwise Esc dismisses the bar just like ×.
	private func escapePressed() {
		switch state {
		case .speaking:
			let prompt = speech?.prompt ?? lastPrompt
			stopSpeaking()
			hud.replied(reply: lastReplyText, prompt: prompt, hideAfter: readingSeconds(text: lastReply) + 2)
			goIdle()
		case .listening, .typing, .thinking, .rewriting, .starting, .idle:
			closeFromHUD()
		}
	}

	// MARK: Microphone lifecycle

	private var isMicNeeded: Bool {
		#if BOL_HANDS_FREE
			return state.needsMic(isInterruptible: isInterruptible, isWakeable: isWakeable)
		#else
			return state.needsMic(isInterruptible: false)
		#endif
	}

	private func applyDucking(config: Config) {
		ducker.behavior = config.otherAudio
		ducker.level = Float(config.otherAudioLevel)
	}

	/// Other apps go quiet while Bol listens or speaks.
	private func updateDucking() {
		let isTalking: Bool
		switch state {
		case .listening: isTalking = listening?.isRevealed ?? true
		case .speaking: isTalking = true
		case .starting, .idle, .typing, .thinking, .rewriting: isTalking = false
		}
		ducker.setDucked(isDucked: isTalking || isPlayingSample)
	}

	private func updateMic() {
		guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else { return }
		if isMicNeeded, !audio.isRunning {
			audioQueue.sync { ring.removeAll() }
			do {
				try audio.start()
			} catch {
				// Out of this state's didSet, so the change to idle runs its own updates.
				DispatchQueue.main.async { [weak self] in self?.micFailed(error: error) }
			}
		} else if !isMicNeeded, audio.isRunning {
			audio.stop()
			Log.info(message: "audio: mic released")
		}
		#if BOL_HANDS_FREE
			updateInterrupting()
		#endif
	}

	#if BOL_HANDS_FREE
		/// The mic is open while Bol speaks, for you to talk over it.
		var isListeningForInterruption: Bool { handsFree.isListening }

		private var isInterruptible: Bool {
			guard case .speaking = state, config.handsFree.isInterruptEnabled else { return false }
			return HandsFreeConditions.now(isReady: handsFree.model == .ready).allow(settings: config.handsFree)
		}

		private func startHandsFree() {
			speaker.onPlayed = { [handsFree] buffer, time in handsFree.played(buffer: buffer, at: time) }
			handsFree.onInterrupt = { [weak self] in self?.interrupted() }
			if config.handsFree.isInterruptEnabled { handsFree.prepare() }
			wake.onWake = { [weak self] in self?.woken() }
			if config.handsFree.isWakeEnabled { wake.prepare() }
		}

		/// The mic is open for the wake phrase.
		var isWaitingForPhrase: Bool { wake.isListening }

		private var isWakeable: Bool {
			switch state {
			case .idle, .thinking: break
			case .starting, .typing, .rewriting, .listening, .speaking: return false
			}
			guard config.handsFree.isWakeEnabled, Date() >= wakeRetryAt else { return false }
			return HandsFreeConditions.now(isReady: wake.model == .ready).allowWake(settings: config.handsFree)
		}

		/// You said the phrase: Bol listens, as after ⌘J, and a pause sends what you ask.
		private func woken() {
			switch state {
			case .idle, .thinking: break
			case .starting, .typing, .rewriting, .listening, .speaking: return
			}
			NSSound(named: "Tink")?.play()
			beginListening(mode: .manual, isHandsFree: true, isWoken: true, leadSeconds: WakeTuning.leadSeconds)
		}

		private func updateInterrupting() {
			if case .speaking = state, audio.isRunning {
				handsFree.begin(isOnlyMeasuring: config.handsFree.isOnlyMeasuring)
			} else {
				handsFree.end()
			}
			switch state {
			case .idle where audio.isRunning, .thinking where audio.isRunning:
				wake.begin(isOnlyMeasuring: config.handsFree.isOnlyMeasuring)
				wake.count()
			default: wake.end()
			}
			let isCheckNeeded: Bool
			switch state {
			case .speaking: isCheckNeeded = config.handsFree.isInterruptEnabled
			case .idle, .thinking: isCheckNeeded = config.handsFree.isWakeEnabled
			case .starting, .typing, .rewriting, .listening: isCheckNeeded = false
			}
			guard isCheckNeeded else {
				handsFreeCheck?.invalidate()
				handsFreeCheck = nil
				return
			}
			// The screen may lock, or a call may start, while Bol speaks or waits.
			guard handsFreeCheck == nil else { return }
			handsFreeCheck = Timer.scheduledTimer(
				withTimeInterval: HandsFreeTuning.recheckSeconds, repeats: true
			) { [weak self] _ in
				self?.updateMic()
				self?.onStateChange?()
			}
		}

		/// You talked over Bol: it goes quiet and listens, as for a follow-up. Nothing goes to Bol until you press Return.
		private func interrupted() {
			guard case .speaking = state else { return }
			Log.info(message: "hands-free: interrupted")
			let lead = audioQueue.sync {
				ring = handsFree.takeLead()
				return Double(ring.count) / Double(Constants.micBytesPerSecond)
			}
			stopSpeaking()
			beginListening(mode: .followUp, isHandsFree: true, leadSeconds: lead)
		}
	#endif

	/// The mic didn't open (or stopped working): stop listening and say why.
	private func micFailed(error: Error) {
		Log.info(message: "audio: start failed: \(error.localizedDescription)")
		#if BOL_HANDS_FREE
			wakeRetryAt = Date().addingTimeInterval(WakeTuning.retrySeconds)
			wake.end()
		#endif
		guard case .listening = state else { return }
		abortListening()
		goIdle()
		hud.error(title: "Couldn't start microphone", detail: error.localizedDescription)
	}

	// MARK: Listening

	/// `isHandsFree`: no key press started it. `leadSeconds` of what was said before now are in the ring buffer.
	private func beginListening(
		mode: ListenMode, isHandsFree: Bool = false, isWoken: Bool = false, leadSeconds: Double = 0
	) {
		endListeningSession()
		let provider = SpeechToTextProviders.active(config: config)
		let session = provider.makeSession(config: config)
		let current = Listening(mode: mode, session: session, isHandsFree: isHandsFree, isWoken: isWoken)
		if case .dictation = mode { current.isRevealed = false }
		listening = current
		hud.model.attachments = pendingFiles
		state = .listening(mode)  // opens the mic

		switch mode {
		case .followUp: hud.followUp(previousReply: lastReply, seconds: config.followUpSeconds)
		case .manual:
			hud.listening()
		case .selection(let app):
			hud.listening(
				status: app.map { "Selected in \($0)" } ?? "Selected text", selection: selection?.text ?? "")
		case .dictation(let app):
			DispatchQueue.main.asyncAfter(deadline: .now() + Constants.dictationRevealSeconds) {
				[weak self, weak current] in
				guard let self, let current, current === self.listening, !current.isFinishing else { return }
				current.isRevealed = true
				self.hud.dictating(app: app, isLocked: false)
				if !current.rawText.isEmpty { self.hud.transcript(text: current.rawText) }
				self.updateDucking()
				if self.config.dictation.isPolishEnabled { self.brain.prepareRewrite() }
			}
		}

		session.onTranscript = { [weak self, weak current] transcript in
			guard let self, let current, current === self.listening else { return }
			if transcript.isFinal {
				current.segments.append(transcript.text)
				current.interim = ""
			} else {
				current.interim = transcript.text
			}
			current.lastChangeAt = Date()
			let shown = current.rawText
			if !shown.isEmpty, current.isRevealed { self.hud.transcript(text: shown) }
		}
		session.onError = { [weak self, weak current] problem in
			guard let self, let current, current === self.listening else { return }
			Log.info(message: "stt error: \(problem.title): \(problem.detail)")
			if provider.id == .claude, problem.isOutage { SpeechToTextOutage.record(problem: problem) }
			if provider.id == .claude {
				Task { @MainActor in ServiceHealth.shared.report(item: .speechToText, problem: problem) }
			}
			guard current.rawText.isEmpty else { return }
			self.abortListening()
			self.goIdle()
			let hasFallback =
				provider.id == .claude && problem.isOutage
				&& SpeechToTextProviders.active(config: self.config).id != .claude
			self.hud.error(
				title: problem.title,
				detail: hasFallback ? "Press ⌘J to try again: Bol will listen with OpenAI for now." : problem.detail)
		}

		Task { @MainActor [weak self] in
			let token: String?
			switch provider.credential {
			case .claudeSubscription: token = await ClaudeAuth.accessToken(isUserAction: true)
			case .none, .apiKey: token = nil
			}
			guard let self, current === self.listening else { return }
			if provider.credential == .claudeSubscription, token == nil {
				self.abortListening()
				self.goIdle()
				self.hud.error(
					title: "Not signed in to Claude Code",
					detail: "Sign in from Settings → Assistant, or run `claude auth login` in Terminal.")
				return
			}
			session.start(claudeToken: token)
			self.audioQueue.async {
				// Send what was captured while connecting.
				let elapsed =
					Int(
						(Date().timeIntervalSince(current.startedAt) + leadSeconds)
							* Double(Constants.micBytesPerSecond))
					& ~1
				let bytes = min(self.ring.count, elapsed)
				if bytes > 0 { session.send(pcm: self.ring.suffix(bytes)) }
				self.audioTarget = session
			}
		}

		current.tick = Timer.scheduledTimer(withTimeInterval: 0.15, repeats: true) { [weak self] _ in
			self?.checkEndOfSpeech()
		}
	}

	private func checkEndOfSpeech() {
		guard let current = listening, !current.isFinishing else { return }
		if !current.session.isStreamingInterim, Double(audio.level) > Constants.batchSpeechLevel {
			current.lastChangeAt = Date()
			if !current.hasHeardSpeech {
				current.hasHeardSpeech = true
				hud.transcript(text: "…")
			}
		}
		let silenceSeconds = Date().timeIntervalSince(current.lastChangeAt)
		let hasCommand = !current.commandText.isEmpty || current.hasHeardSpeech
		#if BOL_HANDS_FREE
			if current.isWoken, hasCommand, silenceSeconds > WakeTuning.pauseSeconds {
				finishListening()
				return
			}
		#endif
		let noSpeechTimeout: Double
		switch current.mode {
		#if BOL_HANDS_FREE
			case .manual where current.isWoken: noSpeechTimeout = WakeTuning.noRequestSeconds
		#endif
		case .followUp: noSpeechTimeout = config.followUpSeconds
		case .manual, .selection: noSpeechTimeout = Constants.manualNoSpeechTimeout
		case .dictation: noSpeechTimeout = Constants.maxUtteranceSeconds  // you decide when it ends
		}
		// Unless the wake phrase began it, pauses never end a turn: only Enter (or the length cap) sends it.
		if !hasCommand, silenceSeconds > noSpeechTimeout, !pendingFiles.isEmpty, current.mode.isForBol {
			finishListening()  // nothing said, but files were dropped: they go on their own
		} else if !hasCommand, silenceSeconds > noSpeechTimeout {
			let mode = current.mode
			abortListening()
			if mode == .followUp {
				// Nobody followed up: settle back to showing the reply, then fade out.
				hud.replied(reply: lastReplyText, prompt: lastReplyPrompt, hideAfter: 2.5)
			}
			goIdle()
		} else if Date().timeIntervalSince(current.startedAt) > Constants.maxUtteranceSeconds {
			if current.isHandsFree {
				// Nobody pressed a key, at the start or now: that isn't sent.
				abortListening()
				goIdle()
			} else {
				finishListening()
			}
		}
	}

	private func finishListening() {
		guard let current = listening, !current.isFinishing else { return }
		current.isFinishing = true
		current.tick?.invalidate()
		current.tick = nil
		audioQueue.sync { audioTarget = nil }
		// Done capturing: release the mic while the transcript is finalized.
		state = workingState
		if case .dictation = current.mode {
			hud.transcribing(text: current.rawText)
		} else if current.session.isStreamingInterim {
			hud.thinking(prompt: current.rawText)
		} else {
			hud.transcribing()
		}
		current.session.onFinished = { [weak self, weak current] in
			guard let self, let current, current === self.listening else { return }
			self.listening = nil
			self.handleUtterance(text: current.commandText, mode: current.mode, isHandsFree: current.isHandsFree)
			if current.isContinuingThread { self.listenInContinuedThread() }
		}
		current.session.flush()
	}

	/// Drops the utterance in progress.
	private func abortListening() {
		guard let current = listening else { return }
		endListeningSession()
		if case .dictation = current.mode { dictationKeys.reset() }  // a held or locked key starts over
		state = .idle
	}

	private func endListeningSession() {
		guard let current = listening else { return }
		listening = nil
		current.tick?.invalidate()
		current.session.cancel()
		audioQueue.sync { audioTarget = nil }
		if case .selection = current.mode { selection = nil }
	}

	// MARK: Commands

	private func handleUtterance(text: String, mode: ListenMode, isHandsFree: Bool) {
		Log.info(message: "heard [\(mode)]: \(Log.size(of: text))")
		switch mode {
		case .dictation(let app):
			paste(dictation: text, app: app)
		case .selection:
			let selected = selection
			selection = nil
			guard let selected, !text.isEmpty, !Intent.isStopCommand(text: text) else {
				resumeAfterListening()
				return
			}
			work(on: selected, instruction: text)
		case .manual, .followUp:
			guard !text.isEmpty else {
				if pendingFiles.isEmpty {
					goIdle()
				} else {
					sendToThread(text: "", isShown: false)  // files dropped, nothing said
				}
				return
			}
			handleRequest(text: text, isTyped: false, isHandsFree: isHandsFree)
		}
	}

	/// What you said or typed to Bol.
	private func handleRequest(text: String, isTyped: Bool, isHandsFree: Bool = false) {
		if pendingFiles.isEmpty, let word = SpokenWords.spelled(in: text) {
			onWordSpelled?(word)
			hud.notice(title: "I'll spell it \(word)", icon: "character.book.closed", hideAfter: 2.2)
			goIdle(lingerSeconds: 2.2)
			return
		}
		if Intent.isBackgroundCommand(text: text) {
			sendToBackground()
			return
		}
		if Intent.isStopCommand(text: text) {
			stopEverything()
			stopTasks()
			return
		}
		// Bol works out of sight unless you ask it to stay with you.
		if let request = Intent.foregroundRequest(text: text) {
			sendToThread(text: request, isShown: true, isTyped: isTyped, isHandsFree: isHandsFree)
		} else {
			sendToThread(
				text: Intent.backgroundRequest(text: text) ?? text, isShown: false, isTyped: isTyped,
				isHandsFree: isHandsFree)
		}
	}

	private func handleBrain(event: BrainBridge.Event) {
		switch event {
		case .ready:
			stops.resetSelections(keepingLast: brain.pendingTaskStops)
			routines.brainIsReady()
			brain.tell(phone: config.phone)
			onBrainState?(.ready)
		case .tool(let name, _, let job?):
			progress.note(tool: name, id: job)  // said now and then, not shown: tasks stay out of the way
		case .announcement(let text, let seq):
			// Staying with the request on screen, you hear the reply itself.
			guard seq > stops.throughSeq, !isThreadShown else { return }
			Log.info(message: "announcement: \(Log.size(of: text))")
			announcedSeq = max(announcedSeq, seq)
			announce(text: text)
		case .progress(let text, let job):
			Log.info(message: "task progress [\(job)]: \(Log.size(of: text))")
			progress.note(milestone: text, id: job)
			sayProgress()
		case .screen(_, let job?):
			guard tasks.contains(where: { $0.job == job }) else { return }
			showUsingComputer()
		case .commandResult(let command):
			// Leave the current prompt, progress, acknowledgement and thinking HUD alone.
			deferred.enqueue(command: command, stops: stops)
			showDeferredBackground()
		case .result(let text, let isError, let job?, _, _, _):
			// It stays listed until the brain says it's done (a follow-up may be queued).
			guard let task = tasks.first(where: { $0.job == job }) else { return }  // stopped
			let name = task.name
			Log.info(message: "task reply\(isError ? " (error)" : "") [\(job)]: \(Log.size(of: text))")
			// A routine's result isn't read out to a locked Mac: whoever is near it may not be you.
			let isQuiet = quietJobs.contains(job) || (task.isRoutine && Notifications.isAway)
			// Its question, when it has one, was notified with its card.
			if !approvals.model.cards.contains(where: { $0.job == job }) {
				notify(
					kind: .task(job: job), title: isError ? "\(name) didn't work out" : name,
					body: ReplyFormat.plain(text: text), isShownOnly: isQuiet)
			}
			deliver(
				background: .result(
					prompt: name, text: text, isError: isError, jobs: [job], isTask: true, isQuiet: isQuiet))
			onStateChange?()
		case .approval(let card):
			let isNew = !approvals.model.cards.contains { $0.id == card.id }
			approvals.add(card: card)
			if isNew {
				Log.info(message: "card: waiting for an answer\(card.job.map { " [\($0)]" } ?? "")")
				let isQuiet = card.job.map { quietJobs.contains($0) } ?? quietSeqs.contains(requestSeq)
				// Not what it says: that stays on the card, out of screen sharing.
				notify(
					kind: .approval(id: card.id, job: card.job), title: "\(card.name ?? "Bol") needs your yes",
					body: card.title, isShownOnly: isQuiet)
			}
			onStateChange?()
		case .approvalDone(let id):
			approvals.remove(id: id)
			Notifications.shared.withdraw(kind: .approval(id: id, job: nil))
			onStateChange?()
		case .phoneAnswered(let id, let isApproved):
			// Whoever answered isn't at the Mac: what comes of it is shown there, not read out.
			guard let card = approvals.model.cards.first(where: { $0.id == id }) else { return }
			Log.info(message: "card: \(isApproved ? "yes" : "no") from a phone")
			stopAsking(about: card)
			if let job = card.job { quietJobs.insert(job) } else { quietSeqs.insert(requestSeq) }
		case .phoneTask(let job): quietJobs.insert(job)
		case .phones(let status): phones.update(status: status)
		case .phonePairing(let pairing): phones.update(pairing: pairing)
		case .skills(let skills):
			Log.info(message: "skills: \(skills.map(\.name).joined(separator: ", "))")
			onSkills?(skills)
		case .mcpSignIn(let name, _, let error?):
			onMCPSignIn?(name, false)
			if state == .idle { hud.error(title: "Couldn't sign in to \(name)", detail: error) }
		case .mcpSignIn(let name, let url, nil):
			onMCPSignIn?(name, url != nil)
			if state == .idle, url != nil {
				hud.notice(
					title: "Sign in to \(name)", detail: "Finish in your browser; Bol connects when you're done",
					icon: "person.crop.circle.badge.checkmark", hideAfter: 4)
			}
		case .mcpSignInDone(let name, let status):
			onMCPSignIn?(name, false)
			brain.requestMCPStatus()
			if state == .idle, status == "connected" {
				hud.notice(title: "\(name) is connected", icon: "checkmark", hideAfter: 2)
			}
		case .routines(let list, let isPlanPaused):
			routines.update(routines: list, isPlanPaused: isPlanPaused)
		case .changes(let changes): undo.update(changes: changes)
		case .undoCheck(let check): undo.checked(check)
		case .undone(let outcome): undo.undone(outcome)
		case .routineNotice(let id, let title, let text):
			Log.info(message: "routine notice\(id.map { " [\($0)]" } ?? ""): \(Log.size(of: text))")
			notify(kind: .routine(id: id), title: title, body: text, isShownOnly: false)
			deliver(
				background: .result(prompt: title, text: text, isError: false, jobs: [], isTask: true, isQuiet: true))
		case .task(let job, let name, let status, let steps, let isRoutine):
			switch status {
			case .running:
				guard !stops.contains(job: job) else { return }
				// Nobody is waiting for a routine: it speaks up when it's done, not on the way.
				if !isRoutine { follow(id: job, name: name) }
				progress.note(steps: steps, id: job)
				guard let index = tasks.firstIndex(where: { $0.job == job }) else {
					if !isRoutine, brainTask == .working, quietSeqs.contains(requestSeq) { quietJobs.insert(job) }
					tasks.append(RunningTask(job: job, name: name, steps: steps, isRoutine: isRoutine))
					break
				}
				let isFurther = steps.map { $0.done > (tasks[index].steps?.done ?? -1) } ?? false
				tasks[index].steps = steps
				if isFurther, !isRoutine { showTaskProgress() }
			case .done, .failed, .stopped:
				if status == .stopped { stopTaskSpeech(jobs: [job]) }
				// A finished task's result arrives (and is removed) just before this.
				tasks.removeAll { $0.job == job }
				progress.end(id: job)
			}
			onStateChange?()
		case .mcpStatus(let report):
			let servers = report.servers.map { "\($0.name)=\($0.status)\($0.tools.map { "(\($0))" } ?? "")" }
			let problems = report.problems.map { "\($0.name): \($0.error)" }
			Log.info(
				message:
					"mcp: \(servers.joined(separator: ", "))\(problems.isEmpty ? "" : " | problems: \(problems.joined(separator: "; "))")"
			)
			onMCPStatus?(report)
		case .tasksStopped:
			stops.acknowledge()
		case .cancelControl(let job):
			computer.cancel(job: job)
		case .control(let id, let action, let owner):
			let reply = brain.controlReply(id: id)
			// A stop acknowledgement lifts the temporary block. Only a new running event
			// can make a finished or stopped job eligible for control again.
			guard !stops.contains(owner: owner), owner.job == nil || tasks.contains(where: { $0.job == owner.job })
			else {
				reply(ControlResult(text: "Stopped by the user.", isError: true))
				return
			}
			showUsingComputer()
			computer.perform(action: action, owner: owner) { result in
				// Not why: a batch's result holds what its earlier steps read, the clipboard included.
				if result.isError { Log.info(message: "control \(action.name.rawValue) failed") }
				reply(result)
			}
		case .idle(let seq), .interrupted(let seq):
			guard seq >= requestSeq, brainTask != .idle else { return }
			answeredSeq = seq
			brainTask = .idle
			progress.end(id: ProgressTracker.conversationId)
			if state == .thinking { goIdle() }
			onStateChange?()
		case .rewritten(let rewritten):
			receive(rewritten: rewritten)
		case .restarted(let isComingBack):
			computer.cancel()
			if let rewrite {
				receive(rewritten: .init(id: rewrite.id, kind: .error, text: "Bol's brain restarted. Try again."))
			}
			stops = ControlStops()
			approvals.removeAll()  // the next brain sends the ones still waiting
			undo.brainStopped()
			phones.brainStopped()
			brainTask = .idle
			stopTaskSpeech(jobs: Set(tasks.map(\.job)))
			deferred.announcement = nil
			progress.removeAll()
			if state == .thinking { goIdle() }
			guard !tasks.isEmpty else { return }
			let count = tasks.count
			tasks.removeAll()  // listed again as the new brain picks each one up
			onStateChange?()
			if isComingBack {
				hud.notice(
					title: count == 1 ? "Carrying on with your task" : "Carrying on with \(count) tasks",
					detail: "Bol restarted", icon: "arrow.clockwise", hideAfter: 2.5)
			} else {
				hud.error(title: "Tasks stopped", detail: "Bol's brain keeps stopping, so they didn't finish.")
			}
		case .tool(let name, let summary, nil):
			activity = HUD.describe(tool: name, summary: summary).label
			progress.note(tool: name, id: ProgressTracker.conversationId)
			onStateChange?()
			if state == .thinking { hud.activity(tool: name, summary: summary) }
		case .screen(let reason, nil):
			activity = "Looking at your screen"
			onStateChange?()
			if state == .thinking { hud.looking(reason: reason) } else { showUsingComputer() }
		case .result(let text, let isError, nil, let isDelegated, let seq, let owners):
			if let seq, seq <= stops.throughSeq { return }
			let jobs = owners.filter { !stops.contains(job: $0) }
			if !isError, !owners.isEmpty, jobs.isEmpty { return }
			answeredSeq = max(answeredSeq, seq ?? requestSeq)
			let isQuiet = quietSeqs.contains(seq ?? requestSeq)
			if isQuiet { quietJobs.formUnion(jobs) } else { quietJobs.subtract(jobs) }
			if answeredSeq == requestSeq { deferred.announcement = nil }
			// Even an error can have a queued turn behind it. Only local launch failures lack an idle.
			if seq == nil {
				brainTask = .idle
				progress.end(id: ProgressTracker.conversationId)
			}
			Log.info(
				message:
					"reply\(isError ? " (error)" : "")\(isDelegated ? " (handed to a task)" : ""): \(Log.size(of: text))"
			)
			if !isThreadShown, isDelegated, !isError {
				// What Bol started, in its own words; the task reports when it's done. Usually already said.
				if announcements.cover(reply: text) { return }
				announce(text: SpeechText.cleaned(text: text).isEmpty ? "On it." : text, jobs: jobs)
				return
			}
			// Finishing a transcript releases the mic before the text arrives.
			if listening != nil || !isThreadShown || state == .rewriting {
				deliver(
					background: .result(prompt: lastPrompt, text: text, isError: isError, jobs: jobs, isQuiet: isQuiet))
				return
			}
			if config.isSilentMode || isQuiet {
				hud.model.isReplyToTyped = isQuiet
				showSilently(text: text)
			} else {
				speak(text: text, then: config.isFollowUpEnabled ? .followUp : nil, jobs: jobs)
			}
		}
	}

	// MARK: Background jobs

	/// A background task is looking at or operating the screen: say so, so nobody fights it for the
	/// pointer. Refreshed with every action; a foreground task shows its own steps instead.
	private func showUsingComputer() {
		guard state == .idle, !hud.model.isVisible || hud.model.phase == .notice else { return }
		let detail = tasks.count == 1 ? tasks[0].name : ""
		hud.notice(title: "Using computer, stand by", detail: detail, icon: "cursorarrow.click.2", hideAfter: 10)
	}

	/// A task finished a step: the voice bar comes up for a moment to show how far along it is, unless it's in
	/// use, or you turned task updates off. While it's up for anything else, it shows the same bars.
	private func showTaskProgress() {
		guard config.isProgressSpoken, state == .idle, listening == nil, deferred.isEmpty, !hud.model.isVisible,
			Date().timeIntervalSince(progressShownAt) >= Constants.taskProgressGapSeconds
		else { return }
		progressShownAt = Date()
		hud.taskProgress(hideAfter: 3)
	}

	/// Shows a background result now, or once Bol isn't listening or speaking.
	private func deliver(background event: DeferredSpeech.Event) {
		deferred.results.append(event)
		if state == .idle { showDeferredBackground() }
	}

	private func showDeferredBackground() {
		guard !deferred.isEmpty else { return }
		// Idle can follow a silent answer immediately. Give it time on screen before replacing it.
		if (isReplyUnspoken && hud.model.phase == .replied) || hud.model.phase == .error,
			let deadline = hud.model.deadline, deadline > Date()
		{
			DispatchQueue.main.asyncAfter(deadline: .now() + deadline.timeIntervalSinceNow) { [weak self] in
				self?.showDeferredBackground()
			}
			return
		}
		guard let event = deferred.nextResult(state: state, isTranscribing: listening != nil) else {
			if state == .idle, listening == nil { sayAnnouncement() }
			return
		}
		switch event {
		case .result(let prompt, let text, let isError, let jobs, _, let isQuiet):
			if isError {
				hud.error(title: "Didn't work out", detail: "\(prompt): \(text)")
			} else if !config.isSilentMode, !isQuiet {
				// Spoken like any reply; the next one waits until Bol is free again.
				speak(text: text, then: config.isFollowUpEnabled ? .followUp : nil, prompt: prompt, jobs: jobs)
				return
			} else {
				NSSound(named: "Glass")?.play()
				let reply = SpeechText.cleaned(text: text)
				lastReply = reply
				lastReplyText = text
				lastReplyPrompt = prompt
				lastSpokenJobs = jobs
				isReplyUnspoken = true
				hud.model.isReplyToTyped = isQuiet
				hud.replied(
					reply: text, prompt: prompt,
					hideAfter: readingSeconds(text: reply) + 2)
			}
			if !deferred.isEmpty { showDeferredBackground() }
		}
	}

	/// A Mac notification, if you asked for them or probably missed what Bol said.
	private func notify(kind: Notifications.Kind, title: String, body: String, isShownOnly: Bool) {
		let isWanted = config.notifications.shouldNotify(
			isShownOnly: isShownOnly || config.isSilentMode, isAway: Notifications.isAway)
		guard isWanted else { return }
		let text = body.count > 240 ? body.prefix(240) + "…" : body
		Task { await Notifications.shared.post(kind: kind, title: title, body: text) }
	}

	// MARK: Spoken updates

	/// Says that work has started, now or as soon as Bol is free.
	private func announce(text: String, jobs: Set<String> = []) {
		deferred.announcement = (text, Date(), jobs)
		if state == .idle { showDeferredBackground() }
	}

	private func sayAnnouncement() {
		guard let pending = deferred.announcement else { return }
		deferred.announcement = nil
		guard Date().timeIntervalSince(pending.at) < Constants.announcementExpirySeconds else { return }
		announcements.add(text: pending.text)
		say(update: pending.text, about: lastPrompt, jobs: pending.jobs)
	}

	/// Claude hasn't answered or handed the request on yet: say it was heard, rather than stay quiet.
	private func acknowledgeIfSlow(seq: Int) {
		DispatchQueue.main.asyncAfter(deadline: .now() + Constants.acknowledgeSeconds) { [weak self] in
			guard let self, self.requestSeq == seq, self.announcedSeq < seq, self.brainTask == .working,
				!self.isThreadShown,
				self.hasUnansweredRequest
			else { return }
			self.announce(text: "I'm on it.")
		}
	}

	/// The latest request has had no reply of any kind yet.
	private var hasUnansweredRequest: Bool { answeredSeq < requestSeq }

	/// Starts following a piece of work, for updates while it runs.
	private func follow(id: String, name: String?) {
		progress.begin(id: id, name: name, now: Date())
		guard progressTimer == nil else { return }
		progressTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
			self?.sayProgress()
		}
	}

	/// Says how running work is going, if there's something to say and nobody is talking.
	private func sayProgress() {
		guard !progress.isEmpty else {
			progressTimer?.invalidate()
			progressTimer = nil
			return
		}
		guard config.isProgressSpoken, state == .idle, listening == nil, deferred.isEmpty,
			!isPlayingSample, !(hud.model.isVisible && hud.model.phase == .replied),
			let update = progress.next(now: Date(), checkInSeconds: config.progressCheckInSeconds)
		else { return }
		say(
			update: update.text, about: update.name ?? lastPrompt,
			jobs: update.id == ProgressTracker.conversationId ? [] : [update.id])
	}

	/// An update isn't a reply: no follow-up listening after it. In silent mode it's only shown.
	private func say(update text: String, about prompt: String, jobs: Set<String>) {
		let isQuiet = jobs.isEmpty ? quietSeqs.contains(requestSeq) : jobs.isSubset(of: quietJobs)
		if config.isSilentMode || isQuiet {
			hud.notice(
				title: "Update", detail: SpeechText.cleaned(text: text), icon: "hourglass",
				hideAfter: readingSeconds(text: text))
		} else {
			speak(text: text, then: nil, prompt: prompt, jobs: jobs)
		}
	}

	// MARK: Dictation

	/// The dictation key's gestures (see `DictationGesture`).
	private func handleDictation(output: DictationGesture.Output) {
		switch output {
		case .start:
			startDictating()
		case .lock:
			guard case .listening(.dictation) = state, let current = listening else { return }
			if !current.isRevealed {
				current.isRevealed = true
				if case .dictation(let app) = current.mode { hud.dictating(app: app, isLocked: true) }
				updateDucking()
			}
			hud.lockDictation()
		case .finish:
			if case .listening(.dictation) = state { finishListening() }
		case .discard:
			guard case .listening(.dictation) = state, let current = listening else { return }
			endListeningSession()  // not abortListening: a double-tap may follow this tap
			state = .idle
			if current.isRevealed {
				resumeAfterListening()
			} else {
				goIdle(lingerSeconds: 0)  // never shown: whatever the bar shows stays
				showDeferredBackground()
			}
		}
	}

	private func startDictating() {
		settleRewrite()
		switch state {
		case .starting, .listening, .typing:
			// Bol is already listening to you.
			dictationKeys.reset()
			return
		case .speaking:
			stopSpeaking()
		case .idle, .thinking, .rewriting:
			break
		}
		beginListening(mode: .dictation(app: NSWorkspace.shared.frontmostApplication?.localizedName))
	}

	private func paste(dictation text: String, app: String?) {
		guard !text.isEmpty else {
			resumeAfterListening()
			return
		}
		let cleaned = config.dictation.isFillerRemovalEnabled ? FillerWords.removed(from: text) : text
		if config.dictation.isPolishEnabled, Polish.isWorthwhile(text: cleaned) {
			polish(text: cleaned, original: text, app: app)
		} else {
			paste(text: cleaned, original: text, app: app)
		}
	}

	private func paste(text: String, original: String, app: String?) {
		dictations.add(text: text, app: app, original: original)
		if Paster.paste(text: text) {
			resumeAfterListening()
		} else {
			goIdle()
			hud.error(
				title: "Copied, not pasted",
				detail: "Allow Bol under Privacy & Security → Accessibility to paste into apps. It's on your clipboard."
			)
		}
	}

	/// After waiting for Polish. If you've gone to another app since, it doesn't belong there.
	private func paste(text: String, original: String, app: String?, pid: pid_t?) {
		guard pid != NSWorkspace.shared.frontmostApplication?.processIdentifier else {
			paste(text: text, original: original, app: app)
			return
		}
		dictations.add(text: text, app: app, original: original)
		showUnplaced(text: text, prompt: "", title: "You switched apps, so this wasn't pasted")
	}

	/// Has Claude fix the grammar first. What was heard is pasted if that takes too long.
	private func polish(text: String, original: String, app: String?) {
		let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier
		guard let id = begin(rewrite: .polish(text: text, original: original, app: app, pid: pid)) else { return }
		hud.transcribing(text: text, status: "Polishing")
		DispatchQueue.main.asyncAfter(deadline: .now() + Constants.polishSeconds) { [weak self] in
			guard let self, self.rewrite?.id == id else { return }
			Log.info(message: "polish: too slow, pasting it as it is")
			self.settleRewrite()
		}
	}

	// MARK: Selected text

	/// ⌥⇧E: reads what's selected in the app in front and listens for what to do with it.
	func editSelection() {
		switch state {
		case .starting, .listening(.selection): return
		case .listening: abortListening()
		case .typing: hud.stopTyping()
		case .speaking: stopSpeaking()
		case .idle, .thinking, .rewriting: break
		}
		settleRewrite()
		state = workingState
		brain.prepareRewrite()
		selectionReader.read { [weak self] result in
			// You pressed another shortcut while the app was copying.
			guard let self, self.listening == nil, self.state == self.workingState else { return }
			switch result {
			case .success(let selection):
				Log.info(
					message:
						"selection: \(Log.size(of: selection.text)), \(selection.isCopied ? "copied" : "read")\(selection.isReplaceable ? "" : ", can't be replaced")"
				)
				self.selection = selection
				self.beginListening(mode: .selection(app: selection.place.app))
			case .failure(let problem):
				Log.info(message: "selection: \(problem)")
				self.show(problem: problem)
			}
		}
	}

	private func show(problem: SelectionReader.Problem) {
		switch problem {
		case .needsAccessibility:
			hud.error(
				title: "Can't see your selection",
				detail: "Allow Bol under Privacy & Security → Accessibility to work on text in other apps.")
		case .secure:
			hud.error(
				title: "Bol doesn't read password fields",
				detail: "Click outside it and try again. Some apps, such as Terminal, can block reading everywhere.")
		case .nothingSelected:
			hud.notice(
				title: "Nothing selected", detail: "Select some text first, then press the shortcut",
				icon: ShortcutAction.editSelection.icon, hideAfter: 2.4)
		case .tooLong:
			hud.notice(
				title: "That's a lot of text", detail: "Select a shorter part, or ask Bol about the whole document",
				icon: ShortcutAction.editSelection.icon, hideAfter: 3.5)
		}
	}

	private func work(on selection: TextSelection, instruction: String) {
		guard begin(rewrite: .edit(selection, instruction: instruction)) != nil else { return }
		hud.thinking(prompt: instruction)
	}

	/// Hands text to Claude outside the conversation. Returns its id, or nil when that failed and was dealt with.
	private func begin(rewrite kind: Rewrite.Kind) -> String? {
		let rewrite = Rewrite(kind: kind)
		self.rewrite = rewrite
		state = .rewriting
		let isSent: Bool
		switch kind {
		case .edit(let selection, let instruction):
			isSent = brain.rewrite(
				id: rewrite.id, mode: .edit, text: selection.text, instruction: instruction, app: selection.place.app)
		case .polish(let text, _, let app, _):
			isSent = brain.rewrite(id: rewrite.id, mode: .polish, text: text, instruction: nil, app: app)
		}
		guard !isSent else { return rewrite.id }
		receive(rewritten: .init(id: rewrite.id, kind: .error, text: "I couldn't send that request."))
		return nil
	}

	private func receive(rewritten: BrainBridge.Rewritten) {
		guard let rewrite, rewrite.id == rewritten.id else { return }
		switch rewrite.kind {
		case .polish(let text, let original, let app, let pid):
			self.rewrite = nil
			let isUsable = rewritten.kind == .replace && Polish.isPlausible(polished: rewritten.text, original: text)
			if !isUsable { Log.info(message: "polish: not usable, pasting it as it is") }
			paste(text: isUsable ? rewritten.text : text, original: original, app: app, pid: pid)
		case .edit(let selection, let instruction):
			switch rewritten.kind {
			case .replace:
				replace(
					selection: selection, with: selection.fitted(replacement: rewritten.text), instruction: instruction,
					id: rewrite.id)
			case .answer:
				self.rewrite = nil
				if config.isSilentMode {
					showSilently(text: rewritten.text, prompt: instruction)
				} else {
					speak(text: rewritten.text, then: nil, prompt: instruction, jobs: [])
				}
			case .task:
				self.rewrite = nil
				sendToThread(text: instruction, isShown: false, selection: selection)
			case .error:
				self.rewrite = nil
				goIdle()
				hud.error(title: "Couldn't do that", detail: rewritten.text)
			}
		}
	}

	/// Puts the result where the selection was, if it's all still as you left it. Otherwise you get it to copy.
	private func replace(selection: TextSelection, with text: String, instruction: String, id: String) {
		guard selection.isReplaceable else {
			rewrite = nil
			showUnplaced(text: text, prompt: instruction, title: "Here it is")  // you can't type there
			return
		}
		selectionReader.isStillThere(selection: selection) { [weak self] isThere in
			guard let self, self.rewrite?.id == id else { return }  // cancelled
			self.rewrite = nil
			guard isThere, Paster.paste(text: text) else {
				Log.info(message: "selection: gone, showing the result")
				self.showUnplaced(
					text: text, prompt: instruction, title: "Your selection changed, so nothing was replaced")
				return
			}
			self.hud.notice(title: "Replaced", detail: "⌘Z puts back what was there", hideAfter: 1.8)
			self.goIdle(lingerSeconds: 1.8)
		}
	}

	private func showUnplaced(text: String, prompt: String, title: String) {
		hud.result(text: text, prompt: prompt, title: title, hideAfter: readingSeconds(text: text) + 20)
		goIdle()
	}

	/// Esc, or something else needs the voice bar: what was going to happen to a selection doesn't, and a dictation
	/// is pasted as it is.
	private func settleRewrite() {
		guard let rewrite else { return }
		self.rewrite = nil
		brain.cancelRewrite(id: rewrite.id)
		switch rewrite.kind {
		case .edit:
			Log.info(message: "selection: cancelled")
			resumeAfterListening()
		case .polish(let text, let original, let app, let pid):
			paste(text: text, original: original, app: app, pid: pid)
		}
	}

	/// Pastes the last dictation again (its shortcut, ⌥⇧V by default, or the menu).
	func pasteLastDictation() {
		guard let last = dictations.last else {
			hud.notice(
				title: "Nothing dictated yet", detail: "Hold \(config.dictation.key.label) in any app and speak",
				icon: "text.cursor", hideAfter: 2)
			return
		}
		if !Paster.paste(text: last.text) {
			hud.error(
				title: "Copied, not pasted",
				detail: "Allow Bol under Privacy & Security → Accessibility to paste into apps. It's on your clipboard."
			)
		}
	}

	/// Back to whatever Bol was doing before the microphone opened.
	private func resumeAfterListening() {
		goIdle(lingerSeconds: 0)
		if state == .thinking {
			hud.thinking(prompt: lastPrompt)
		}
	}

	private func applyDictation(settings: DictationSettings) {
		dictationKeys.update(settings: settings)
		hud.model.dictationKey = settings.key.glyph
		if !settings.isEnabled, case .listening(.dictation) = state {
			abortListening()
			resumeAfterListening()
		}
	}

	// MARK: Speaking

	/// `prompt` is what it answers, when that isn't your latest request.
	private func speak(text: String, then requested: ListenMode?, prompt: String? = nil, jobs: Set<String>) {
		// No mic connected: listening for a follow-up would only replace the reply with an error.
		let next = requested == .followUp && !AudioCapture.hasInputDevice ? nil : requested
		stopSpeaking()
		let prompt = prompt ?? lastPrompt
		let current = Speech(prompt: prompt, jobs: jobs)
		speech = current
		lastSpokenJobs = jobs
		isReplyUnspoken = false
		hud.model.isReplyToTyped = false
		state = .speaking(then: next)
		lastReply = SpeechText.cleaned(text: text)
		lastReplyText = text
		lastReplyPrompt = prompt
		hud.speaking(reply: lastReplyText, prompt: prompt)
		speaker.speak(text: text, config: config) { [weak self, weak current] in
			guard let self, let current, current === self.speech else { return }
			self.stopSpeaking()
			if let next {
				self.beginListening(mode: next)
			} else {
				let linger = self.readingSeconds(text: self.lastReply)
				self.hud.replied(reply: self.lastReplyText, prompt: prompt, hideAfter: linger)
				self.goIdle(lingerSeconds: linger)
			}
		}
	}

	private func stopTaskSpeech(jobs: Set<String>?) {
		deferred.discard(jobs: jobs)
		guard speech?.concerns(jobs: jobs) == true else {
			if let jobs { speech?.jobs.subtract(jobs) }
			return
		}
		stopSpeaking()
		goIdle()
	}

	private func stopSpeaking() {
		guard speech != nil else { return }
		speech = nil  // first, so the speaker's completion for it is ignored
		speaker.stop()
	}

	/// Silent mode: show the reply in the voice bar, no speech, no follow-up listening.
	private func showSilently(text: String, prompt: String? = nil) {
		let prompt = prompt ?? lastPrompt
		lastReply = SpeechText.cleaned(text: text)
		lastReplyText = text
		lastReplyPrompt = prompt
		lastSpokenJobs = []
		isReplyUnspoken = true
		hud.replied(reply: lastReplyText, prompt: prompt, hideAfter: readingSeconds(text: lastReply) + 2)
		state = workingState
	}
}

/// What Bol said while handing a request to a task, so the reply that ends the turn isn't the same thing again.
struct SpokenAnnouncements {
	private var said: [String] = []

	mutating func add(text: String) { said.append(Self.normalized(text: text)) }

	/// The reply has nothing in it that wasn't just said.
	func cover(reply: String) -> Bool {
		guard !said.isEmpty else { return false }
		return said.reduce(Self.normalized(text: reply)) { $0.replacingOccurrences(of: $1, with: "") }
			.allSatisfy { $0 == " " }
	}

	private static func normalized(text: String) -> String {
		SpeechText.cleaned(text: text).lowercased()
			.components(separatedBy: CharacterSet.alphanumerics.inverted).filter { !$0.isEmpty }.joined(separator: " ")
	}
}

/// What a short utterance means, when it's a reply rather than a request.
enum Intent {
	/// The whole utterance asks to move the running request to the background: "send it to the
	/// background", "background it", "keep going in the background".
	static func isBackgroundCommand(text: String) -> Bool {
		let words = normalized(text: text)
		let patterns = [
			"^(please )?((send|move|put|push|run|do|continue|finish|take) )?(it |this |that |the rest )?((to|in|into|on) )?(the )?background( it| this| that)?( please)?$",
			"^(keep going|keep working|carry on|continue|go on|work on it) in the background( please)?$",
		]
		return patterns.contains { words.range(of: $0, options: .regularExpression) != nil }
	}

	/// A request asked to run in the background from the start ("in the background, find…",
	/// "…and do it in the background"); returns the request without that part.
	static func backgroundRequest(text: String) -> String? {
		let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
		let patterns = [
			"^(?i)(in the background|in background|as a background task|background task)[,:.]?\\s+(?<request>.+)$",
			"^(?i)(?<request>.+?)[,.]?\\s+(and )?(do|run|handle) (it|this|that) (in the background|in background)[.!]?$",
			"^(?i)(?<request>.+?)[,.]?\\s+as a background task[.!]?$",
		]
		for pattern in patterns {
			guard let regex = try? NSRegularExpression(pattern: pattern),
				let match = regex.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
				let range = Range(match.range(withName: "request"), in: trimmed)
			else { continue }
			let request = trimmed[range].trimmingCharacters(in: .whitespacesAndNewlines.union(.punctuationCharacters))
			if !request.isEmpty { return request }
		}
		return nil
	}

	/// A request asked to stay in the foreground ("in the foreground, …", "…, keep it in the
	/// foreground", "…, stay with me"); returns the request without that part.
	static func foregroundRequest(text: String) -> String? {
		let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
		let place = "(in the foreground|in foreground|in front of me|here with me|with me)"
		let patterns = [
			"^(?i)(in the foreground|in foreground|foreground|stay with me|keep it in the foreground)[,:.]?\\s+(?<request>.+)$",
			"^(?i)(?<request>.+?)[,.]?\\s+(and )?(do|run|keep|handle|show) (it|this|that) \(place)[.!]?$",
			"^(?i)(?<request>.+?)[,.]?\\s+(and )?(stay with me|in the foreground|in foreground)[.!]?$",
		]
		for pattern in patterns {
			guard let regex = try? NSRegularExpression(pattern: pattern),
				let match = regex.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
				let range = Range(match.range(withName: "request"), in: trimmed)
			else { continue }
			let request = trimmed[range].trimmingCharacters(in: .whitespacesAndNewlines.union(.punctuationCharacters))
			if !request.isEmpty { return request }
		}
		return nil
	}

	private static func normalized(text: String) -> String {
		text.lowercased().components(separatedBy: CharacterSet.alphanumerics.union(.whitespaces).inverted).joined()
			.split(separator: " ").joined(separator: " ")
	}

	/// The whole utterance is a stop phrase ("stop", "never mind that"). A request that merely starts
	/// with one ("Stop the music and open Notes", "Never mind, what's 12 plus 30?") is a request.
	static func isStopCommand(text: String) -> Bool {
		normalized(text: text).range(
			of:
				"^(ok |okay |please |bol )*(stop|cancel|never ?mind|forget it|forget that|abort|shut up|be quiet|quiet)( it| that| this| please| now| talking| everything| bol)*$",
			options: .regularExpression) != nil
	}
}
