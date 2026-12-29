// A trial: say "Hey Hemu" instead of pressing ⌘J. Only a build made with BOL_HANDS_FREE=1 has any of this (see
// build.sh), and it's off there until you turn it on. While it's on, the mic is open whenever Bol is idle or working.
// What it hears is checked on this Mac, in memory, and goes nowhere until the phrase is heard.
#if BOL_HANDS_FREE
	import CSherpaOnnx
	import Foundation

	enum WakeTuning {
		static let phrase = "Hey Hemu"
		/// The phrase in the sounds the model knows (the CMU set), in the ways it hears people say it. Another phrase
		/// needs its own, and its own measurements.
		static let sounds: [String] = ["EY1", "IY1"].flatMap { hey in
			["IY1", "IH1", "EH1", "EY1"].flatMap { first in
				["UW1", "UW0", "OW1", "UH1"].map { "HH \(hey) HH \(first) M \($0)" }
			}
		}
		/// Higher wakes less often. Above 0.3 it starts to miss people.
		static let threshold: Float = 0.15
		/// Added for each sound of the phrase. At 1.5 it woke twice in 5 hours of other talk; at 1, never in 10.
		static let score: Float = 1
		/// Audio from before Bol woke, handed on so the start of your request isn't lost. It holds the phrase too.
		static let leadSeconds = 2.0
		/// A pause this long after your request sends it: your hands may be elsewhere.
		static let pauseSeconds = 1.8
		/// Nothing asked for this long after the phrase, and Bol goes back to waiting.
		static let noRequestSeconds = 7.0
		/// After the mic failed to open, how long until it's tried again.
		static let retrySeconds = 30.0
	}

	/// Where the detector is: inside the app, or where assets/fetch-wake.sh puts it for the tests.
	struct WakeFiles {
		let library: URL
		let model: URL

		static var inApp: WakeFiles {
			WakeFiles(
				library: Bundle.main.bundleURL.appendingPathComponent("Contents/Frameworks/libsherpa-onnx-c-api.dylib"),
				model: Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/wake"))
		}
	}

	/// Hears the phrase in 16 kHz audio. One thread at a time.
	final class WakeDetector {
		struct Unavailable: Error { let reason: String }

		/// The library's functions, found when it's opened, so Bol starts without it.
		private struct Library {
			let create: @convention(c) (UnsafePointer<SherpaOnnxKeywordSpotterConfig>?) -> OpaquePointer?
			let destroy: @convention(c) (OpaquePointer?) -> Void
			let createStream: @convention(c) (OpaquePointer?) -> OpaquePointer?
			let destroyStream: @convention(c) (OpaquePointer?) -> Void
			let accept: @convention(c) (OpaquePointer?, Int32, UnsafePointer<Float>?, Int32) -> Void
			let isReady: @convention(c) (OpaquePointer?, OpaquePointer?) -> Int32
			let decode: @convention(c) (OpaquePointer?, OpaquePointer?) -> Void
			let reset: @convention(c) (OpaquePointer?, OpaquePointer?) -> Void
			let result: @convention(c) (OpaquePointer?, OpaquePointer?) -> UnsafePointer<SherpaOnnxKeywordResult>?
			let destroyResult: @convention(c) (UnsafePointer<SherpaOnnxKeywordResult>?) -> Void

			init(url: URL) throws {
				guard let handle = dlopen(url.path, RTLD_NOW | RTLD_LOCAL) else {
					throw Unavailable(reason: String(cString: dlerror()))
				}
				func find<T>(_ name: String) throws -> T {
					guard let symbol = dlsym(handle, name) else { throw Unavailable(reason: "no \(name)") }
					return unsafeBitCast(symbol, to: T.self)
				}
				create = try find("SherpaOnnxCreateKeywordSpotter")
				destroy = try find("SherpaOnnxDestroyKeywordSpotter")
				createStream = try find("SherpaOnnxCreateKeywordStream")
				destroyStream = try find("SherpaOnnxDestroyOnlineStream")
				accept = try find("SherpaOnnxOnlineStreamAcceptWaveform")
				isReady = try find("SherpaOnnxIsKeywordStreamReady")
				decode = try find("SherpaOnnxDecodeKeywordStream")
				reset = try find("SherpaOnnxResetKeywordStream")
				result = try find("SherpaOnnxGetKeywordResult")
				destroyResult = try find("SherpaOnnxDestroyKeywordResult")
			}
		}

		private let library: Library
		private let spotter: OpaquePointer
		private var stream: OpaquePointer?

		init(files: WakeFiles) throws {
			library = try Library(url: files.library)
			// The library ends the whole program over a missing file, so look first.
			let paths = ["encoder.onnx", "decoder.onnx", "joiner.onnx", "tokens.txt"].map {
				files.model.appendingPathComponent($0).path
			}
			if let missing = paths.first(where: { !FileManager.default.isReadableFile(atPath: $0) }) {
				throw Unavailable(reason: "no \(missing)")
			}
			let keywords = WakeTuning.sounds.map { "\($0) @HEY_HEMU" }.joined(separator: "\n")
			// The library copies these while it loads.
			let strings = (paths + ["cpu", keywords]).map { strdup($0) }
			defer { for string in strings { free(string) } }
			var config = SherpaOnnxKeywordSpotterConfig()
			config.feat_config.sample_rate = 16000
			config.feat_config.feature_dim = 80
			config.model_config.transducer.encoder = UnsafePointer(strings[0])
			config.model_config.transducer.decoder = UnsafePointer(strings[1])
			config.model_config.transducer.joiner = UnsafePointer(strings[2])
			config.model_config.tokens = UnsafePointer(strings[3])
			config.model_config.provider = UnsafePointer(strings[4])
			config.model_config.num_threads = 1
			config.max_active_paths = 4
			config.num_trailing_blanks = 1
			config.keywords_threshold = WakeTuning.threshold
			config.keywords_score = WakeTuning.score
			config.keywords_buf = UnsafePointer(strings[5])
			config.keywords_buf_size = Int32(keywords.utf8.count)
			guard let spotter = library.create(&config) else { throw Unavailable(reason: "the model didn't load") }
			self.spotter = spotter
		}

		deinit {
			if let stream { library.destroyStream(stream) }
			library.destroy(spotter)
		}

		/// Forgets what it heard: the next audio doesn't follow on from it.
		func startOver() {
			if let stream { library.destroyStream(stream) }
			stream = nil
		}

		/// Whether the phrase ended in `samples`, or shortly before.
		func hear(samples: [Float]) -> Bool {
			if stream == nil { stream = library.createStream(spotter) }
			library.accept(stream, 16000, samples, Int32(samples.count))
			var isHeard = false
			while library.isReady(spotter, stream) == 1 {
				library.decode(spotter, stream)
				guard let result = library.result(spotter, stream) else { continue }
				if let keyword = result.pointee.keyword, keyword.pointee != 0 {
					isHeard = true
					library.reset(spotter, stream)
				}
				library.destroyResult(result)
			}
			return isHeard
		}
	}

	/// Waits for the phrase while Bol is idle or working. Main thread, but for `hear`.
	final class WakeListener: ObservableObject {
		enum Model: Equatable {
			case missing, loading, ready, failed
		}

		static let shared = WakeListener()

		@Published private(set) var model = Model.missing
		/// Since Bol opened: how often the phrase was heard, and in how long.
		@Published private(set) var wakes = 0
		@Published private(set) var seconds = 0.0
		/// The phrase was heard. Main thread. Never called while only measuring.
		var onWake: (() -> Void)?

		private(set) var isListening = false
		private var isOnlyMeasuring = false
		private var countedAt = Date()

		private let lock = NSLock()
		private var detector: WakeDetector?
		private var isHearing = false

		func prepare(files: WakeFiles = .inApp) {
			switch model {
			case .loading, .ready: return
			case .missing, .failed: model = .loading
			}
			DispatchQueue.global(qos: .utility).async { [self] in
				let loaded = Result { try WakeDetector(files: files) }
				DispatchQueue.main.async { [self] in
					switch loaded {
					case .success(let detector):
						lock.withLock { self.detector = detector }
						model = .ready
					case .failure(let error):
						Log.info(message: "wake phrase: not loaded: \(error)")
						model = .failed
					}
				}
			}
		}

		func begin(isOnlyMeasuring: Bool) {
			self.isOnlyMeasuring = isOnlyMeasuring
			guard !isListening else { return }
			isListening = true
			countedAt = Date()
			lock.withLock {
				detector?.startOver()
				isHearing = true
			}
		}

		func end() {
			guard isListening else { return }
			count()
			isListening = false
			lock.withLock { isHearing = false }
		}

		/// Brings `seconds` up to date.
		func count() {
			guard isListening else { return }
			seconds += Date().timeIntervalSince(countedAt)
			countedAt = Date()
		}

		func resetCounts() {
			wakes = 0
			seconds = 0
			countedAt = Date()
		}

		/// Mic audio, on the audio queue.
		func hear(pcm: Data) {
			let isHeard = lock.withLock {
				guard isHearing, let detector else { return false }
				return detector.hear(
					samples: pcm.withUnsafeBytes {
						$0.bindMemory(to: Int16.self).map { Float(Int16(littleEndian: $0)) / 32768 }
					})
			}
			guard isHeard else { return }
			DispatchQueue.main.async { [self] in
				guard isListening else { return }
				wakes += 1
				Log.info(message: "wake phrase: heard\(isOnlyMeasuring ? " (only counting)" : "")")
				if !isOnlyMeasuring { onWake?() }
			}
		}
	}

	/// What you asked for, without the phrase that woke Bol. Speech-to-text spells it in many ways.
	enum WakeText {
		private static let hey = #"(?:hey|hay|hi|he|okay|ok|a|ay|eh)"#
		private static let name = #"(?:h?[ea]{1,2}[iy]?\W?m+(?:u|oo|o|ou|ew|uh|ue)|him\s?(?:oo|u)|hima|hemu)"#

		static func request(in text: String) -> String {
			let whole = text.trimmingCharacters(in: .whitespacesAndNewlines)
			let options: String.CompareOptions = [.regularExpression, .caseInsensitive]
			// Two seconds from before Bol woke come along, so other words may stand before the phrase.
			if let phrase = whole.range(of: #"\b\#(hey)\W+\#(name)\b\W*"#, options: options),
				whole.distance(from: whole.startIndex, to: phrase.lowerBound) <= 60
			{
				return String(whole[phrase.upperBound...])
			}
			if let name = whole.range(of: #"^\W*\#(name)\b\W*"#, options: options) {
				return String(whole[name.upperBound...])
			}
			// "Hey Emma." and nothing more: the phrase, misheard.
			if whole.range(of: #"^\W*\#(hey)\W+\w+\W*$"#, options: options) != nil { return "" }
			return whole
		}
	}
#endif
