import AVFoundation
import AppKit
import ApplicationServices
import ServiceManagement
import SwiftUI

// MARK: - Listening

struct ListeningPane: View {
	@ObservedObject var model: SettingsModel

	private static let providers = SpeechToTextProviders.all.map {
		SelectOption(id: $0.id.rawValue, title: $0.title, subtitle: $0.subtitle, icon: $0.icon)
	}

	var body: some View {
		VStack(alignment: .leading, spacing: 22) {
			SettingsGroup(title: "Speech to text") {
				SettingsRow("Provider", icon: "text.bubble") {
					Select(
						options: Self.providers,
						selection: $model.config.speechToText.provider.rawValue,
						isSearchable: true, prompt: "Search providers")
				}
				SpeechToTextProviders.provider(id: model.config.speechToText.provider).settingsSection(model: model)
			}
			#if BOL_HANDS_FREE
				HandsFreeSection(model: model)
			#endif
		}
	}
}

#if BOL_HANDS_FREE
	/// The trial of interrupting Bol by talking.
	private struct HandsFreeSection: View {
		@ObservedObject var model: SettingsModel
		@ObservedObject private var handsFree = HandsFree.shared

		var body: some View {
			SettingsGroup(
				title: "Hands-free (trial)",
				footer:
					"The microphone is open while Bol speaks, and macOS shows its orange dot. Bol's voice is taken out on "
					+ "this Mac, and nothing is kept. When it hears you, Bol goes quiet and listens; press Return to send. "
					+ "Bluetooth headphones may sound worse while the microphone is open."
			) {
				SettingsRow("Interrupt by talking", icon: "waveform.badge.mic", help: status) {
					toggle($model.config.handsFree.isInterruptEnabled)
				}
				if model.config.handsFree.isInterruptEnabled {
					SettingsRow("Pause on battery", icon: "battery.50") {
						toggle($model.config.handsFree.isPausedOnBattery)
					}
					SettingsRow(
						"Only count", icon: "number", help: "Bol speaks on, and counts what would have stopped it"
					) {
						toggle($model.config.handsFree.isOnlyMeasuring)
					}
					SettingsRow("Since Bol opened", icon: "chart.bar", help: counts) {
						Button("Reset") { handsFree.resetCounts() }.buttonStyle(SubtleButtonStyle())
					}
				}
			}
		}

		private var status: String {
			switch handsFree.model {
			case .missing: return "Downloads an echo remover once (19 MB)"
			case .loading: return "Getting the echo remover…"
			case .ready: return "Ready"
			case .failed(let reason): return reason
			}
		}

		private var counts: String {
			let counts = handsFree.counts
			return "\(counts.interruptions) in \(Int(counts.seconds)) s of speaking, \(counts.replies) replies, "
				+ "\(counts.cpuPercent)% CPU"
		}

		private func toggle(_ value: Binding<Bool>) -> some View {
			Toggle("", isOn: value).labelsHidden().toggleStyle(.switch).controlSize(.small)
		}
	}
#endif
