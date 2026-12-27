import Foundation
import Testing

@testable import Bol

private func routine(
	_ id: String = "r1", isEnabled: Bool = true, isOver: Bool = false, nextAt: Date? = nil,
	pausedBecause: String? = nil, last: Routine.Run? = nil
) -> Routine {
	Routine(
		id: id, name: "Morning brief", instructions: "Look at the calendar", schedule: "Weekdays at 8:00 AM",
		isEnabled: isEnabled, isQuiet: false, isOver: isOver, nextAt: nextAt, pausedBecause: pausedBecause, last: last,
		allowed: [])
}

private func limit(_ title: String, percent: Double) -> PlanLimit {
	PlanLimit(
		id: title, title: title, subtitle: "", percent: percent, severity: .normal, resetsAt: nil, isActive: true)
}

private func json(_ command: BrainBridge.Command) throws -> [String: Any] {
	try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(command)) as? [String: Any])
}

@Suite struct RoutineTests {
	@Test func readsRoutinesFromTheBrain() {
		let brain = BrainBridge(config: Config())
		var events: [BrainBridge.Event] = []
		brain.onEvent = { events.append($0) }
		let lines = [
			#"{"type":"routines","isPlanPaused":true,"routines":[{"id":"r1","name":"Brief","instructions":"Look","schedule":"Every day at 8:00 AM","isEnabled":true,"isQuiet":false,"isOver":false,"nextAt":1798790400000,"pausedBecause":null,"last":{"at":1798704000000,"status":"waiting","text":"Send it?","job":"t1"},"allowed":[{"key":"k","label":"Gmail: create label"}]},{"id":"r2","name":"File PDFs","instructions":"File","schedule":"When a file lands","isEnabled":false,"isQuiet":true,"isOver":false,"nextAt":null,"pausedBecause":"It failed three times in a row","last":null,"allowed":[]}]}"#,
			#"{"type":"routineNotice","id":null,"title":"Routines paused","text":"Your plan"}"#,
			#"{"type":"task","job":"t1","name":"Brief","status":"running","sessionId":null,"routineId":"r1"}"#,
			#"{"type":"task","job":"t2","name":"Goa","status":"running","sessionId":null}"#,
		]
		brain.consume(data: Data((lines.joined(separator: "\n") + "\n").utf8))
		#expect(events.count == 4)
		guard case .routines(let routines, let isPlanPaused)? = events.first else {
			Issue.record("the first event lists the routines")
			return
		}
		#expect(isPlanPaused)
		#expect(routines.map(\.id) == ["r1", "r2"])
		#expect(routines[0].nextAt == Date(timeIntervalSince1970: 1_798_790_400))
		#expect(routines[0].last?.status == .waiting && routines[0].last?.job == "t1")
		#expect(routines[0].allowed.map(\.label) == ["Gmail: create label"])
		#expect(routines[1].state(isPlanPaused: false) == "Paused: It failed three times in a row")
		guard case .routineNotice(nil, "Routines paused", "Your plan") = events[1],
			case .task("t1", _, .running, _, isRoutine: true) = events[2],
			case .task("t2", _, .running, _, isRoutine: false) = events[3]
		else {
			Issue.record("then the notice, a routine's run and another task")
			return
		}
	}

	@Test func saysWhatItIsWaitingFor() {
		let next = Date(timeIntervalSinceNow: 3600)
		#expect(routine(nextAt: next).state(isPlanPaused: false) == "Next: \(Format.dateTime(date: next))")
		#expect(routine(nextAt: next).state(isPlanPaused: true) == "Waiting for your Claude plan")
		#expect(routine().state(isPlanPaused: false) == "Waiting for a file")
		#expect(routine(isEnabled: false).state(isPlanPaused: true) == "Paused")
		#expect(routine(isEnabled: false, isOver: true).state(isPlanPaused: false) == "Finished")
		let run = Routine.Run(at: Date(), status: .running, text: "", job: "t1")
		#expect(routine(isEnabled: false, last: run).state(isPlanPaused: false) == "Running now")
		#expect(routine().lastLine == "Hasn't run yet")
	}

	/// The names the brain checks for (protocol.ts).
	@Test func asksTheBrain() throws {
		let run = try json(.routine(id: "r1", action: .run, key: nil))
		#expect(run["type"] as? String == "routine" && run["action"] as? String == "run" && run["key"] == nil)
		let disallow = try json(.routine(id: "r1", action: .disallow, key: "k"))
		#expect(disallow["action"] as? String == "disallow" && disallow["key"] as? String == "k")
		let unknown = try json(.planUsage(percent: nil, limit: 80))
		#expect(unknown["percent"] is NSNull && unknown["limit"] as? Double == 80)
		let yes = try json(.answerApproval(id: "a1", answer: ApprovalCards.Answer(isApproved: true), seq: nil))
		#expect(yes["isAlways"] as? Bool == false)
		let always = try json(
			.answerApproval(id: "a1", answer: ApprovalCards.Answer(isApproved: true, isAlways: true), seq: nil))
		#expect(always["isAlways"] as? Bool == true && always["isApproved"] as? Bool == true)
	}

	@Test func findsARoutinesRuns() {
		let text = """
			{"taskId":"t1","name":"Brief","sessionId":"s1","threadId":"c1","routineId":"r1","at":"2026-12-27T08:00:00.000Z"}
			{"taskId":"t2","name":"Goa","sessionId":"s2","threadId":"c1","routineId":null,"at":"2026-12-27T09:00:00.000Z"}
			{"taskId":"t3","name":"Old","sessionId":"s3","threadId":"c1","at":"2026-12-27T10:00:00.000Z"}
			"""
		#expect(TaskIndex.records(text: text).map(\.routineId) == ["r1", nil, nil])
	}

	@Test func settingsFromBeforeRoutinesWaitAt80Percent() throws {
		#expect(try Config.decoded(data: Data(#"{"isSilentMode":true}"#.utf8)).routinePlanLimit == 80)
	}
}

@Suite struct RoutinePlanTests {
	@Test func onlyTheLimitsOfItsModelCount() {
		let limits = [
			limit("Weekly · all models", percent: 40), limit("Weekly · Opus", percent: 70),
			limit("Weekly · Fable", percent: 95),
		]
		#expect(PlanUsage.highest(limits: limits, model: .opus) == 70)
		#expect(PlanUsage.highest(limits: limits, model: .fable) == 95)
		#expect(PlanUsage.highest(limits: [limit("Weekly · Fable", percent: 95)], model: .opus) == nil)
	}

	@MainActor @Test func aNumberNobodyCanRefreshStopsCountingAfterAnHour() async {
		struct Offline: Error {}
		var answer: Result<[PlanLimit], Error> = .success([limit("Weekly · all models", percent: 90)])
		var told: [Double?] = []
		let model = RoutinesModel { try answer.get() }
		model.onPlanUsed = { told.append($0) }
		let start = Date()
		await model.checkPlan(now: start)
		#expect(told == [90])
		answer = .failure(Offline())
		await model.checkPlan(now: start.addingTimeInterval(600))
		#expect(told == [90])
		await model.checkPlan(now: start.addingTimeInterval(3600))
		#expect(told == [90, nil])
		#expect(model.planUsed == nil)
	}

	@MainActor @Test func looksOnlyWhileARoutineIsOn() async {
		var checks = 0
		let model = RoutinesModel {
			checks += 1
			return [limit("Weekly · all models", percent: 10)]
		}
		func settle() async { for _ in 0..<20 { await Task.yield() } }
		model.update(routines: [routine(isEnabled: false)], isPlanPaused: false)
		await settle()
		#expect(checks == 0)
		model.update(routines: [routine()], isPlanPaused: false)
		model.update(routines: [routine(), routine("r2")], isPlanPaused: false)
		await settle()
		#expect(checks == 1)
		model.checkPlanIfDue(now: Date(timeIntervalSinceNow: 601))
		await settle()
		#expect(checks == 2)
	}
}
