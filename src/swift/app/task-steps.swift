import Foundation

/// A task's plan, in order, and how far along it is: the progress bars and the checklist. A task writes one
/// for work that takes a while (`update_steps` in src/typescript/tasks.ts); quick work has none.
struct TaskSteps: Equatable {
	let titles: [String]
	/// How many are finished, counted from the first.
	let done: Int

	/// nil without any steps.
	init?(titles: [String], done: Int) {
		guard !titles.isEmpty else { return nil }
		self.titles = titles
		self.done = min(max(done, 0), titles.count)
	}

	/// The step it's on; nil once all are finished.
	var current: String? { done < titles.count ? titles[done] : nil }
	var fraction: Double { Double(done) / Double(titles.count) }
	/// "3 of 5"
	var label: String { "\(done) of \(titles.count)" }

	/// The steps once the task has ended with `reply`. It ends by replying, so nothing ticks off its last step;
	/// a question means that step still waits for you.
	func ended(reply: String?) -> TaskSteps {
		guard let reply, done == titles.count - 1,
			!reply.trimmingCharacters(in: .whitespacesAndNewlines).hasSuffix("?")
		else { return self }
		return TaskSteps(titles: titles, done: titles.count) ?? self
	}
}

/// A task that's working now, as the brain reports it.
struct RunningTask: Equatable, Identifiable {
	let job: String
	let name: String
	var steps: TaskSteps?
	/// A routine's run: nobody asked for it just now, so it keeps to itself until it's done.
	var isRoutine = false
	var id: String { job }
}
