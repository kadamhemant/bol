import CoreImage.CIFilterBuiltins
import Foundation

/// A phone that may see Bol's tasks and answer its cards, as the brain lists it.
struct PairedPhone: Decodable, Equatable, Identifiable {
	let id: String
	let name: String
	let pairedAt: Date
	let usedAt: Date
	let isOnline: Bool

	/// How long a pairing lasts without being used (phones.ts ends it).
	static let unusedDays = 30

	func detail(now: Date = Date()) -> String {
		if isOnline { return "Connected now" }
		let days = Self.unusedDays - Int(now.timeIntervalSince(usedAt) / 86_400)
		return "Last used \(Format.dateTime(date: usedAt)) · ends in \(max(1, days)) days if it isn't used"
	}
}

/// Every phone, and whether the relay is reached.
struct PhoneStatus: Decodable, Equatable {
	enum Line: String, Decodable {
		case off, connecting, connected, refused, badAddress
	}
	let line: Line
	let phones: [PairedPhone]
}

/// How pairing a phone is going.
enum PhonePairing: Decodable, Equatable {
	/// Show `link` as a QR code.
	case scan(link: String, until: Date)
	/// The phone and this Mac must show the same digits.
	case compare(name: String, code: String)
	/// Allowed; the phone is setting up Face ID or fingerprint.
	case passkey(name: String)
	case done, cancelled, expired, failed

	private enum Key: String, CodingKey { case step, link, until, name, code }
	private enum Step: String, Decodable { case scan, compare, passkey, done, cancelled, expired, failed }

	init(from decoder: Decoder) throws {
		let c = try decoder.container(keyedBy: Key.self)
		switch try c.decode(Step.self, forKey: .step) {
		case .scan:
			self = .scan(link: try c.decode(String.self, forKey: .link), until: try c.decode(Date.self, forKey: .until))
		case .compare:
			self = .compare(
				name: try c.decode(String.self, forKey: .name), code: try c.decode(String.self, forKey: .code))
		case .passkey: self = .passkey(name: try c.decode(String.self, forKey: .name))
		case .done: self = .done
		case .cancelled: self = .cancelled
		case .expired: self = .expired
		case .failed: self = .failed
		}
	}

	/// Still under way, so leaving the pane should stop it.
	var isUnderWay: Bool {
		switch self {
		case .scan, .compare, .passkey: return true
		case .done, .cancelled, .expired, .failed: return false
		}
	}
}

enum QRCode {
	/// Large enough that drawing it smaller keeps its edges sharp.
	static func image(text: String) -> CGImage? {
		let filter = CIFilter.qrCodeGenerator()
		filter.message = Data(text.utf8)
		filter.correctionLevel = "M"
		guard let small = filter.outputImage else { return nil }
		let output = small.samplingNearest().transformed(by: CGAffineTransform(scaleX: 16, y: 16))
		return CIContext().createCGImage(output, from: output.extent)
	}
}

/// The paired phones and a pairing under way, for Settings → Phone. Main thread only.
final class PhonesModel: ObservableObject {
	@Published private(set) var status = PhoneStatus(line: .off, phones: [])
	@Published private(set) var pairing: PhonePairing?
	/// Why a press did nothing.
	@Published private(set) var hint: String?

	var onPair: () -> Void = {}
	var onAllow: (_ isAllowed: Bool) -> Void = { _ in }
	var onCancel: () -> Void = {}
	var onRemove: (_ id: String) -> Void = { _ in }
	/// Bol can click on this Mac too, and must not be able to let a phone of its choosing in.
	var isByHand: () -> Bool = { HandInput.isByHand(.leftMouseUp) }

	func update(status: PhoneStatus) { if self.status != status { self.status = status } }
	func update(pairing: PhonePairing) {
		self.pairing = pairing
		hint = nil
	}
	/// Another brain starts with no pairing under way, and says anew how the line is.
	func brainStopped() {
		if pairing?.isUnderWay == true { pairing = .failed }
		update(status: PhoneStatus(line: .off, phones: status.phones))
	}

	func pair() { onPair() }

	func allow() {
		guard case .compare = pairing else { return }
		guard isByHand() else {
			Log.info(message: "phone: ignored a press on Allow that wasn't made by hand")
			hint = "Click Allow with your own mouse or trackpad."
			return
		}
		onAllow(true)
	}
	func refuse() { onAllow(false) }

	func cancel() {
		if pairing?.isUnderWay == true { onCancel() }
		pairing = nil
		hint = nil
	}
	func remove(id: String) { onRemove(id) }
}
