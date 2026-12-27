import Foundation

/// Decides what Bol says about work that's still running, and when: a milestone the task reported, or,
/// after a while with nothing said, what it's doing. Holds no timers; the controller asks it for the next line.
struct ProgressTracker {
	private struct Work {
		let id: String
		/// The task's name; nil for the conversation's own work.
		let name: String?
		/// What it's doing, in words ("searching the web"), from its latest tool call.
		var activity: String?
		/// Its plan, and how far along it is.
		var steps: TaskSteps?
		/// Something the task asked to tell you, not said yet. A newer one replaces it.
		var milestone: String?
		var lastSpokenAt: Date
	}

	/// The conversation's own request, as opposed to a task.
	static let conversationId = "conversation"
	/// Milestones, from however many tasks, are at least this far apart.
	static let minimumGapSeconds: TimeInterval = 20

	private var works: [Work] = []
	private var lastSpokenAt = Date.distantPast

	var isEmpty: Bool { works.isEmpty }

	/// Work started; does nothing if it's already followed.
	mutating func begin(id: String, name: String?, now: Date) {
		guard !works.contains(where: { $0.id == id }) else { return }
		works.append(Work(id: id, name: name, lastSpokenAt: now))
	}

	mutating func end(id: String) { works.removeAll { $0.id == id } }

	mutating func removeAll() { works.removeAll() }

	mutating func note(tool: String, id: String) {
		guard let i = works.firstIndex(where: { $0.id == id }), let activity = Self.spokenActivity(tool: tool)
		else { return }
		works[i].activity = activity
	}

	mutating func note(steps: TaskSteps?, id: String) {
		guard let i = works.firstIndex(where: { $0.id == id }) else { return }
		works[i].steps = steps
	}

	mutating func note(milestone: String, id: String) {
		guard let i = works.firstIndex(where: { $0.id == id }) else { return }
		works[i].milestone = milestone
	}

	/// The next thing to say, if it's time to say something; it then counts as said.
	mutating func next(now: Date, checkInSeconds: TimeInterval) -> (id: String, name: String?, text: String)? {
		guard now.timeIntervalSince(lastSpokenAt) >= Self.minimumGapSeconds else { return nil }
		if let i = works.firstIndex(where: { $0.milestone != nil }), let milestone = works[i].milestone {
			works[i].milestone = nil
			spoke(index: i, now: now)
			// With several tasks running, say which one is talking.
			let work = works[i]
			guard works.count > 1, let name = work.name else { return (work.id, work.name, milestone) }
			return (work.id, name, "\(name): \(milestone)")
		}
		let due = works.indices.filter { now.timeIntervalSince(works[$0].lastSpokenAt) >= checkInSeconds }
		guard let i = due.min(by: { works[$0].lastSpokenAt < works[$1].lastSpokenAt }) else { return nil }
		spoke(index: i, now: now)
		let work = works[i]
		let subject = work.name ?? "your request"
		if let steps = work.steps {
			let step = steps.current.map { "on step \(steps.done + 1) of \(steps.titles.count), \($0)" }
			return (work.id, work.name, "Still working on \(subject), \(step ?? "finishing up").")
		}
		return (work.id, work.name, "Still working on \(subject)\(work.activity.map { ", \($0) now" } ?? "").")
	}

	private mutating func spoke(index: Int, now: Date) {
		works[index].lastSpokenAt = now
		lastSpokenAt = now
	}

	/// A tool call in words fit for reading aloud: no paths, commands or URLs. nil if it says nothing useful.
	static func spokenActivity(tool: String) -> String? {
		if tool.hasPrefix("mcp__claude-in-chrome__") || tool.hasPrefix("mcp__claude_in_chrome__") {
			return "using Chrome"
		}
		if tool == "mcp__bol__report_progress" || tool == "mcp__bol__update_steps" { return nil }
		if tool == "mcp__bol__ask_codex" { return "waiting for Codex" }
		if tool == "mcp__bol__look_at_screen" { return "looking at your screen" }
		if tool.hasPrefix("mcp__bol__") { return "using your Mac" }
		switch tool {
		case "Bash": return "running commands"
		case "Read", "Glob", "Grep": return "looking through files"
		case "Write", "Edit", "MultiEdit", "NotebookEdit": return "editing files"
		case "WebSearch", "WebFetch": return "searching the web"
		case "TodoWrite": return "planning the steps"
		default: return nil
		}
	}
}
