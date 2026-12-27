import Foundation

extension RoutinesModel {
	/// Made-up routines in every state, for `--render-settings` and `--render-threads`.
	static func sample(now: Date = Date()) -> RoutinesModel {
		func run(_ status: Routine.Run.Status, hoursAgo: Double, _ text: String) -> Routine.Run {
			Routine.Run(at: now.addingTimeInterval(-hoursAgo * 3600), status: status, text: text, job: nil)
		}
		let model = RoutinesModel()
		model.update(
			routines: [
				Routine(
					id: "r1", name: "Morning brief",
					instructions:
						"Look at today's calendar and the email from the last day. Say what's on, and which messages need an answer today.",
					schedule: "Weekdays at 8:00 AM", isEnabled: true, isQuiet: false, isOver: false,
					nextAt: now.addingTimeInterval(14 * 3600), pausedBecause: nil,
					last: run(
						.done, hoursAgo: 10,
						"Three meetings today, the first at 9:30. Priya needs the contract back before noon."),
					allowed: [Routine.Allowed(key: "k1", label: "Gmail: create label, with any details")]),
				Routine(
					id: "r2", name: "File PDFs", instructions: "Rename each PDF by its date and sender, and file it.",
					schedule: "When a new PDF file lands in Downloads", isEnabled: true, isQuiet: true, isOver: false,
					nextAt: nil, pausedBecause: nil,
					last: run(.waiting, hoursAgo: 1, "Can I open example.com to look the sender up?"), allowed: []),
				Routine(
					id: "r3", name: "Backup check", instructions: "Check that last night's backup finished.",
					schedule: "Every day at 7:00 AM", isEnabled: false, isQuiet: true, isOver: false, nextAt: nil,
					pausedBecause: "It failed three times in a row",
					last: run(.failed, hoursAgo: 30, "The backup disk isn't connected."), allowed: []),
				Routine(
					id: "r4", name: "Call Sam", instructions: "Remind them to call Sam.",
					schedule: "Once, Thu, Jan 8 at 4:00 PM", isEnabled: false, isQuiet: false, isOver: true,
					nextAt: nil, pausedBecause: nil, last: run(.done, hoursAgo: 50, "Time to call Sam."), allowed: []),
			], isPlanPaused: false)
		return model
	}
}
