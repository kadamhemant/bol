import Foundation
import Testing

@testable import Bol

@Test func theMicIsOnlyOpenWhileBolListens() {
	let closed: [Controller.State] = [
		.starting, .idle, .typing, .thinking, .rewriting, .speaking(then: nil), .speaking(then: .followUp),
	]
	for state in closed { #expect(!state.needsMic(isInterruptible: false)) }
	for mode in [Controller.ListenMode.manual, .followUp, .dictation(app: nil), .selection(app: nil)] {
		#expect(Controller.State.listening(mode).needsMic(isInterruptible: false))
	}
	// Interrupting opens it while Bol speaks, and at no other time.
	#expect(closed.filter { $0.needsMic(isInterruptible: true) } == [.speaking(then: nil), .speaking(then: .followUp)])
}

@Test func whatIsHeardHandsFreeSaysSo() throws {
	func json(_ command: BrainBridge.Command) throws -> [String: Any] {
		try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(command)) as? [String: Any])
	}
	#expect(try json(.say(text: "yes", seq: 1, isHandsFree: true))["isHandsFree"] as? Bool == true)
	#expect(try json(.say(text: "yes", seq: 1))["isHandsFree"] == nil)
}

#if BOL_HANDS_FREE
	private func tone(decibels: Float, seconds: Double) -> [Float] {
		let peak = pow(10, decibels / 20) * Float(2).squareRoot()
		return (0..<Int(seconds * 16000)).map { peak * sin(Float($0) * 0.2) }
	}

	@Test func interruptingIsOffUntilTurnedOn() throws {
		let ready = HandsFreeConditions(isReady: true)
		#expect(!ready.allow(settings: Config().handsFree))
		// A config from before the trial has nothing about it.
		#expect(try Config.decoded(data: Data("{}".utf8)).handsFree == HandsFreeSettings())
	}

	@Test func interruptingPausesWhenItShould() {
		var settings = HandsFreeSettings(isInterruptEnabled: true)
		#expect(HandsFreeConditions(isReady: true).allow(settings: settings))
		#expect(!HandsFreeConditions(isReady: false).allow(settings: settings))
		#expect(!HandsFreeConditions(isReady: true, isLocked: true).allow(settings: settings))
		#expect(!HandsFreeConditions(isReady: true, isMicUsedElsewhere: true).allow(settings: settings))
		#expect(!HandsFreeConditions(isReady: true, isOnBattery: true).allow(settings: settings))
		settings.isPausedOnBattery = false
		#expect(HandsFreeConditions(isReady: true, isOnBattery: true).allow(settings: settings))
	}

	@Test func talkingIsToldFromLeftoversAndClicks() {
		/// The 80 ms pieces, as the mic delivers them, that ended with somebody noticed.
		func noticed(_ samples: [Float]) -> (pieces: [Int], loudest: Float) {
			var talkOver = TalkOver()
			var pieces: [Int] = []
			for (piece, start) in stride(from: 0, to: samples.count, by: 1280).enumerated()
			where talkOver.hear(samples: Array(samples[start..<min(start + 1280, samples.count)])) {
				pieces.append(piece)
			}
			return (pieces, talkOver.loudest)
		}
		let quiet = noticed(tone(decibels: -60, seconds: 5))
		#expect(quiet.pieces.isEmpty)
		#expect(abs(quiet.loudest - -60) < 1)

		// A knock is loud but short.
		#expect(noticed(tone(decibels: -20, seconds: 0.03) + tone(decibels: -70, seconds: 1)).pieces.isEmpty)

		// Talking that starts after a second is noticed within a third of one, and once.
		let talk = noticed(tone(decibels: -70, seconds: 1) + tone(decibels: -35, seconds: 0.9)).pieces
		#expect(talk.count == 1)
		#expect(talk.allSatisfy { $0 >= 12 && $0 <= 16 })
	}

	@Test func bolsVoiceIsMatchedToTheMicByTime() {
		var played = EchoReference()
		#expect(!played.covers(seconds: 10))
		played.append(samples: [Float](repeating: 1, count: 1600), at: 10)
		// The next buffer's clock is 3 ms off: still the same sound going on.
		played.append(samples: [Float](repeating: 2, count: 1600), at: 10.103)
		#expect(
			played.read(at: 10.09, count: 320) == [Float](repeating: 1, count: 160) + [Float](repeating: 2, count: 160))
		#expect(played.covers(seconds: 10.2))
		#expect(!played.covers(seconds: 10.21))
		// Before and after it, silence.
		#expect(played.read(at: 9.99, count: 161) == [Float](repeating: 0, count: 160) + [1])
		// A pause in the playing is silence too.
		played.append(samples: [Float](repeating: 3, count: 1600), at: 10.5)
		#expect(played.read(at: 10.3, count: 1) == [0])
		#expect(played.read(at: 10.55, count: 1) == [3])
		// Only the last few seconds are kept.
		for step in 0..<50 { played.append(samples: [Float](repeating: 4, count: 1600), at: 10.6 + Double(step) / 10) }
		#expect(played.read(at: 10.55, count: 1) == [0])
	}
#endif
