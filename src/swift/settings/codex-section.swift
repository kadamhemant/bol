import SwiftUI

// MARK: - Codex (Settings → Assistant)

/// Codex on your ChatGPT plan, as a helper: whether tasks may ask it, and getting it installed and signed in.
struct CodexSection: View {
	@ObservedObject var model: SettingsModel
	@State private var status: Codex.Status?

	var body: some View {
		SettingsGroup(
			title: "Codex",
			footer:
				"Say “ask ChatGPT to review this project”. Codex only reads files unless you ask for changes, and uses your ChatGPT plan, never an API key."
		) {
			SettingsRow(
				"Ask Codex", icon: "chevron.left.forwardslash.chevron.right",
				help: "OpenAI's coding agent, only when you ask for it"
			) {
				Toggle("", isOn: $model.config.isCodexEnabled).labelsHidden().toggleStyle(.switch).controlSize(.small)
			}
			if model.config.isCodexEnabled {
				SettingsRow("ChatGPT", icon: "person.crop.circle", help: help) { account }
			}
		}
		// Installing and signing in happen in Terminal, so keep looking while this is on screen.
		.task {
			while !Task.isCancelled {
				status = await Codex.status()
				try? await Task.sleep(nanoseconds: 5_000_000_000)
			}
		}
	}

	private var help: String? {
		switch status {
		case .otherLogin: return "Signed in without a ChatGPT plan, so Bol won't use it"
		case .notInstalled: return "Opens Terminal to run OpenAI's installer"
		case .signedOut: return "Opens Terminal, then your browser"
		case .ready, nil: return nil
		}
	}

	@ViewBuilder private var account: some View {
		HStack(spacing: 10) {
			switch status {
			case nil:
				StatusDot(text: "Checking…", color: .secondary, isSpinning: true)
			case .notInstalled:
				StatusDot(text: "Not installed", color: .secondary)
				Button("Install") { Terminal.run(command: Codex.installCommand) }.buttonStyle(SubtleButtonStyle())
			case .signedOut, .otherLogin:
				StatusDot(text: "Not signed in", color: .orange)
				Button("Sign In") { Terminal.run(command: Codex.loginCommand) }.buttonStyle(SubtleButtonStyle())
			case .ready:
				StatusDot(text: "Signed in", color: .green)
			}
		}
	}
}
