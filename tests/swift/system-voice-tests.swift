import AVFoundation
import Testing

@testable import Bol

@Suite struct SystemVoiceTests {
	/// The stream has to end by itself: Bol only stops "speaking" (and listens again) once it does.
	@Test(.timeLimit(.minutes(1))) func theStreamEndsWhenTheTextIsSpoken() async throws {
		guard SystemTextToSpeech.bestVoice() != nil else { return }
		var frames = 0
		for try await buffer in SystemTextToSpeech().synthesize(text: "All done.", config: Config()) {
			frames += Int(buffer.frameLength)
		}
		#expect(frames > 0)
	}
}
