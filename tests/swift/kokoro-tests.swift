import AVFoundation
import Foundation
import Testing

@testable import Bol

@Suite struct KokoroTests {
	@Test func anOlderConfigKeepsItsVoiceAndGainsKokoroDefaults() throws {
		let config = try Config.decoded(data: Data(#"{"textToSpeech": {"provider": "system"}}"#.utf8))
		#expect(config.textToSpeech.provider == .system)
		#expect(config.textToSpeech.kokoro == KokoroTextToSpeech.Settings())
	}

	@Test func theChosenVoiceSurvivesARoundTrip() throws {
		var original = Config()
		original.textToSpeech.provider = .kokoro
		original.textToSpeech.kokoro.voice = "bf_emma"
		original.textToSpeech.kokoro.speed = 1.2
		#expect(try Config.decoded(data: JSONEncoder().encode(original)) == original)
	}

	@Test func wrapsSamplesForTheSpeaker() {
		#expect(KokoroTextToSpeech.buffer(samples: []) == nil)
		let buffer = KokoroTextToSpeech.buffer(samples: [0, 0.5, -0.5])
		#expect(buffer?.frameLength == 3)
		#expect(buffer?.format.sampleRate == 24000)
		#expect(buffer?.floatChannelData?[0][1] == 0.5)
	}

	@Test func saysWhyTheMacVoiceIsUsedBeforeTheDownload() {
		let reason = SpeechText.friendlyFailure(reason: KokoroEngine.notInstalledReason)
		#expect(reason == KokoroEngine.notInstalledReason)
	}

	/// Speaks for real where the model is installed: two parts in, two buffers out, and the stream ends.
	@Test(.timeLimit(.minutes(2))) func speaksWithTheInstalledModel() async throws {
		guard KokoroEngine.isInstalled else { return }
		let text =
			"Your email is on its way to the whole team, and everyone has been copied in as you asked. "
			+ "The next meeting on your calendar starts at half past three."
		var buffers = 0
		for try await buffer in KokoroTextToSpeech().synthesize(text: text, config: Config()) {
			#expect(buffer.frameLength > 24000)
			buffers += 1
		}
		#expect(buffers == SpeechText.split(text: text).count)
	}
}
