import Foundation

/// The Codex CLI installed on this Mac, which tasks ask when you want ChatGPT (see codex.ts). Optional.
enum Codex {
	enum Status: Equatable {
		case notInstalled, signedOut, ready
		/// Signed in some other way than a ChatGPT plan (an API key is billed separately), so Bol won't use it.
		case otherLogin
	}

	/// OpenAI's installer, shown to the user before it runs.
	static let installCommand = "curl -fsSL https://chatgpt.com/codex/install.sh | sh"

	static var executable: URL? { Shell.which(name: "codex") }

	/// Signs in with ChatGPT in the browser.
	static var loginCommand: String {
		guard let path = executable?.path else { return "codex login" }
		return "'\(path.replacingOccurrences(of: "'", with: "'\\''"))' login"
	}

	static func status() async -> Status {
		guard let executable else { return .notInstalled }
		// Codex prints its status to stderr, which `Shell.run` drops.
		let result = await Shell.run(
			executable: URL(fileURLWithPath: "/bin/sh"),
			arguments: ["-c", "unset OPENAI_API_KEY CODEX_API_KEY; exec \"$0\" login status 2>&1", executable.path],
			timeoutSeconds: 15)
		return status(output: result.output, isSuccess: result.isSuccess)
	}

	static func status(output: String, isSuccess: Bool) -> Status {
		guard isSuccess else { return .signedOut }
		return output.localizedCaseInsensitiveContains("logged in using chatgpt") ? .ready : .otherLogin
	}
}
