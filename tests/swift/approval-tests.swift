import AppKit
import Foundation
import Testing

@testable import Bol

private func card(_ id: String, job: String? = nil, body: String = "Running late") -> Approval {
	Approval(
		id: id, job: job, name: nil, title: "Gmail: send message", reason: "It sends something", question: "Send it?",
		isDescribed: false,
		fields: [
			Approval.Field(key: "to", label: "To", value: "sam@example.com", isEditable: false),
			Approval.Field(key: "body", label: "Body", value: body, isEditable: true),
		])
}

@Suite struct ApprovalTests {
	@Test func readsCardsFromTheBrain() {
		let brain = BrainBridge(config: Config())
		var events: [BrainBridge.Event] = []
		brain.onEvent = { events.append($0) }
		let lines = [
			#"{"type":"approval","id":"a1","job":"t1","name":"emailing","title":"Gmail: send message","reason":"It sends something","question":"Send it?","isDescribed":false,"always":"Send with Gmail to sam@example.com","fields":[{"key":"to","label":"To","value":"sam@example.com","isEditable":false},{"key":"body","label":"Body","value":"Line 1\nLine 2","isEditable":true}]}"#,
			#"{"type":"approval","id":"a2","title":"Order the lamp","reason":"Bol's description","question":"Order it?","isDescribed":true,"fields":[]}"#,
			#"{"type":"approvalDone","id":"a1"}"#,
		]
		// Pipes hand over whatever has arrived, not whole lines.
		let data = Data((lines.joined(separator: "\n") + "\n").utf8)
		brain.consume(data: data.prefix(150))
		brain.consume(data: data.dropFirst(150))
		#expect(events.count == 3)
		guard case .approval(let first)? = events.first else {
			Issue.record("the first event is a card")
			return
		}
		#expect(first.job == "t1")
		#expect(first.fields.map(\.isEditable) == [false, true])
		#expect(first.fields.last?.value == "Line 1\nLine 2")
		guard case .approval(let second) = events[1], case .approvalDone(let done) = events[2] else {
			Issue.record("then another card, and the first one answered")
			return
		}
		#expect(second.job == nil && second.name == nil && second.isDescribed)
		#expect(first.always == "Send with Gmail to sam@example.com" && second.always == nil)
		#expect(done == "a1")
	}

	@Test func twoCardsAreAnsweredInEitherOrder() {
		for isFirstFirst in [true, false] {
			let model = ApprovalsModel()
			model.add(card: card("a", job: "t1"))
			model.add(card: card("b"))
			#expect(model.current?.id == "a")  // a new card never takes the place of the one you're reading
			model.step(by: 1)
			#expect(model.current?.id == "b")
			#expect(model.remove(id: isFirstFirst ? "a" : "b"))
			#expect(model.current?.id == (isFirstFirst ? "b" : "a"))
			#expect(model.remove(id: isFirstFirst ? "b" : "a"))
			#expect(model.current == nil && model.cards.isEmpty)
			#expect(!model.remove(id: "a"))
		}
	}

	@Test func aCardThatJustCameUpIgnoresAClickMeantForAnother() {
		let model = ApprovalsModel()
		let start = Date()
		model.add(card: card("a"), now: start)
		#expect(!model.isSettled(now: start.addingTimeInterval(0.1)))
		#expect(model.isSettled(now: start.addingTimeInterval(1)))
		model.add(card: card("b"), now: start.addingTimeInterval(1))
		#expect(model.isSettled(now: start.addingTimeInterval(1.1)))
		model.remove(id: "a", now: start.addingTimeInterval(2))
		#expect(!model.isSettled(now: start.addingTimeInterval(2.1)))
	}

	@Test func sendsOnlyTheWordingYouChanged() {
		let model = ApprovalsModel()
		model.add(card: card("a"))
		#expect(model.changes.isEmpty)
		model.startEditing()
		#expect(model.edits?.keys.sorted() == ["body"])  // never who it goes to
		#expect(model.changes.isEmpty)
		model.edits?["body"] = "Running late, sorry"
		#expect(model.changes == ["body": "Running late, sorry"])
		// The brain changed the card: what you typed was about the old one.
		model.add(card: card("a", body: "Something else"))
		#expect(!model.isEditing && model.changes.isEmpty)
	}

	@Test func aRestartedBrainStartsWithNoCards() {
		let model = ApprovalsModel()
		model.add(card: card("a"))
		model.startEditing()
		model.removeAll()
		#expect(model.cards.isEmpty && model.current == nil && !model.isEditing)
	}

	/// Answered on its card first, a question isn't asked out loud any more; another task's still is.
	@Test func anAnsweredQuestionIsNotAskedLater() {
		var deferred = Controller.DeferredSpeech()
		for job in ["t1", "t2"] {
			deferred.results.append(
				.result(prompt: job, text: "Send it?", isError: false, jobs: [job], isTask: true, isQuiet: job == "t2"))
		}
		deferred.discard(question: "Send it?", job: "t1")
		#expect(deferred.results.count == 1)
		// What answers something typed is still only shown when its turn comes.
		guard
			case .result(_, _, _, let jobs, _, let isQuiet)? = deferred.nextResult(state: .idle, isTranscribing: false)
		else {
			Issue.record("the other task's question is still there")
			return
		}
		#expect(jobs == ["t2"] && isQuiet)
	}

	/// Bol clicks and types by posting events like this one, so it can't press Yes.
	@Test func postedClicksAndKeysAreNotByHand() throws {
		let click = try #require(
			CGEvent(
				mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: .zero, mouseButton: .left))
		click.setIntegerValueField(.eventSourceUnixProcessID, value: Int64(getpid()))
		let event = try #require(NSEvent(cgEvent: click))
		#expect(!HandInput.isByHand(.leftMouseUp, event: event, now: event.timestamp))
		#expect(!HandInput.isByHand(.leftMouseUp, event: nil))

		click.setIntegerValueField(.eventSourceUnixProcessID, value: 0)
		let real = try #require(NSEvent(cgEvent: click))
		#expect(HandInput.isByHand(.leftMouseUp, event: real, now: real.timestamp))
		#expect(!HandInput.isByHand(.keyDown, event: real, now: real.timestamp))
		#expect(!HandInput.isByHand(.leftMouseUp, event: real, now: real.timestamp + 5))
	}
}

@Suite struct NotificationTests {
	@Test func notifiesOnlyWhenTheReplyWasMissed() {
		let mode = NotificationMode.whenMissed
		#expect(mode.shouldNotify(isShownOnly: true, isAway: false))
		#expect(mode.shouldNotify(isShownOnly: false, isAway: true))
		#expect(!mode.shouldNotify(isShownOnly: false, isAway: false))
		#expect(NotificationMode.always.shouldNotify(isShownOnly: false, isAway: false))
		#expect(!NotificationMode.never.shouldNotify(isShownOnly: true, isAway: true))
	}

	@Test func aClickFindsItsWayBack() {
		let kinds: [Notifications.Kind] = [
			.update(build: 42), .task(job: "t1"), .approval(id: "a1", job: "t1"), .approval(id: "a2", job: nil),
			.routine(id: "r1"), .routine(id: nil),
		]
		for kind in kinds { #expect(Notifications.Kind(category: kind.category, userInfo: kind.userInfo) == kind) }
		#expect(Set(kinds.map(\.identifier)).count == kinds.count)
		#expect(Notifications.Kind(category: "something else", userInfo: ["id": "x"]) == nil)
	}
}
