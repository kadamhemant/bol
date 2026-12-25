import Testing

@testable import Bol

@Suite struct CodexTests {
	@Test func readsTheLoginStatus() {
		#expect(Codex.status(output: "WARNING: x\nLogged in using ChatGPT\n", isSuccess: true) == .ready)
		#expect(Codex.status(output: "Logged in using an API key - sk-…", isSuccess: true) == .otherLogin)
		#expect(Codex.status(output: "Not logged in\n", isSuccess: false) == .signedOut)
	}
}
