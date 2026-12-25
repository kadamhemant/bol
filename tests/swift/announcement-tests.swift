import Foundation
import Testing

@testable import Bol

@Suite struct AnnouncementTests {
	@Test func aReplyThatRepeatsTheAnnouncementIsNotSaidAgain() {
		var announcements = SpokenAnnouncements()
		#expect(!announcements.cover(reply: "I'm comparing flights."))
		announcements.add(text: "I'm comparing flights to Goa.")
		#expect(announcements.cover(reply: "I\u{2019}m comparing flights to Goa"))
		#expect(!announcements.cover(reply: "I'm comparing flights to Goa. It's four o'clock."))
		#expect(!announcements.cover(reply: "Which dates suit you?"))
	}

	@Test func aReplyCoveringSeveralAnnouncementsIsNotSaidAgain() {
		var announcements = SpokenAnnouncements()
		announcements.add(text: "I'm comparing flights.")
		announcements.add(text: "I'm making the icon blue.")
		#expect(announcements.cover(reply: "I'm comparing flights. I'm making the icon blue."))
	}

	@Test func theBrainsAnnouncementIsDecoded() {
		let bridge = BrainBridge(config: Config())
		var received: [String] = []
		bridge.onEvent = { event in
			if case .announcement(let text, let seq) = event { received.append("\(seq) \(text)") }
		}
		bridge.consume(data: Data(#"{"type":"announcement","text":"On it.","seq":3}"#.utf8 + [0x0A]))
		#expect(received == ["3 On it."])
	}
}
