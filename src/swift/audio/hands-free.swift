// A trial: interrupt Bol by talking. Only a build made with BOL_HANDS_FREE=1 has any of this (see build.sh), and it's
// off there until you turn it on. While Bol speaks the mic is open, FluidAudio's echo remover takes Bol's own voice out
// of what it hears, and what's left is you. It all happens on this Mac, in memory, and nothing is kept.
#if BOL_HANDS_FREE
	import AVFoundation
	import CoreAudio
	import FluidAudio
	import IOKit.ps

	struct HandsFreeSettings: Codable, Equatable {
		var isInterruptEnabled = false
		/// Say the wake phrase instead of pressing ⌘J (wake-phrase.swift).
		var isWakeEnabled = false
		var isPausedOnBattery = true
		/// Count what would have interrupted Bol, and let it speak on.
		var isOnlyMeasuring = false
	}

	/// What the mic is measured against. The marks come from the trial in PLAN.md, stage 5.
	enum HandsFreeTuning {
		static let sampleRate = 16000.0
		/// The echo remover works in steps of 16 ms.
		static let hop = 256
		/// Louder than this once Bol's voice is out, and it's somebody talking.
		static let speechDecibels: Float = -48
		/// Heard in this many of the last `windowHops`, so a click or a knock isn't speech.
		static let speechHops = 12
		static let windowHops = 20
		static let smoothingHops = 8
		/// One interruption is counted once.
		static let restHops = 62
		/// Bol's voice is given to the remover this much early: it copes with an echo that's late, not with one that's early.
		static let referenceLeadSeconds = 0.05
		/// How long to wait for what Bol played before taking it as silence.
		static let referenceWaitSeconds = 0.3
		/// What you said before Bol noticed, handed on so your first words aren't lost.
		static let leadSeconds = 1.5
		/// How often a locked screen, another app on the mic, and battery power are checked while Bol speaks.
		static let recheckSeconds = 1.0
	}

	/// What Bol played, by when: the mic's audio is matched with it before the echo remover sees either.
	struct EchoReference {
		private var samples: [Float] = []
		private var start = 0
		private var end: Int { start + samples.count }

		private static func index(seconds: Double) -> Int { Int((seconds * HandsFreeTuning.sampleRate).rounded()) }

		mutating func append(samples new: [Float], at seconds: Double) {
			let at = Self.index(seconds: seconds)
			let gap = at - end
			// Clocks wobble by a few milliseconds between buffers. More than that is a pause in the playing.
			if samples.isEmpty || gap < -Int(HandsFreeTuning.sampleRate) || gap > Int(HandsFreeTuning.sampleRate) {
				samples = new
				start = at
			} else {
				let wobble = Int(HandsFreeTuning.sampleRate * 0.02)
				if gap > wobble { samples += [Float](repeating: 0, count: gap) }
				samples += gap < -wobble ? new.dropFirst(-gap) : new[...]
			}
			let excess = samples.count - Int(HandsFreeTuning.sampleRate * 3)
			if excess > 0 {
				samples.removeFirst(excess)
				start += excess
			}
		}

		func covers(seconds: Double) -> Bool { !samples.isEmpty && Self.index(seconds: seconds) <= end }

		/// `count` samples from `seconds` on, silent where nothing played.
		func read(at seconds: Double, count: Int) -> [Float] {
			let from = Self.index(seconds: seconds)
			return (from..<from + count).map { $0 >= start && $0 < end ? samples[$0 - start] : 0 }
		}
	}

	/// Tells somebody talking from what the echo remover leaves of Bol's voice.
	struct TalkOver {
		private var rest: [Float] = []
		private var energies: [Float] = []
		private var isLoud: [Bool] = []
		private var resting = 0
		/// The loudest moment so far, for the measurements.
		private(set) var loudest: Float = -120

		/// Whether somebody started talking in `samples`.
		mutating func hear(samples: [Float]) -> Bool {
			rest += samples
			var isHeard = false
			while rest.count >= HandsFreeTuning.hop {
				let energy = rest.prefix(HandsFreeTuning.hop).reduce(0) { $0 + $1 * $1 } / Float(HandsFreeTuning.hop)
				rest.removeFirst(HandsFreeTuning.hop)
				energies = (energies + [energy]).suffix(HandsFreeTuning.smoothingHops)
				let decibels = 10 * log10(energies.reduce(0, +) / Float(energies.count) + 1e-12)
				loudest = max(loudest, decibels)
				if resting > 0 {
					resting -= 1
					continue
				}
				isLoud = (isLoud + [decibels > HandsFreeTuning.speechDecibels]).suffix(HandsFreeTuning.windowHops)
				if isLoud.count(where: { $0 }) >= HandsFreeTuning.speechHops {
					isHeard = true
					isLoud = []
					resting = HandsFreeTuning.restHops
				}
			}
			return isHeard
		}
	}

	/// What decides whether the mic may be open while Bol speaks.
	struct HandsFreeConditions: Equatable {
		var isReady = false
		var isLocked = false
		var isMicUsedElsewhere = false
		var isOnBattery = false
		/// Bluetooth headphones play worse while their mic is open, so Bol doesn't wait on one all day.
		var isMicBluetooth = false

		func allow(settings: HandsFreeSettings) -> Bool {
			settings.isInterruptEnabled && isFree(settings: settings)
		}

		func allowWake(settings: HandsFreeSettings) -> Bool {
			settings.isWakeEnabled && !isMicBluetooth && isFree(settings: settings)
		}

		private func isFree(settings: HandsFreeSettings) -> Bool {
			isReady && !isLocked && !isMicUsedElsewhere && !(isOnBattery && settings.isPausedOnBattery)
		}

		static func now(isReady: Bool) -> HandsFreeConditions {
			HandsFreeConditions(
				isReady: isReady, isLocked: Notifications.isAway, isMicUsedElsewhere: isMicUsedByAnotherApp,
				isOnBattery: IOPSGetProvidingPowerSourceType(nil)?.takeUnretainedValue() as String?
					== kIOPMBatteryPowerKey, isMicBluetooth: AudioCapture.isInputBluetooth)
		}

		/// Asks Core Audio which programs record. When it can't say (before macOS 14.2), the answer is yes: a call comes
		/// first.
		private static var isMicUsedByAnotherApp: Bool {
			guard #available(macOS 14.2, *) else { return true }
			var address = AudioObjectPropertyAddress(
				mSelector: kAudioHardwarePropertyProcessObjectList, mScope: kAudioObjectPropertyScopeGlobal,
				mElement: kAudioObjectPropertyElementMain)
			let system = AudioObjectID(kAudioObjectSystemObject)
			var size: UInt32 = 0
			guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr else { return true }
			var processes = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
			guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &processes) == noErr else { return true }
			return processes.prefix(Int(size) / MemoryLayout<AudioObjectID>.size).contains { process in
				number(kAudioProcessPropertyIsRunningInput, of: process) == 1
					&& number(kAudioProcessPropertyPID, of: process) != UInt32(getpid())
			}
		}

		private static func number(_ property: AudioObjectPropertySelector, of process: AudioObjectID) -> UInt32? {
			var address = AudioObjectPropertyAddress(
				mSelector: property, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
			var value: UInt32 = 0
			var size = UInt32(MemoryLayout<UInt32>.size)
			return AudioObjectGetPropertyData(process, &address, 0, nil, &size, &value) == noErr ? value : nil
		}
	}

	/// Numbers only: how often Bol was (or would have been) interrupted, and what listening for it cost.
	struct HandsFreeCounts: Equatable {
		var replies = 0
		var seconds = 0.0
		var interruptions = 0
		var cpuSeconds = 0.0

		var cpuPercent: Int { seconds > 0 ? Int((cpuSeconds / seconds * 100).rounded()) : 0 }
	}

	/// Listens for you while Bol speaks. Main thread, but for `hear` and `played`.
	final class HandsFree: ObservableObject {
		enum Model: Equatable {
			case missing, loading, ready
			case failed(String)
		}

		static let shared = HandsFree()

		@Published private(set) var model = Model.missing
		@Published private(set) var counts = HandsFreeCounts()
		/// Somebody talked over Bol. Main thread. Never called while only measuring.
		var onInterrupt: (() -> Void)?

		private var remover: LocalVqeManager?
		private var work: Task<Void, Never>?
		private var startedAt = Date()
		private var cpuAtStart = 0.0
		private(set) var isListening = false

		private struct Chunk {
			let mic: [Float]
			let reference: [Float]
		}

		/// Shared by the mic, the player and the echo remover, under `lock`.
		private struct Shared {
			var reference = EchoReference()
			var waiting: [(at: Double, samples: [Float])] = []
			var feed: AsyncStream<Chunk>.Continuation?
			/// Not through the echo remover yet.
			var raw: [Float] = []
			/// The last `leadSeconds` that are.
			var clean: [Float] = []
			var loudest: Float = -120
			var interruptions = 0
		}

		private let lock = NSLock()
		private var shared = Shared()
		private var converter: AVAudioConverter?

		// MARK: The model

		/// Downloads the echo remover (19 MB) the first time, then loads it.
		func prepare() {
			switch model {
			case .loading, .ready: return
			case .missing, .failed: model = .loading
			}
			Task { @MainActor in
				do {
					let config = LocalVqeConfig(chunk: .realtime16ms)
					let file = ModelNames.LocalVQE.modelFile(variant: config.variant, chunk: config.chunk)
					let models = try await ModelHub.loadModels(
						.localVqe, modelNames: [file],
						directory: Constants.bolDirectory.appendingPathComponent("models"),
						computeUnits: config.computeUnits,
						variant: ModelNames.LocalVQE.variantKey(variant: config.variant, chunk: config.chunk))
					guard let loaded = models[file] else { throw CocoaError(.fileNoSuchFile) }
					use(remover: LocalVqeManager(config: config, model: loaded))
				} catch {
					Log.info(message: "hands-free: echo remover not loaded: \(error)")
					model = .failed("Couldn't download it. Check your connection and try again.")
				}
			}
		}

		func use(remover: LocalVqeManager) {
			self.remover = remover
			model = .ready
		}

		// MARK: While Bol speaks

		func begin(isOnlyMeasuring: Bool) {
			guard !isListening, let remover else { return }
			isListening = true
			startedAt = Date()
			cpuAtStart = Self.cpuSeconds()
			let (chunks, feed) = AsyncStream.makeStream(of: Chunk.self)
			lock.withLock {
				shared = Shared()
				shared.feed = feed
			}
			work = Task.detached(priority: .userInitiated) { [weak self] in
				do {
					let stream = try await remover.makeStream()
					var talkOver = TalkOver()
					for await chunk in chunks {
						let clean = try await stream.enhance(mic: chunk.mic, reference: chunk.reference)
						let isHeard = talkOver.hear(samples: clean)
						guard let self, !Task.isCancelled else { return }
						self.keep(clean: clean, loudest: talkOver.loudest, isHeard: isHeard)
						guard isHeard, !isOnlyMeasuring else { continue }
						await MainActor.run {
							if self.isListening, !Task.isCancelled { self.onInterrupt?() }
						}
						return
					}
				} catch {
					Log.info(message: "hands-free: echo remover stopped: \(error)")
				}
			}
		}

		/// Bol stopped speaking, or the mic may not be open any more.
		func end() {
			guard isListening else { return }
			isListening = false
			work?.cancel()
			work = nil
			let last = lock.withLock {
				shared.feed?.finish()
				defer { shared = Shared() }
				return shared
			}
			let seconds = Date().timeIntervalSince(startedAt)
			let cpu = Self.cpuSeconds() - cpuAtStart
			counts.replies += 1
			counts.seconds += seconds
			counts.cpuSeconds += cpu
			counts.interruptions += last.interruptions
			// Numbers only, never what was said.
			Log.info(
				message: String(
					format: "hands-free: %.0f s, noticed %d, loudest %.0f dB, Bol's CPU %.0f%%", seconds,
					last.interruptions, last.loudest, seconds > 0 ? cpu / seconds * 100 : 0))
		}

		func resetCounts() { counts = HandsFreeCounts() }

		private func keep(clean: [Float], loudest: Float, isHeard: Bool) {
			lock.withLock {
				shared.raw.removeFirst(min(clean.count, shared.raw.count))
				shared.clean = (shared.clean + clean).suffix(
					Int(HandsFreeTuning.leadSeconds * HandsFreeTuning.sampleRate))
				shared.loudest = loudest
				if isHeard { shared.interruptions += 1 }
			}
		}

		/// Everything heard from just before you spoke until now, without Bol's voice as far as that's been removed.
		func takeLead() -> Data {
			let samples = lock.withLock { shared.clean + shared.raw }
			return samples.map { Int16(max(-1, min(1, $0)) * 32767).littleEndian }.withUnsafeBytes { Data($0) }
		}

		// MARK: Audio (on the mic's and the player's threads)

		/// Mic audio that starts at `seconds` on the Mac's audio clock.
		func hear(pcm: Data, at seconds: Double) {
			let samples = pcm.withUnsafeBytes {
				$0.bindMemory(to: Int16.self).map { Float(Int16(littleEndian: $0)) / 32768 }
			}
			lock.withLock {
				guard shared.feed != nil else { return }
				shared.raw += samples
				shared.waiting.append((seconds, samples))
				sendReady(now: seconds + Double(samples.count) / HandsFreeTuning.sampleRate)
			}
		}

		/// What the player just played.
		func played(buffer: AVAudioPCMBuffer, at time: AVAudioTime) {
			guard time.isHostTimeValid, lock.withLock({ shared.feed != nil }) else { return }
			if converter?.inputFormat != buffer.format {
				converter = AVAudioFormat(
					commonFormat: .pcmFormatFloat32, sampleRate: HandsFreeTuning.sampleRate, channels: 1,
					interleaved: false
				).flatMap { AVAudioConverter(from: buffer.format, to: $0) }
			}
			guard let converter, let mono = PCM.convert(buffer: buffer, converter: converter),
				let data = mono.floatChannelData?[0]
			else { return }
			played(
				samples: Array(UnsafeBufferPointer(start: data, count: Int(mono.frameLength))),
				at: AVAudioTime.seconds(forHostTime: time.hostTime))
		}

		func played(samples: [Float], at seconds: Double) {
			lock.withLock { shared.reference.append(samples: samples, at: seconds) }
		}

		/// Passes on the mic audio whose moment in Bol's voice is known, or won't be. Under `lock`.
		private func sendReady(now: Double) {
			while let (at, samples) = shared.waiting.first {
				let end = at + Double(samples.count) / HandsFreeTuning.sampleRate
				let from = at + HandsFreeTuning.referenceLeadSeconds
				guard
					shared.reference.covers(seconds: end + HandsFreeTuning.referenceLeadSeconds)
						|| now - end >= HandsFreeTuning.referenceWaitSeconds
				else { return }
				shared.waiting.removeFirst()
				shared.feed?.yield(
					Chunk(mic: samples, reference: shared.reference.read(at: from, count: samples.count)))
			}
		}

		private static func cpuSeconds() -> Double {
			var usage = rusage()
			getrusage(RUSAGE_SELF, &usage)
			return Double(usage.ru_utime.tv_sec + usage.ru_stime.tv_sec)
				+ Double(usage.ru_utime.tv_usec + usage.ru_stime.tv_usec) / 1_000_000
		}
	}
#endif
