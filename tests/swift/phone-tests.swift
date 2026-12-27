import CoreImage
import Foundation
import Testing

@testable import Bol

private func json(_ command: BrainBridge.Command) throws -> [String: Any] {
	try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(command)) as? [String: Any])
}

private func events(_ lines: [String]) -> [BrainBridge.Event] {
	let brain = BrainBridge(config: Config())
	var events: [BrainBridge.Event] = []
	brain.onEvent = { events.append($0) }
	brain.consume(data: Data((lines.joined(separator: "\n") + "\n").utf8))
	return events
}

@Suite struct PhoneTests {
	@Test func isOffWithNoAddressUntilYouSetIt() throws {
		#expect(Config().phone == PhoneSettings(isEnabled: false, relayAddress: "", pageAddress: ""))
		let older = try Config.decoded(data: Data(#"{"isSilentMode":true}"#.utf8))
		#expect(older.phone == PhoneSettings())
		let asked = try json(.phoneAccess(PhoneSettings()))
		#expect(asked["type"] as? String == "phoneAccess" && asked["isEnabled"] as? Bool == false)
		#expect(asked["relay"] as? String == "" && asked["page"] as? String == "")
	}

	/// The names the brain checks for (protocol.ts).
	@Test func asksTheBrain() throws {
		#expect(try json(.pairPhone)["type"] as? String == "pairPhone")
		#expect(try json(.cancelPairing)["type"] as? String == "cancelPairing")
		let allow = try json(.allowPhone(isAllowed: true))
		#expect(allow["type"] as? String == "allowPhone" && allow["isAllowed"] as? Bool == true)
		let remove = try json(.removePhone(id: "p1"))
		#expect(remove["type"] as? String == "removePhone" && remove["id"] as? String == "p1")
	}

	@Test func readsPhonesAndPairingFromTheBrain() {
		let all = events([
			#"{"type":"phones","line":"connected","phones":[{"id":"p1","name":"iPhone","pairedAt":1798704000000,"usedAt":1798704000000,"isOnline":true}]}"#,
			#"{"type":"phonePairing","step":"scan","link":"https://x/#a","until":1798704000000}"#,
			#"{"type":"phonePairing","step":"compare","name":"iPhone","code":"012345"}"#,
			#"{"type":"phonePairing","step":"done"}"#,
			#"{"type":"phoneAnswered","id":"c1","isApproved":true}"#,
			#"{"type":"task","job":"t1","name":"Trip","status":"running","sessionId":null,"isFromPhone":true}"#,
		])
		#expect(all.count == 7)
		guard case .phones(let status) = all[0], case .phonePairing(.scan(link: "https://x/#a", _)) = all[1],
			case .phonePairing(.compare(name: "iPhone", code: "012345")) = all[2], case .phonePairing(.done) = all[3],
			case .phoneAnswered("c1", isApproved: true) = all[4], case .phoneTask("t1") = all[5],
			case .task("t1", _, .running, _, isRoutine: false) = all[6]
		else {
			Issue.record("each event is read, and a phone's task is marked before it's listed")
			return
		}
		#expect(status.line == .connected && status.phones.map(\.name) == ["iPhone"])
	}

	@Test func letsAPhoneInOnlyByHandAndOnlyWhileComparing() {
		let model = PhonesModel()
		var answers: [Bool] = []
		var isByHand = false
		model.onAllow = { answers.append($0) }
		model.isByHand = { isByHand }
		model.update(pairing: .compare(name: "iPhone", code: "012345"))
		model.allow()
		#expect(answers.isEmpty && model.hint != nil)
		isByHand = true
		model.allow()
		#expect(answers == [true])
		model.update(pairing: .passkey(name: "iPhone"))
		model.allow()
		#expect(answers == [true])
		model.refuse()
		#expect(answers == [true, false])
	}

	@Test func stopsPairingWhenYouLeave() {
		let model = PhonesModel()
		var cancels = 0
		model.onCancel = { cancels += 1 }
		model.cancel()
		#expect(cancels == 0)
		model.update(pairing: .scan(link: "x", until: Date()))
		model.cancel()
		#expect(cancels == 1 && model.pairing == nil)
		model.update(pairing: .scan(link: "x", until: Date()))
		model.brainStopped()
		#expect(model.pairing == .failed)
	}

	@Test func theCodeReadsBackAsTheLink() throws {
		let link = "https://phone.example.com/#relay=wss%3A%2F%2Frelay.example.com&room=abc&secret=0123456789"
		let small = CIImage(cgImage: try #require(QRCode.image(text: link)))
		let image = small.samplingNearest().transformed(by: CGAffineTransform(scaleX: 8, y: 8))
		let detector = try #require(CIDetector(ofType: CIDetectorTypeQRCode, context: nil))
		let read = detector.features(in: image).compactMap { ($0 as? CIQRCodeFeature)?.messageString }
		#expect(read == [link])
	}

	@Test func saysWhenAPairingEnds() {
		let now = Date()
		let phone = PairedPhone(
			id: "p", name: "iPhone", pairedAt: now, usedAt: now.addingTimeInterval(-10 * 86_400 - 60), isOnline: false)
		#expect(phone.detail(now: now).hasSuffix("ends in 20 days if it isn't used"))
	}
}
