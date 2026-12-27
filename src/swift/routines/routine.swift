import Foundation

/// Something Bol does by itself: at set times, once, or when a file lands in a folder. The brain owns them (see
/// src/typescript/routines.ts) and sends the whole list whenever one changes.
struct Routine: Decodable, Equatable, Identifiable {
	/// Its latest run.
	struct Run: Decodable, Equatable {
		enum Status: String, Decodable { case running, waiting, done, failed, stopped, missed, unanswered }
		let at: Date
		let status: Status
		/// What it said, or why it didn't happen.
		let text: String
		/// The task it ran as; nil if it never started.
		let job: String?
	}

	/// Something it may do without a card, because you said so on one.
	struct Allowed: Decodable, Equatable, Identifiable {
		let key: String
		let label: String
		var id: String { key }
	}

	/// What the app can ask the brain to do with one.
	enum Action: String, Encodable { case run, pause, resume, delete, disallow }

	let id: String
	let name: String
	let instructions: String
	/// When it runs, in words.
	let schedule: String
	let isEnabled: Bool
	/// Only says something when it matters.
	let isQuiet: Bool
	/// A one-off whose time has passed.
	let isOver: Bool
	/// nil for a folder, and while it's paused.
	let nextAt: Date?
	/// Why Bol paused it; nil if you did.
	let pausedBecause: String?
	let last: Run?
	let allowed: [Allowed]

	var isRunning: Bool { last?.status == .running }

	/// What it's doing or waiting for, in a line. `isPlanPaused`: all of them wait for your Claude plan.
	func state(isPlanPaused: Bool) -> String {
		if isRunning { return "Running now" }
		if isOver { return "Finished" }
		if !isEnabled { return pausedBecause.map { "Paused: \($0)" } ?? "Paused" }
		if isPlanPaused { return "Waiting for your Claude plan" }
		return nextAt.map { "Next: \(Format.dateTime(date: $0))" } ?? "Waiting for a file"
	}

	/// How the last run went and when, in a line.
	var lastLine: String {
		guard let last else { return "Hasn't run yet" }
		let when = Format.dateTime(date: last.at)
		switch last.status {
		case .running: return "Started · \(when)"
		case .waiting: return "Waiting for your answer · \(when)"
		case .done: return "Last run · \(when)"
		case .failed: return "Didn't work out · \(when)"
		case .stopped: return "Stopped · \(when)"
		case .missed: return "Skipped · \(when)"
		case .unanswered: return "Your answer didn't come · \(when)"
		}
	}
}
