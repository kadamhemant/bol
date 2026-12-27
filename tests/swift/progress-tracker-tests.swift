import Foundation
import Testing

@testable import Bol

@Suite struct ProgressTrackerTests {
	private let start = Date(timeIntervalSince1970: 1_000_000)
	private func at(_ seconds: TimeInterval) -> Date { start.addingTimeInterval(seconds) }

	@Test func checksInOnlyAfterTheInterval() {
		var tracker = ProgressTracker()
		tracker.begin(id: "t1", name: "Trip plan", now: start)
		tracker.note(tool: "WebSearch", id: "t1")
		#expect(tracker.next(now: at(59), checkInSeconds: 60) == nil)
		#expect(
			tracker.next(now: at(60), checkInSeconds: 60)?.text
				== "Still working on Trip plan, searching the web now.")
		#expect(tracker.next(now: at(119), checkInSeconds: 60) == nil)
		#expect(tracker.next(now: at(120), checkInSeconds: 60) != nil)
	}

	@Test func checksInWithTheStepItIsOn() {
		var tracker = ProgressTracker()
		tracker.begin(id: "t1", name: "Trip plan", now: start)
		tracker.note(tool: "WebSearch", id: "t1")
		tracker.note(tool: "mcp__bol__update_steps", id: "t1")
		tracker.note(steps: TaskSteps(titles: ["Find flights", "Compare prices"], done: 1), id: "t1")
		#expect(
			tracker.next(now: at(60), checkInSeconds: 60)?.text
				== "Still working on Trip plan, on step 2 of 2, Compare prices.")
		tracker.note(steps: TaskSteps(titles: ["Find flights", "Compare prices"], done: 2), id: "t1")
		#expect(
			tracker.next(now: at(120), checkInSeconds: 60)?.text == "Still working on Trip plan, finishing up.")
	}

	@Test func saysMilestonesSoonAndOnce() {
		var tracker = ProgressTracker()
		tracker.begin(id: "t1", name: "Trip plan", now: start)
		tracker.note(milestone: "Found three flights.", id: "t1")
		#expect(tracker.next(now: at(1), checkInSeconds: 60)?.text == "Found three flights.")
		#expect(tracker.next(now: at(30), checkInSeconds: 60) == nil)
		#expect(tracker.next(now: at(61), checkInSeconds: 60)?.text == "Still working on Trip plan.")
	}

	@Test func spacesOutTasksAndNamesThem() {
		var tracker = ProgressTracker()
		tracker.begin(id: "t1", name: "Trip plan", now: start)
		tracker.begin(id: "t2", name: "Icon", now: start)
		tracker.note(milestone: "Found flights.", id: "t1")
		tracker.note(milestone: "Drew a draft.", id: "t2")
		#expect(tracker.next(now: at(1), checkInSeconds: 60)?.text == "Trip plan: Found flights.")
		#expect(tracker.next(now: at(10), checkInSeconds: 60) == nil)
		#expect(tracker.next(now: at(21), checkInSeconds: 60)?.text == "Icon: Drew a draft.")
	}

	@Test func staysQuietOnceWorkEnds() {
		var tracker = ProgressTracker()
		tracker.begin(id: ProgressTracker.conversationId, name: nil, now: start)
		#expect(tracker.next(now: at(60), checkInSeconds: 60)?.text == "Still working on your request.")
		tracker.note(milestone: "Late news.", id: ProgressTracker.conversationId)
		tracker.end(id: ProgressTracker.conversationId)
		#expect(tracker.isEmpty)
		#expect(tracker.next(now: at(300), checkInSeconds: 60) == nil)
	}

	@Test func beginningAgainKeepsTheClock() {
		var tracker = ProgressTracker()
		tracker.begin(id: "t1", name: "Trip plan", now: start)
		tracker.begin(id: "t1", name: "Trip plan", now: at(50))
		#expect(tracker.next(now: at(60), checkInSeconds: 60) != nil)
	}
}
