import Carbon.HIToolbox
import CoreGraphics
import Foundation
import Testing

@testable import Bol

@Suite struct KeyComboTests {
	@Test func parsesPlainKeys() {
		#expect(KeyCombo.parse(text: "return") == KeyCombo(keyCode: CGKeyCode(kVK_Return), modifiers: []))
		#expect(KeyCombo.parse(text: "Escape")?.keyCode == CGKeyCode(kVK_Escape))
		#expect(KeyCombo.parse(text: "f5")?.keyCode == CGKeyCode(kVK_F5))
		#expect(KeyCombo.parse(text: "a")?.keyCode == CGKeyCode(kVK_ANSI_A))
	}

	@Test func parsesCombinations() {
		#expect(
			KeyCombo.parse(text: "cmd+shift+a")
				== KeyCombo(keyCode: CGKeyCode(kVK_ANSI_A), modifiers: [.command, .shift]))
		#expect(
			KeyCombo.parse(text: "ctrl + alt + delete")
				== KeyCombo(keyCode: CGKeyCode(kVK_Delete), modifiers: [.control, .option]))
		#expect(KeyCombo.parse(text: "command+tab")?.flags == .maskCommand)
		#expect(
			KeyCombo.parse(text: "cmd++")
				== KeyCombo(keyCode: CGKeyCode(kVK_ANSI_Equal), modifiers: [.command, .shift])
		)
	}

	@Test func parsesModifiersAloneForClicks() {
		#expect(KeyCombo.parse(text: "shift") == KeyCombo(keyCode: nil, modifiers: [.shift]))
		#expect(KeyCombo.parse(text: "cmd+shift")?.flags == [.maskCommand, .maskShift])
	}

	@Test(arguments: ["", "cmd+", "banana", "a+b", "cmd+notakey"])
	func rejectsUnknownKeys(text: String) {
		#expect(KeyCombo.parse(text: text) == nil)
	}
}

@Suite struct ScreenMappingTests {
	@Test func keepsSmallDisplaysAtOnePixelPerPoint() {
		let mapping = ScreenMapping(frame: CGRect(x: 0, y: 0, width: 1512, height: 982), displayName: "Built-in")
		#expect(mapping.scale == 1)
		#expect(mapping.imageSize == CGSize(width: 1512, height: 982))
		#expect(mapping.screenPoint(imageX: 100, imageY: 50) == CGPoint(x: 100, y: 50))
	}

	@Test func downsamplesLargeDisplaysAndMapsBack() {
		let mapping = ScreenMapping(frame: CGRect(x: 0, y: 0, width: 3136, height: 1764), displayName: "Big")
		#expect(mapping.scale == 0.5)
		#expect(mapping.imageSize == CGSize(width: 1568, height: 882))
		#expect(mapping.screenPoint(imageX: 784, imageY: 441) == CGPoint(x: 1568, y: 882))
		#expect(mapping.imagePoint(screen: CGPoint(x: 1568, y: 882)) == CGPoint(x: 784, y: 441))
	}

	@Test func offsetsSecondaryDisplaysAndClampsToTheirBounds() {
		let mapping = ScreenMapping(frame: CGRect(x: 1512, y: -200, width: 1000, height: 800), displayName: "Side")
		#expect(mapping.screenPoint(imageX: 10, imageY: 20) == CGPoint(x: 1522, y: -180))
		#expect(mapping.screenPoint(imageX: 5000, imageY: -40) == CGPoint(x: 2511, y: -200))
	}
}

@Suite struct ControlActionTests {
	private func decode(json: String) throws -> ControlAction {
		try JSONDecoder().decode(ControlAction.self, from: Data(json.utf8))
	}

	@Test func decodesAClick() throws {
		let action = try decode(json: #"{"name":"left_click","coordinate":[640,400],"text":"shift"}"#)
		#expect(action.name == .leftClick)
		#expect(action.coordinate == [640, 400])
		#expect(action.text == "shift")
	}

	@Test func decodesABatch() throws {
		let action = try decode(
			json:
				#"{"name":"computer_batch","actions":[{"name":"scroll","coordinate":[1,2],"scrollDirection":"down","scrollAmount":5},{"name":"key","text":"cmd+a","repeat":2}]}"#
		)
		#expect(action.name == .batch)
		#expect(action.actions?.count == 2)
		#expect(action.actions?[0].scrollDirection == "down")
		#expect(action.actions?[0].scrollAmount == 5)
		#expect(action.actions?[1].repeat == 2)
	}

	@Test func rejectsUnknownActions() {
		#expect(throws: (any Error).self) { try decode(json: #"{"name":"format_disk"}"#) }
	}
}

@MainActor
@Suite struct ControlCancellationTests {
	private let task = ControlOwner(job: "one", threadId: "a", seq: 0)
	private let other = ControlOwner(job: "two", threadId: "b", seq: 0)
	private let foreground = ControlOwner(job: nil, threadId: "a", seq: 1)

	/// Enqueue immediately, then inspect completions in order. No event ever goes to the Mac.
	private func enqueue(_ action: ControlAction, on computer: ComputerControl, owner: ControlOwner) async
		-> ControlResult
	{
		await withCheckedContinuation { reply in
			computer.perform(action: action, owner: owner) { reply.resume(returning: $0) }
		}
	}

	@Test func stopsRunningBatchAndQueuedActionsForOneOwner() async {
		let computer = ComputerControl(sendEvent: { _ in Issue.record("Unexpected input") }, isTrusted: { true })
		let wait = ControlAction(name: .wait, duration: 0)
		let batch = ControlAction(
			name: .batch,
			actions: [
				ControlAction(name: .wait, duration: 10), ControlAction(name: .type, text: "never"),
				ControlAction(name: .key, text: "return"),
			])
		let results = AsyncStream<ControlResult> { stream in
			for (action, owner) in [(batch, task), (wait, other), (wait, task), (wait, foreground)] {
				computer.perform(action: action, owner: owner) { stream.yield($0) }
			}
		}
		try? await Task.sleep(for: .milliseconds(40))
		computer.cancel(job: task.job)
		var errors: [Bool] = []
		for await result in results.prefix(4) { errors.append(result.isError) }
		#expect(errors == [true, false, true, false])
		let reopened = await enqueue(wait, on: computer, owner: task)
		#expect(!reopened.isError)
	}

	@Test func releasesOnlyTheOwnersHeldMouseButton() async {
		var events: [CGEventType] = []
		let computer = ComputerControl(sendEvent: { events.append($0.type) }, isTrusted: { true })
		let down = await enqueue(ControlAction(name: .leftMouseDown), on: computer, owner: task)
		#expect(!down.isError)
		computer.cancel(job: other.job)
		computer.cancel(job: nil)
		#expect(events == [.leftMouseDown])
		computer.cancel(threadId: "a")
		computer.cancel()
		#expect(events == [.leftMouseDown, .leftMouseUp])
	}

	@Test func stopsBetweenTextChunksBeforeReturn() async {
		let (events, stream) = AsyncStream<CGEventType>.makeStream()
		let computer = ComputerControl(sendEvent: { stream.yield($0.type) }, isTrusted: { true })
		let text = String(repeating: "x", count: 1600) + "\n"
		let result = Task {
			await enqueue(ControlAction(name: .type, text: text), on: computer, owner: foreground)
		}
		var iterator = events.makeAsyncIterator()
		#expect(await iterator.next() == .keyDown)
		computer.cancel()
		#expect(await result.value.isError)
		stream.finish()
		var remaining: [CGEventType] = []
		while let event = await iterator.next() { remaining.append(event) }
		#expect(remaining.last == .keyUp)
		#expect(remaining.count < 200)
	}

	@Test func interruptsHeldKeyAndReleasesModifiers() async {
		let (events, stream) = AsyncStream<CGEventType>.makeStream()
		let computer = ComputerControl(sendEvent: { stream.yield($0.type) }, isTrusted: { true })
		let result = Task {
			await enqueue(ControlAction(name: .holdKey, text: "shift+a", duration: 10), on: computer, owner: task)
		}
		var iterator = events.makeAsyncIterator()
		#expect(await iterator.next() == .flagsChanged)
		#expect(await iterator.next() == .keyDown)
		computer.cancelTasks()
		#expect(await result.value.isError)
		stream.finish()
		#expect(await iterator.next() == .keyUp)
		#expect(await iterator.next() == .flagsChanged)
		#expect(await iterator.next() == nil)
	}
}

@Suite struct ControlStopTests {
	@Test func rejectsLateControlsWithoutCancellingOtherOwners() throws {
		let owner = try JSONDecoder().decode(
			ControlOwner.self, from: Data(#"{"job":"one","threadId":"A","seq":0}"#.utf8))
		let other = ControlOwner(job: "two", threadId: "B", seq: 0)
		let foreground = ControlOwner(job: nil, threadId: "B", seq: 2)
		var stops = ControlStops()
		stops.stop(jobs: ["one"])
		#expect(stops.contains(owner: owner))
		#expect(!stops.contains(owner: other))
		#expect(!stops.contains(owner: foreground))
		stops.throughSeq = 2
		#expect(stops.contains(owner: foreground))
		#expect(!stops.contains(owner: ControlOwner(job: nil, threadId: "B", seq: 3)))
		stops.stop(jobs: nil)
		stops.acknowledge()
		#expect(stops.contains(owner: other))
		stops.acknowledge()
		#expect(!stops.contains(owner: owner))
		stops.forgottenThreads.insert("A")
		#expect(stops.contains(owner: owner))
		#expect(!stops.contains(owner: other))
	}
}
