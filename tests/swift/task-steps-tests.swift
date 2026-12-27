import Foundation
import Testing

@testable import Bol

@Suite struct TaskStepsTests {
	private let titles = ["Find flights", "Compare prices", "Pick two"]

	@Test func countsFinishedSteps() throws {
		#expect(TaskSteps(titles: [], done: 1) == nil)
		let steps = try #require(TaskSteps(titles: titles, done: 1))
		#expect(steps.label == "1 of 3")
		#expect(steps.current == "Compare prices")
		#expect(abs(steps.fraction - 1.0 / 3) < 0.001)
		let past = try #require(TaskSteps(titles: titles, done: 9))
		#expect(past.done == 3)
		#expect(past.current == nil)
		#expect(TaskSteps(titles: titles, done: -1)?.done == 0)
	}

	@Test func answeringFinishesTheLastStepButAskingDoesNot() {
		let steps = TaskSteps(titles: titles, done: 2)
		#expect(steps?.ended(reply: "Two flights fit.").done == 3)
		#expect(steps?.ended(reply: "Should I book the first one?").done == 2)
		#expect(steps?.ended(reply: nil).done == 2)
		#expect(TaskSteps(titles: titles, done: 1)?.ended(reply: "I couldn't compare them.").done == 1)
	}

	@Test func decodesStepsFromTheBrain() {
		let bridge = BrainBridge(config: Config())
		var steps: [TaskSteps?] = []
		bridge.onEvent = { event in
			if case .task(_, _, _, let plan, _) = event { steps.append(plan) }
		}
		let lines = [
			#"{"type":"task","job":"t1","name":"Goa","status":"running","sessionId":null}"#,
			#"{"type":"task","job":"t1","name":"Goa","status":"running","sessionId":null,"steps":["A","B"],"stepsDone":1}"#,
		]
		bridge.consume(data: Data((lines.joined(separator: "\n") + "\n").utf8))
		#expect(steps == [nil, TaskSteps(titles: ["A", "B"], done: 1)])
	}

	@Test func aRunningTaskShowsWhatTheBrainSays() {
		var task = TaskSummary(id: "t1", name: "Goa", threadId: nil, sessionId: "s", startedAt: Date())
		task.steps = TaskSteps(titles: titles, done: 2)
		task.result = "Two fit."
		let live = RunningTask(job: "t1", name: "Goa", steps: TaskSteps(titles: titles, done: 1))
		// Quiet for longer than a transcript would be trusted: it still counts as working.
		#expect(task.updated(running: [live]).isLive(now: Date().addingTimeInterval(600)))
		#expect(task.updated(running: [live]).steps?.done == 1)
		// Stopped before its last step, then finished with it.
		#expect(!task.updated(running: []).isLive(now: Date()))
		#expect(task.updated(running: []).steps?.done == 2)
		task.isAnswered = true
		#expect(task.updated(running: []).steps?.done == 3)
	}
}

@Suite struct TranscriptStepsTests {
	private func user(_ text: String) -> [String: Any] { ["type": "user", "message": ["content": text]] }
	private func says(_ text: String) -> [String: Any] {
		["type": "assistant", "message": ["content": [["type": "text", "text": text]]]]
	}
	private func updates(_ input: [String: Any]) -> [String: Any] {
		[
			"type": "assistant",
			"message": [
				"content": [["type": "tool_use", "id": "\(input)", "name": "mcp__bol__update_steps", "input": input]]
			],
		]
	}
	private func parse(_ entries: [[String: Any]]) -> ThreadTranscript {
		TranscriptParser.parse(
			data: Data(
				entries.map { String(data: try! JSONSerialization.data(withJSONObject: $0), encoding: .utf8)! }
					.joined(separator: "\n").utf8))
	}

	@Test func keepsThePlanWhileItIsTickedOff() {
		let start = [user("Compare flights"), updates(["steps": ["A", "B", "C"], "done": 0])]
		#expect(parse(start).steps == TaskSteps(titles: ["A", "B", "C"], done: 0))
		#expect(!parse(start).endsWithReply)
		let working = start + [updates(["done": 2])]
		#expect(parse(working).steps == TaskSteps(titles: ["A", "B", "C"], done: 2))
		// More to do while it works, or a restart: the same plan.
		#expect(parse(working + [user("Direct ones only")]).steps?.done == 2)
		let note = "[Bol restarted while you were working.]\n\nCompare flights"
		#expect(parse(working + [says("Looking."), user(note)]).steps?.done == 2)
		// New work after its answer: a new plan, once it makes one.
		let answered = working + [says("Two fit.")]
		#expect(parse(answered).endsWithReply)
		#expect(parse(answered).steps?.done == 2)
		#expect(parse(answered + [user("And hotels?")]).steps == nil)
	}

	@Test func namesTheStepsItTook() {
		func label(_ input: [String: Any]) -> String {
			TranscriptParser.label(name: "mcp__bol__update_steps", input: input)
		}
		#expect(label(["steps": ["A", "B"], "done": 0]) == "Planned 2 steps")
		#expect(label(["steps": ["A", "B", "C"], "done": 1]) == "Updated the plan")
		#expect(label(["done": 2]) == "Finished step 2")
	}
}
