import SwiftUI

/// Settings → Phone: following tasks and answering cards from a phone. Off by default.
struct PhonePane: View {
	@ObservedObject var model: SettingsModel
	@ObservedObject var phones: PhonesModel
	/// Only saved with the button: half an address must not be connected to.
	@State private var relay = ""
	@State private var page = ""

	private var settings: PhoneSettings { model.config.phone }
	private var isChanged: Bool { relay != settings.relayAddress || page != settings.pageAddress }

	var body: some View {
		VStack(alignment: .leading, spacing: 22) {
			SettingsGroup(
				footer:
					"See tasks, start new ones and answer cards from your phone. Messages are encrypted between the phone and this Mac, so the relay can't read them. Every Yes needs Face ID or your fingerprint. The Mac has to be awake with Bol open."
			) {
				SettingsRow("Phone access", icon: "iphone") {
					HStack(spacing: 12) {
						if settings.isEnabled { StatusDot(text: lineText, color: lineColor) }
						Toggle("Phone access", isOn: $model.config.phone.isEnabled).toggleStyle(.switch)
							.controlSize(.small).labelsHidden()
					}
				}
			}
			if settings.isEnabled {
				addresses
				if let pairing = phones.pairing, pairing != .cancelled { pairingGroup(pairing) }
				paired
			}
		}
		.onAppear {
			relay = settings.relayAddress
			page = settings.pageAddress
		}
		.onDisappear { phones.cancel() }
		.onChange(of: settings.isEnabled) { _, isEnabled in if !isEnabled { phones.cancel() } }
	}

	private var lineText: String {
		switch phones.status.line {
		case .off: return "Needs both addresses"
		case .connecting: return "Connecting"
		case .connected: return "Connected"
		case .refused: return "The relay refused this Mac"
		case .badAddress: return "Check the addresses"
		}
	}
	private var lineColor: Color {
		switch phones.status.line {
		case .connected: return .green
		case .off, .connecting: return .secondary
		case .refused, .badAddress: return .orange
		}
	}

	private var addresses: some View {
		SettingsGroup(
			title: "Your own servers",
			footer:
				"Bol has none built in. Put the relay and the page up yourself (relay/README.md in Bol's source says how). Whoever runs the page could change what it does, so use one you control. Paired phones have to be paired again when these change."
		) {
			SettingsRow("Relay", icon: "arrow.left.arrow.right") { field("wss://relay.example.com", text: $relay) }
			SettingsRow("Phone page", icon: "safari") { field("https://phone.example.com", text: $page) }
			if isChanged {
				HStack {
					Spacer()
					Button("Save Addresses") {
						model.config.phone.relayAddress = relay.trimmingCharacters(in: .whitespacesAndNewlines)
						model.config.phone.pageAddress = page.trimmingCharacters(in: .whitespacesAndNewlines)
						relay = settings.relayAddress
						page = settings.pageAddress
					}
					.buttonStyle(SubtleButtonStyle(isProminent: true))
				}
				.padding(.horizontal, 14).padding(.vertical, 10)
			}
		}
	}

	private func field(_ placeholder: String, text: Binding<String>) -> some View {
		TextField(placeholder, text: text).textFieldStyle(.roundedBorder).font(UI.body).frame(width: UI.controlWidth)
			.autocorrectionDisabled()
	}

	private var paired: some View {
		SettingsGroup(
			title: "Paired phones",
			footer:
				"A phone you remove is shut out at once. A lost phone can't say Yes without your face, fingerprint or passcode, but remove it anyway."
		) {
			ForEach(phones.status.phones) { phone in
				HStack(spacing: 10) {
					Image(systemName: "iphone").foregroundStyle(.secondary)
					VStack(alignment: .leading, spacing: 2) {
						Text(phone.name).font(UI.bodyMedium)
						Text(phone.detail()).font(UI.caption).foregroundStyle(.secondary)
					}
					Spacer()
					Button("Remove") { phones.remove(id: phone.id) }.buttonStyle(SubtleButtonStyle())
				}
				.padding(.horizontal, 14).padding(.vertical, 10)
			}
			HStack {
				if phones.status.phones.isEmpty { Text("None yet").font(UI.body).foregroundStyle(.secondary) }
				Spacer()
				Button("Pair a Phone…") { phones.pair() }.buttonStyle(SubtleButtonStyle())
					.disabled(phones.status.line != .connected || phones.pairing?.isUnderWay == true)
			}
			.padding(.horizontal, 14).padding(.vertical, 10)
		}
	}

	private func pairingGroup(_ pairing: PhonePairing) -> some View {
		SettingsGroup(title: "Pair a phone") {
			VStack(spacing: 12) {
				switch pairing {
				case .scan(let link, _):
					if let image = QRCode.image(text: link) {
						Image(decorative: image, scale: 1).interpolation(.none).resizable()
							.frame(width: 220, height: 220).padding(12).background(.white, in: .rect(cornerRadius: 8))
							.accessibilityLabel("Pairing code")
					}
					Text(
						"Scan this with your phone's camera. It works once, for five minutes. Don't show it to anyone.")
					Button("Cancel") { phones.cancel() }.buttonStyle(SubtleButtonStyle())
				case .compare(let name, let code):
					Text("“\(name)” wants to pair. Does your phone show this number?")
					Text("\(code.prefix(3)) \(code.suffix(3))").font(
						.system(size: 34, weight: .semibold, design: .monospaced))
					HStack {
						Button("Don't Allow") { phones.refuse() }.buttonStyle(SubtleButtonStyle())
						Button("Allow") { phones.allow() }.buttonStyle(SubtleButtonStyle(isProminent: true))
					}
					if let hint = phones.hint { Text(hint).font(UI.caption).foregroundStyle(.orange) }
				case .passkey(let name):
					Text("Finish on “\(name)”: set up Face ID or your fingerprint there.")
					Button("Cancel") { phones.cancel() }.buttonStyle(SubtleButtonStyle())
				case .done: Label("Paired", systemImage: "checkmark")
				case .cancelled: EmptyView()
				case .expired: Text("The code ran out. Press Pair a Phone for a new one.")
				case .failed: Text("That didn't work. Press Pair a Phone to try again.")
				}
			}
			.font(UI.body).multilineTextAlignment(.center).padding(16).frame(maxWidth: .infinity)
		}
	}
}
