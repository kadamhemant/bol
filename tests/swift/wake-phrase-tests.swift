#if BOL_HANDS_FREE
	import AVFoundation
	import Foundation
	import Testing

	@testable import Bol

	private let root = URL(fileURLWithPath: #filePath)
		.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

	/// How often the phrase is heard in a recording, given in 80 ms pieces as the mic does.
	private func wakes(in name: String, detector: WakeDetector) throws -> Int {
		let file = try AVAudioFile(forReading: root.appendingPathComponent("tests/swift/wake/\(name).wav"))
		let buffer = try #require(
			AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)))
		try file.read(into: buffer)
		let data = try #require(buffer.floatChannelData?[0])
		var samples = Array(UnsafeBufferPointer(start: data, count: Int(buffer.frameLength)))
		samples += [Float](repeating: 0, count: 16000)
		detector.startOver()
		return stride(from: 0, to: samples.count - 1280, by: 1280).count {
			detector.hear(samples: Array(samples[$0..<$0 + 1280]))
		}
	}

	@Test func thePhraseIsHeardAndASimilarOneIsNot() throws {
		let wake = root.appendingPathComponent(".build/wake")
		let detector = try WakeDetector(
			files: WakeFiles(
				library: wake.appendingPathComponent("lib/libsherpa-onnx-c-api.dylib"),
				model: wake.appendingPathComponent("model")))
		#expect(try wakes(in: "hey-hemu", detector: detector) == 1)
		#expect(try wakes(in: "hey-hemant", detector: detector) == 0)
		// And again: a wake leaves nothing behind.
		#expect(try wakes(in: "hey-hemu", detector: detector) == 1)
	}

	@Test func aMissingDetectorIsAnErrorNotACrash() {
		let nowhere = URL(fileURLWithPath: "/nowhere")
		#expect(throws: WakeDetector.Unavailable.self) {
			try WakeDetector(files: WakeFiles(library: nowhere, model: nowhere))
		}
		#expect(throws: WakeDetector.Unavailable.self) {
			try WakeDetector(
				files: WakeFiles(
					library: root.appendingPathComponent(".build/wake/lib/libsherpa-onnx-c-api.dylib"), model: nowhere))
		}
	}

	@Test func wakingIsOffUntilTurnedOnAndRestsWhenItShould() throws {
		#expect(try !Config.decoded(data: Data("{}".utf8)).handsFree.isWakeEnabled)
		// A config from the first trial knows only about interrupting.
		let older = Data(#"{"handsFree":{"isInterruptEnabled":true}}"#.utf8)
		#expect(try !Config.decoded(data: older).handsFree.isWakeEnabled)
		#expect(!HandsFreeConditions(isReady: true).allowWake(settings: HandsFreeSettings(isInterruptEnabled: true)))

		let on = HandsFreeSettings(isWakeEnabled: true)
		#expect(HandsFreeConditions(isReady: true).allowWake(settings: on))
		#expect(!HandsFreeConditions(isReady: true).allow(settings: on))
		#expect(!HandsFreeConditions(isReady: false).allowWake(settings: on))
		#expect(!HandsFreeConditions(isReady: true, isLocked: true).allowWake(settings: on))
		#expect(!HandsFreeConditions(isReady: true, isMicUsedElsewhere: true).allowWake(settings: on))
		#expect(!HandsFreeConditions(isReady: true, isOnBattery: true).allowWake(settings: on))
		#expect(!HandsFreeConditions(isReady: true, isMicBluetooth: true).allowWake(settings: on))
	}

	@Test func bolWaitsForThePhraseOnlyWhileItIsFree() {
		let states: [Controller.State] = [
			.starting, .idle, .typing, .thinking, .rewriting, .speaking(then: nil),
		]
		#expect(states.filter { $0.needsMic(isInterruptible: false, isWakeable: true) } == [.idle, .thinking])
	}

	@Test(arguments: [
		("Hey Hemu, what's on my calendar today?", "what's on my calendar today?"),
		("Hey, Hemu. Open Chrome.", "Open Chrome."),
		("Hey Haymoo open Chrome", "open Chrome"),
		("hey he moo play some music", "play some music"),
		("Hey Emu, what's the weather?", "what's the weather?"),
		("so anyway. Hey Hemu, set a timer", "set a timer"),
		("Hemu, call Sam", "call Sam"),
		("Hey Hemu.", ""),
		("Hey Emma.", ""),
		("What's the weather?", "What's the weather?"),
		("Move the files he made to Documents", "Move the files he made to Documents"),
		("Send him a message", "Send him a message"),
	])
	func thePhraseIsNotPartOfTheRequest(heard: String, request: String) {
		#expect(WakeText.request(in: heard) == request)
	}
#endif
