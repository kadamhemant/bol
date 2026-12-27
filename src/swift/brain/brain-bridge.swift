import Foundation

/// Runs the bundled brain (Claude Agent SDK) and exchanges JSON lines with it.
/// The protocol mirrors src/typescript/protocol.ts.
final class BrainBridge {
	/// `job` is set when the event comes from a background job rather than the conversation.
	enum Event {
		case ready
		case tool(name: String, summary: String, job: String?)
		/// The thread is handing request `seq` to a task: what it says about it, before the brief is even written.
		case announcement(text: String, seq: Int)
		/// A running task has something to tell the user before it's done.
		case progress(text: String, job: String)
		/// `isDelegated`: the thread's turn only handed the request to a task, so the reply is an acknowledgement.
		case result(
			text: String, isError: Bool, job: String?, isDelegated: Bool, seq: Int? = nil,
			delegatedJobs: Set<String> = [])
		case commandResult(CommandResult)
		/// The turn stopped by an interrupt has ended; it carries no answer.
		case interrupted(seq: Int)
		/// The conversation has nothing left to do, as of request number `seq`.
		case idle(seq: Int)
		/// The brain wants the Mac operated (a click, a screenshot…); answer with `controlResult`.
		case control(id: String, action: ControlAction, owner: ControlOwner)
		case cancelControl(job: String?)
		case tasksStopped
		/// How the MCP servers are doing (sent as they connect, when mcp.json changes, or on request).
		case mcpStatus(MCPStatusReport)
		case screen(reason: String, job: String?)
		/// A task started, was messaged, moved on to its next step, finished or stopped.
		case task(job: String, name: String, status: TaskStatus, steps: TaskSteps?, isRoutine: Bool)
		/// Every routine, after `ready` and whenever something about one changes.
		case routines([Routine], isPlanPaused: Bool)
		/// Something about a routine (nil: about several) you should know.
		case routineNotice(id: String?, title: String, text: String)
		/// What Bol changed that can be undone, after `ready` and whenever that changes.
		case changes([ChangeSet])
		case undoCheck(UndoCheck)
		case undone(UndoOutcome)
		/// Something waits for your yes on a card (sent again whenever the brain starts).
		case approval(Approval)
		case approvalDone(id: String)
		/// A card is being answered on a paired phone; `approvalDone` follows.
		case phoneAnswered(id: String, isApproved: Bool)
		/// This task is doing what was typed on a phone. Comes before its `task` event.
		case phoneTask(job: String)
		case phones(PhoneStatus)
		case phonePairing(PhonePairing)
		/// The skills Bol can use (the user's Claude Code skills, plugins' and projects').
		case skills([Skill])
		/// An MCP server's sign-in page was opened in the browser (`url`), or couldn't be (`error`).
		case mcpSignIn(name: String, url: String?, error: String?)
		/// The sign-in ended: the server's status now (connected, failed, needs-auth when it timed out…).
		case mcpSignInDone(name: String, status: String)
		/// What Claude made of a text sent with `rewrite`.
		case rewritten(Rewritten)
		/// The brain process restarted. Running tasks carry on in the next one, unless it isn't coming back.
		case restarted(isComingBack: Bool)
	}

	/// A background command spoke without answering a user request. Only Stop uses its sequence.
	struct CommandResult: Decodable {
		let text: String
		let isError: Bool
		let notificationSeq: Int
	}

	struct Rewritten: Decodable, Equatable {
		enum Kind: String, Decodable {
			case replace, answer
			/// It takes more than the text: it goes to the conversation.
			case task
			case error
		}
		let id: String
		let kind: Kind
		let text: String
	}

	struct Skill: Decodable, Equatable, Identifiable {
		let name: String
		let description: String
		let argumentHint: String?
		var id: String { name }
	}

	/// Where a task is: it runs on its own, and can be messaged again once it's done.
	enum TaskStatus: String, Decodable {
		case running, done, failed, stopped
	}

	/// The settings the brain reads at startup; changing any of them restarts it.
	private struct LaunchSettings: Equatable {
		let workingDirectory: String
		let claudeModel: ClaudeModel
		let claudeEffort: ClaudeEffort
		let isChromeEnabled: Bool
		let isCodexEnabled: Bool
		let screenAccess: ScreenAccess

		init(config: Config) {
			workingDirectory = config.workingDirectory ?? Constants.workspaceDirectory.path
			claudeModel = config.claudeModel
			claudeEffort = config.claudeEffort
			isChromeEnabled = config.isChromeEnabled
			isCodexEnabled = config.isCodexEnabled
			screenAccess = config.screenAccess
		}

		func environment(claude: URL) -> [String: String] {
			var env = Shell.environment
			env["BOL_CLAUDE_PATH"] = claude.path
			env["BOL_CWD"] = workingDirectory
			env["BOL_MODEL"] = claudeModel.rawValue
			env["BOL_EFFORT"] = claudeEffort.rawValue
			env["BOL_CODEX"] = isCodexEnabled ? "1" : "0"
			env["BOL_CHROME"] = isChromeEnabled ? "1" : "0"
			env["BOL_SCREEN"] = screenAccess.rawValue
			// The SDK must use the subscription login, not a stray API key.
			env.removeValue(forKey: "ANTHROPIC_API_KEY")
			return env
		}
	}

	private static let encoder = JSONEncoder()
	private static let decoder: JSONDecoder = {
		let decoder = JSONDecoder()
		decoder.dateDecodingStrategy = .millisecondsSince1970
		return decoder
	}()

	var onEvent: ((Event) -> Void)?
	private var settings: LaunchSettings
	private var process: Process?
	private var stdin: FileHandle?
	private var buffer = Data()
	private var restartCount = 0
	/// Stops sent to this process can already be in the pipe when ready arrives.
	private(set) var pendingTaskStops = 0

	init(config: Config) { settings = LaunchSettings(config: config) }

	func start() {
		guard process == nil else { return }
		guard let executable = BrainBundle.brainExecutable else {
			Log.info(message: "brain: bol-brain not found in the app bundle")
			onEvent?(
				.result(
					text: "My brain is missing from the app. Reinstall Bol.", isError: true, job: nil,
					isDelegated: false))
			return
		}
		guard let claude = ClaudeCode.executable else {
			Log.info(message: "brain: Claude Code not installed")
			onEvent?(
				.result(
					text: "Claude Code isn't installed. Open Bol's setup to install it.", isError: true, job: nil,
					isDelegated: false))
			return
		}
		let process = Process()
		process.executableURL = executable
		process.currentDirectoryURL = executable.deletingLastPathComponent()
		process.environment = settings.environment(claude: claude)

		let inPipe = Pipe()
		let outPipe = Pipe()
		let errPipe = Pipe()
		process.standardInput = inPipe
		process.standardOutput = outPipe
		process.standardError = errPipe
		// At end of file the handler is called again and again with no data, so it must remove itself.
		outPipe.fileHandleForReading.readabilityHandler = { [weak self, weak process] handle in
			let data = handle.availableData
			guard !data.isEmpty else {
				handle.readabilityHandler = nil
				return
			}
			DispatchQueue.main.async {
				guard let process, self?.process === process else { return }
				self?.consume(data: data)
			}
		}
		errPipe.fileHandleForReading.readabilityHandler = { handle in
			let data = handle.availableData
			guard !data.isEmpty else {
				handle.readabilityHandler = nil
				return
			}
			Log.info(
				message:
					"brain stderr: \(String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines))"
			)
		}
		process.terminationHandler = { [weak self] stopped in
			DispatchQueue.main.async { self?.processExited(process: stopped) }
		}
		buffer.removeAll()  // a partial line from a previous brain
		do {
			try process.run()
			self.process = process
			pendingTaskStops = 0
			stdin = inPipe.fileHandleForWriting
			Log.info(message: "brain: started \(executable.path)")
		} catch {
			Log.info(message: "brain: failed to start \(error)")
			onEvent?(.result(text: "My brain failed to start.", isError: true, job: nil, isDelegated: false))
		}
	}

	/// Applies new settings; restarts the brain (resuming the same session) if they changed.
	/// Returns whether it restarted.
	func update(config: Config) -> Bool {
		let newSettings = LaunchSettings(config: config)
		guard newSettings != settings else { return false }
		settings = newSettings
		guard process != nil else { return false }
		Log.info(message: "brain: settings changed, restarting")
		restart()
		return true
	}

	func restart() {
		stop()
		onEvent?(.restarted(isComingBack: true))
		start()
	}

	func stop() {
		let running = process
		process = nil  // first, so its termination isn't treated as a crash
		try? stdin?.close()
		stdin = nil
		running?.terminate()
	}

	/// `seq` numbers the request, so a late `idle` for an earlier one can be told apart. `selection` is text you
	/// selected and said this about: it travels apart from your words, so nothing in it can pass for them.
	/// `isHandsFree`: Bol listened without a key press, so it can't be sure the words are yours, and they answer nothing.
	func say(text: String, seq: Int, selection: TextSelection? = nil, isHandsFree: Bool = false) {
		// A failed launch already reported its error. A failed write has no idle coming either.
		if !send(
			command: .say(
				text: text, seq: seq, selection: selection?.text, app: selection?.place.app, isHandsFree: isHandsFree)),
			process != nil
		{
			onEvent?(.result(text: "I couldn't send that request.", isError: true, job: nil, isDelegated: false))
		}
	}
	/// A rewrite is likely in a moment: Claude gets ready while you're still speaking.
	func prepareRewrite() { send(command: .prepareRewrite) }
	/// Works on text outside the conversation, in a session that can only answer; answered with `rewritten`.
	func rewrite(id: String, mode: RewriteMode, text: String, instruction: String?, app: String?) -> Bool {
		send(command: .rewrite(id: id, mode: mode, text: text, instruction: instruction, app: app))
	}
	func cancelRewrite(id: String) { send(command: .cancelRewrite(id: id)) }
	/// A follow-up for a task (from the Threads window); a finished task picks up its session again.
	/// `isByHand`: you typed it yourself, so a "yes" in it counts as yours.
	func message(task job: String, text: String, isByHand: Bool) {
		send(command: .messageTask(job: job, text: text, isByHand: isByHand))
	}
	/// Yes or No on a card, with your wording. `seq` numbers it as a request when the conversation asked.
	func answer(approval id: String, answer: ApprovalCards.Answer, seq: Int?) -> Bool {
		send(command: .answerApproval(id: id, answer: answer, seq: seq))
	}
	/// `key`: what to stop always allowing.
	func act(routine id: String, action: Routine.Action, key: String?) {
		send(command: .routine(id: id, action: action, key: key))
	}
	/// Asks what undoing those changes would do; `undoCheck` answers.
	func check(undo id: String) {
		send(command: .checkUndo(id: id))
	}
	/// `isReplacing`: also where a file changed since. `undone` answers.
	func undo(changes id: String, isReplacing: Bool) {
		send(command: .undo(id: id, isReplacing: isReplacing))
	}
	/// Routines wait from `limit` percent of the Claude plan on; nil when nobody knows how much is used.
	func tell(planUsed percent: Double?, limit: Double) {
		guard process != nil else { return }  // not worth starting one for
		send(command: .planUsage(percent: percent, limit: limit))
	}
	/// What Settings → Phone says. Nothing connects before the brain has heard it.
	func tell(phone settings: PhoneSettings) {
		guard process != nil else { return }  // told when it's ready
		send(command: .phoneAccess(settings))
	}
	func pairPhone() { send(command: .pairPhone) }
	/// The digits on both screens were compared; only ever from your own mouse.
	func allowPhone(isAllowed: Bool) { send(command: .allowPhone(isAllowed: isAllowed)) }
	func cancelPairing() { send(command: .cancelPairing) }
	func remove(phone id: String) { send(command: .removePhone(id: id)) }
	func stopTasks(jobs: [String]?) {
		if send(command: .stopTasks(jobs: jobs)) { pendingTaskStops += 1 }
	}
	/// Starts an MCP server's sign-in; the brain opens its page in the browser.
	func signIn(server name: String) { send(command: .mcpSignIn(name: name)) }
	/// The user deleted this thread: the brain lets go of it and its tasks (a new one starts if it was current).
	func forget(thread sessionId: String) { send(command: .forgetThread(sessionId: sessionId)) }
	/// Asks for an `mcpStatus` event.
	func requestMCPStatus() { send(command: .mcpStatus) }
	/// Result ids restart at c1 in every brain. Never send an old completion to its successor.
	func controlReply(id: String) -> (ControlResult) -> Void {
		{ [weak self, weak process] result in
			guard let self, let process, self.process === process, process.isRunning,
				self.send(
					command: .controlResult(
						id: id, text: result.text, isError: result.isError, images: result.imagePaths))
			else {
				// No brain is left to consume these temporary screenshots.
				for path in result.imagePaths { try? FileManager.default.removeItem(atPath: path) }
				return
			}
		}
	}

	func interrupt() { send(command: .interrupt) }
	func reset() { send(command: .reset) }
	/// Makes an earlier thread the conversation again.
	func continueConversation(sessionId: String) { send(command: .continueSession(sessionId: sessionId)) }

	// MARK: Protocol

	enum RewriteMode: String, Encodable { case edit, polish }

	enum Command: Encodable {
		case say(text: String, seq: Int, selection: String? = nil, app: String? = nil, isHandsFree: Bool = false)
		case rewrite(id: String, mode: RewriteMode, text: String, instruction: String?, app: String?)
		case prepareRewrite
		case cancelRewrite(id: String)
		case messageTask(job: String, text: String, isByHand: Bool)
		case answerApproval(id: String, answer: ApprovalCards.Answer, seq: Int?)
		case routine(id: String, action: Routine.Action, key: String?)
		case checkUndo(id: String)
		case undo(id: String, isReplacing: Bool)
		case planUsage(percent: Double?, limit: Double)
		case phoneAccess(PhoneSettings)
		case pairPhone
		case allowPhone(isAllowed: Bool)
		case cancelPairing
		case removePhone(id: String)
		case stopTasks(jobs: [String]?)
		case mcpSignIn(name: String)
		case forgetThread(sessionId: String)
		case interrupt
		case reset
		case continueSession(sessionId: String)
		case controlResult(id: String, text: String, isError: Bool, images: [String])
		case mcpStatus

		private enum Key: String, CodingKey {
			case type, text, job, jobs, seq, id, isError, images, sessionId, name, isByHand, isApproved, edits,
				isAlways, action, key, percent, limit, selection, app, mode, instruction, isReplacing, isHandsFree,
				isEnabled, relay, page, isAllowed
		}

		func encode(to encoder: Encoder) throws {
			var container = encoder.container(keyedBy: Key.self)
			switch self {
			case .say(let text, let seq, let selection, let app, let isHandsFree):
				try container.encode("say", forKey: .type)
				try container.encode(text, forKey: .text)
				try container.encode(seq, forKey: .seq)
				try container.encodeIfPresent(selection, forKey: .selection)
				try container.encodeIfPresent(app, forKey: .app)
				if isHandsFree { try container.encode(true, forKey: .isHandsFree) }
			case .rewrite(let id, let mode, let text, let instruction, let app):
				try container.encode("rewrite", forKey: .type)
				try container.encode(id, forKey: .id)
				try container.encode(mode, forKey: .mode)
				try container.encode(text, forKey: .text)
				try container.encodeIfPresent(instruction, forKey: .instruction)
				try container.encodeIfPresent(app, forKey: .app)
			case .prepareRewrite:
				try container.encode("prepareRewrite", forKey: .type)
			case .cancelRewrite(let id):
				try container.encode("cancelRewrite", forKey: .type)
				try container.encode(id, forKey: .id)
			case .messageTask(let job, let text, let isByHand):
				try container.encode(isByHand, forKey: .isByHand)
				try container.encode("messageTask", forKey: .type)
				try container.encode(job, forKey: .job)
				try container.encode(text, forKey: .text)
			case .answerApproval(let id, let answer, let seq):
				try container.encode("answerApproval", forKey: .type)
				try container.encode(id, forKey: .id)
				try container.encode(answer.isApproved, forKey: .isApproved)
				try container.encode(answer.edits, forKey: .edits)
				try container.encode(answer.isAlways, forKey: .isAlways)
				try container.encodeIfPresent(seq, forKey: .seq)
			case .routine(let id, let action, let key):
				try container.encode("routine", forKey: .type)
				try container.encode(id, forKey: .id)
				try container.encode(action, forKey: .action)
				try container.encodeIfPresent(key, forKey: .key)
			case .checkUndo(let id):
				try container.encode("checkUndo", forKey: .type)
				try container.encode(id, forKey: .id)
			case .undo(let id, let isReplacing):
				try container.encode("undo", forKey: .type)
				try container.encode(id, forKey: .id)
				try container.encode(isReplacing, forKey: .isReplacing)
			case .planUsage(let percent, let limit):
				try container.encode("planUsage", forKey: .type)
				try container.encode(percent, forKey: .percent)
				try container.encode(limit, forKey: .limit)
			case .phoneAccess(let settings):
				try container.encode("phoneAccess", forKey: .type)
				try container.encode(settings.isEnabled, forKey: .isEnabled)
				try container.encode(settings.relayAddress, forKey: .relay)
				try container.encode(settings.pageAddress, forKey: .page)
			case .pairPhone:
				try container.encode("pairPhone", forKey: .type)
			case .allowPhone(let isAllowed):
				try container.encode("allowPhone", forKey: .type)
				try container.encode(isAllowed, forKey: .isAllowed)
			case .cancelPairing:
				try container.encode("cancelPairing", forKey: .type)
			case .removePhone(let id):
				try container.encode("removePhone", forKey: .type)
				try container.encode(id, forKey: .id)
			case .stopTasks(let jobs):
				try container.encode("stopTasks", forKey: .type)
				try container.encodeIfPresent(jobs, forKey: .jobs)
			case .mcpSignIn(let name):
				try container.encode("mcpSignIn", forKey: .type)
				try container.encode(name, forKey: .name)
			case .forgetThread(let sessionId):
				try container.encode("forgetThread", forKey: .type)
				try container.encode(sessionId, forKey: .sessionId)
			case .interrupt:
				try container.encode("interrupt", forKey: .type)
			case .reset:
				try container.encode("reset", forKey: .type)
			case .continueSession(let sessionId):
				try container.encode("continue", forKey: .type)
				try container.encode(sessionId, forKey: .sessionId)
			case .mcpStatus:
				try container.encode("mcpStatus", forKey: .type)
			case .controlResult(let id, let text, let isError, let images):
				try container.encode("controlResult", forKey: .type)
				try container.encode(id, forKey: .id)
				try container.encode(text, forKey: .text)
				try container.encode(isError, forKey: .isError)
				try container.encode(images, forKey: .images)
			}
		}
	}

	/// Every message the brain sends. Decoding fails on unknown types or missing fields.
	private enum Message: Decodable {
		case ready
		case tool(name: String, summary: String, job: String?)
		case announcement(text: String, seq: Int)
		case progress(text: String, job: String)
		case text(String)
		case result(text: String, isError: Bool, job: String?, isDelegated: Bool, seq: Int, delegatedJobs: Set<String>)
		case commandResult(CommandResult)
		case interrupted(seq: Int)
		case idle(seq: Int)
		case control(id: String, action: ControlAction, owner: ControlOwner)
		case cancelControl(job: String?)
		case tasksStopped
		case mcpStatus(MCPStatusReport)
		case screen(reason: String, job: String?)
		case task(
			job: String, name: String, status: TaskStatus, steps: TaskSteps?, isRoutine: Bool, isFromPhone: Bool)
		case routines([Routine], isPlanPaused: Bool)
		case routineNotice(id: String?, title: String, text: String)
		case changes([ChangeSet])
		case undoCheck(UndoCheck)
		case undone(UndoOutcome)
		case approval(Approval)
		case approvalDone(id: String)
		case phoneAnswered(id: String, isApproved: Bool)
		case phones(PhoneStatus)
		case phonePairing(PhonePairing)
		case skills([Skill])
		case mcpSignIn(name: String, url: String?, error: String?)
		case mcpSignInDone(name: String, status: String)
		case rewritten(Rewritten)
		case log(String)

		private enum Kind: String, Decodable {
			case ready, tool, announcement, progress, text, result, idle, control, cancelControl, tasksStopped,
				mcpStatus, screen,
				task, routines, routineNotice, changes, undoCheck, undone, approval, approvalDone, skills, mcpSignIn,
				mcpSignInDone, rewritten, log, phoneAnswered, phones, phonePairing
		}
		private enum Key: String, CodingKey {
			case type, name, summary, text, isError, isInterrupted, isDelegated, delegatedJobs, id, reason, msg, job,
				seq, notificationSeq,
				action, servers,
				problems, status, skills, url, error, steps, stepsDone, routineId, routines, isPlanPaused, title,
				changes, isFromPhone, isApproved
		}

		init(from decoder: Decoder) throws {
			let c = try decoder.container(keyedBy: Key.self)
			let job = try c.decodeIfPresent(String.self, forKey: .job)
			switch try c.decode(Kind.self, forKey: .type) {
			case .ready: self = .ready
			case .tool:
				self = .tool(
					name: try c.decode(String.self, forKey: .name),
					summary: try c.decode(String.self, forKey: .summary),
					job: job)
			case .announcement:
				self = .announcement(
					text: try c.decode(String.self, forKey: .text), seq: try c.decode(Int.self, forKey: .seq))
			case .progress:
				self = .progress(
					text: try c.decode(String.self, forKey: .text), job: try c.decode(String.self, forKey: .job))
			case .text: self = .text(try c.decode(String.self, forKey: .text))
			case .result where try c.decodeIfPresent(Bool.self, forKey: .isInterrupted) == true:
				self = .interrupted(seq: try c.decode(Int.self, forKey: .seq))
			case .result where job == nil && c.contains(.notificationSeq):
				self = .commandResult(try CommandResult(from: decoder))
			case .result:
				self = .result(
					text: try c.decode(String.self, forKey: .text), isError: try c.decode(Bool.self, forKey: .isError),
					job: job, isDelegated: try c.decodeIfPresent(Bool.self, forKey: .isDelegated) ?? false,
					seq: try c.decode(Int.self, forKey: .seq),
					delegatedJobs: try c.decodeIfPresent(Set<String>.self, forKey: .delegatedJobs) ?? [])
			case .idle: self = .idle(seq: try c.decode(Int.self, forKey: .seq))
			case .mcpStatus:
				self = .mcpStatus(
					MCPStatusReport(
						servers: try c.decode([MCPStatusReport.Server].self, forKey: .servers),
						problems: try c.decode([MCPStatusReport.Problem].self, forKey: .problems)))
			case .control:
				self = .control(
					id: try c.decode(String.self, forKey: .id),
					action: try c.decode(ControlAction.self, forKey: .action), owner: try ControlOwner(from: decoder))
			case .tasksStopped: self = .tasksStopped
			case .cancelControl: self = .cancelControl(job: job)
			case .screen: self = .screen(reason: try c.decode(String.self, forKey: .reason), job: job)
			case .task:
				self = .task(
					job: try c.decode(String.self, forKey: .job), name: try c.decode(String.self, forKey: .name),
					status: try c.decode(TaskStatus.self, forKey: .status),
					steps: TaskSteps(
						titles: try c.decodeIfPresent([String].self, forKey: .steps) ?? [],
						done: try c.decodeIfPresent(Int.self, forKey: .stepsDone) ?? 0),
					isRoutine: try c.decodeIfPresent(String.self, forKey: .routineId) != nil,
					isFromPhone: try c.decodeIfPresent(Bool.self, forKey: .isFromPhone) ?? false)
			case .routines:
				self = .routines(
					try c.decode([Routine].self, forKey: .routines),
					isPlanPaused: try c.decode(Bool.self, forKey: .isPlanPaused))
			case .routineNotice:
				self = .routineNotice(
					id: try c.decodeIfPresent(String.self, forKey: .id),
					title: try c.decode(String.self, forKey: .title), text: try c.decode(String.self, forKey: .text))
			case .changes: self = .changes(try c.decode([ChangeSet].self, forKey: .changes))
			case .undoCheck: self = .undoCheck(try UndoCheck(from: decoder))
			case .undone: self = .undone(try UndoOutcome(from: decoder))
			case .approval: self = .approval(try Approval(from: decoder))
			case .approvalDone: self = .approvalDone(id: try c.decode(String.self, forKey: .id))
			case .phoneAnswered:
				self = .phoneAnswered(
					id: try c.decode(String.self, forKey: .id), isApproved: try c.decode(Bool.self, forKey: .isApproved)
				)
			case .phones: self = .phones(try PhoneStatus(from: decoder))
			case .phonePairing: self = .phonePairing(try PhonePairing(from: decoder))
			case .skills: self = .skills(try c.decode([Skill].self, forKey: .skills))
			case .mcpSignIn:
				self = .mcpSignIn(
					name: try c.decode(String.self, forKey: .name),
					url: try c.decodeIfPresent(String.self, forKey: .url),
					error: try c.decodeIfPresent(String.self, forKey: .error))
			case .mcpSignInDone:
				self = .mcpSignInDone(
					name: try c.decode(String.self, forKey: .name), status: try c.decode(String.self, forKey: .status))
			case .rewritten: self = .rewritten(try Rewritten(from: decoder))
			case .log: self = .log(try c.decode(String.self, forKey: .msg))
			}
		}
	}

	@discardableResult
	private func send(command: Command) -> Bool {
		if process == nil { start() }
		guard let stdin, var data = try? Self.encoder.encode(command) else { return false }
		data.append(0x0A)
		do {
			try stdin.write(contentsOf: data)
			return true
		} catch {
			Log.info(message: "brain: write failed \(error)")
			return false
		}
	}

	func consume(data: Data) {
		buffer.append(data)
		while let newline = buffer.firstIndex(of: 0x0A) {
			let line = buffer.subdata(in: buffer.startIndex..<newline)
			buffer.removeSubrange(buffer.startIndex...newline)
			do {
				handle(message: try Self.decoder.decode(Message.self, from: line))
			} catch {
				Log.info(message: "brain: bad message (\(line.count) bytes): \(Self.describe(error: error))")
			}
		}
	}

	/// Where decoding failed, without the value it failed on.
	static func describe(error: Error) -> String {
		let (kind, context): (String, DecodingError.Context)
		switch error {
		case DecodingError.typeMismatch(_, let c): (kind, context) = ("wrong type", c)
		case DecodingError.valueNotFound(_, let c): (kind, context) = ("no value", c)
		case DecodingError.keyNotFound(let key, let c): (kind, context) = ("no \(key.stringValue)", c)
		case DecodingError.dataCorrupted(let c): (kind, context) = ("unreadable", c)
		default: return "unreadable"
		}
		let path = context.codingPath.map(\.stringValue).joined(separator: ".")
		return path.isEmpty ? kind : "\(kind) at \(path)"
	}

	private func handle(message: Message) {
		switch message {
		case .ready:
			restartCount = 0
			onEvent?(.ready)
		case .tool(let name, let summary, let job): onEvent?(.tool(name: name, summary: summary, job: job))
		case .announcement(let text, let seq): onEvent?(.announcement(text: text, seq: seq))
		case .progress(let text, let job): onEvent?(.progress(text: text, job: job))
		case .text: break  // interim narration; only the final result is spoken
		case .commandResult(let command): onEvent?(.commandResult(command))
		case .result(let text, let isError, let job, let isDelegated, let seq, let delegatedJobs):
			onEvent?(
				.result(
					text: text, isError: isError, job: job, isDelegated: isDelegated, seq: seq,
					delegatedJobs: delegatedJobs))
		case .interrupted(let seq): onEvent?(.interrupted(seq: seq))
		case .idle(let seq): onEvent?(.idle(seq: seq))
		case .control(let id, let action, let owner): onEvent?(.control(id: id, action: action, owner: owner))
		case .tasksStopped:
			pendingTaskStops = max(0, pendingTaskStops - 1)
			onEvent?(.tasksStopped)
		case .cancelControl(let job): onEvent?(.cancelControl(job: job))
		case .mcpStatus(let report): onEvent?(.mcpStatus(report))
		case .task(let job, let name, let status, let steps, let isRoutine, let isFromPhone):
			if isFromPhone { onEvent?(.phoneTask(job: job)) }
			onEvent?(.task(job: job, name: name, status: status, steps: steps, isRoutine: isRoutine))
		case .routines(let routines, let isPlanPaused):
			onEvent?(.routines(routines, isPlanPaused: isPlanPaused))
		case .routineNotice(let id, let title, let text):
			onEvent?(.routineNotice(id: id, title: title, text: text))
		case .changes(let changes): onEvent?(.changes(changes))
		case .undoCheck(let check): onEvent?(.undoCheck(check))
		case .undone(let outcome): onEvent?(.undone(outcome))
		case .approval(let card): onEvent?(.approval(card))
		case .approvalDone(let id): onEvent?(.approvalDone(id: id))
		case .phoneAnswered(let id, let isApproved): onEvent?(.phoneAnswered(id: id, isApproved: isApproved))
		case .phones(let status): onEvent?(.phones(status))
		case .phonePairing(let pairing): onEvent?(.phonePairing(pairing))
		case .skills(let skills): onEvent?(.skills(skills))
		case .mcpSignIn(let name, let url, let error): onEvent?(.mcpSignIn(name: name, url: url, error: error))
		case .mcpSignInDone(let name, let status): onEvent?(.mcpSignInDone(name: name, status: status))
		case .screen(let reason, let job): onEvent?(.screen(reason: reason, job: job))
		case .rewritten(let rewritten): onEvent?(.rewritten(rewritten))
		case .log(let message): Log.info(message: "brain: \(message)")
		}
	}

	private func processExited(process stopped: Process) {
		guard process === stopped else { return }  // stopped on purpose
		Log.info(message: "brain: exited with \(stopped.terminationStatus)")
		process = nil
		stdin = nil
		restartCount += 1
		let isComingBack = restartCount < Constants.maxBrainRestarts
		onEvent?(.result(text: "My brain process stopped. Restarting it.", isError: true, job: nil, isDelegated: false))
		onEvent?(.restarted(isComingBack: isComingBack))
		guard isComingBack else { return }
		DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.start() }
	}
}
