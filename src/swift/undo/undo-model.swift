import Foundation

/// Files Bol changed for one task or one request, and can still put back.
struct ChangeSet: Decodable, Equatable, Identifiable {
	let id: String
	/// The task that made them; nil for the conversation.
	let job: String?
	let name: String?
	/// How many files.
	let files: Int
	/// It's an undo: undoing it makes the changes again.
	let isPutBack: Bool

	var actionTitle: String { isPutBack ? "Redo Changes…" : "Undo Changes…" }
}

/// What undoing would do, looked up just before you decide.
struct UndoCheck: Decodable, Equatable {
	struct Item: Decodable, Equatable {
		/// What happens to it, in words.
		let text: String
		/// It changed since Bol touched it.
		let isChanged: Bool
		/// Why it can't be put back.
		let why: String?
	}
	let id: String
	/// Why there's nothing to undo.
	let problem: String?
	let items: [Item]
	/// What undoing doesn't cover.
	let limits: [String]

	var ready: [Item] { items.filter { $0.why == nil && !$0.isChanged } }
	var changed: [Item] { items.filter { $0.why == nil && $0.isChanged } }
	var impossible: [Item] { items.filter { $0.why != nil } }
}

struct UndoOutcome: Decodable, Equatable {
	let id: String
	let title: String
	let text: String
}

/// What can be undone, and the undo being decided on. Main thread only.
final class UndoModel: ObservableObject {
	enum Step: Equatable {
		case checking
		case deciding(UndoCheck)
		case working
		case done(UndoOutcome)
	}
	/// Oldest first.
	@Published private(set) var changes: [ChangeSet] = []
	/// The one the window is about.
	@Published private(set) var current: ChangeSet?
	@Published private(set) var step = Step.checking
	/// Also put back the files that changed since.
	@Published var isReplacing = false
	/// Shown when a press didn't count.
	@Published var hint: String?

	var onCheck: (_ id: String) -> Void = { _ in }
	var onUndo: (_ id: String, _ isReplacing: Bool) -> Void = { _, _ in }

	/// The latest thing Bol did, for the menu.
	var latest: ChangeSet? { changes.last }
	/// A task's latest changes, or its undo.
	func latest(job: String) -> ChangeSet? { changes.last { $0.job == job } }

	func update(changes: [ChangeSet]) {
		if self.changes != changes { self.changes = changes }
	}

	func open(_ set: ChangeSet) {
		current = set
		step = .checking
		isReplacing = false
		hint = nil
		onCheck(set.id)
	}

	func checked(_ check: UndoCheck) {
		guard check.id == current?.id, step == .checking else { return }
		step = .deciding(check)
	}

	/// Whether pressing Undo would do anything as things stand.
	var canUndo: Bool {
		guard case .deciding(let check) = step, check.problem == nil else { return false }
		return !check.ready.isEmpty || (isReplacing && !check.changed.isEmpty)
	}

	func undo() {
		guard canUndo, let current else { return }
		step = .working
		onUndo(current.id, isReplacing)
	}

	func undone(_ outcome: UndoOutcome) {
		guard outcome.id == current?.id, step == .working else { return }
		step = .done(outcome)
	}

	/// The brain stopped: nothing will answer any more.
	func brainStopped() {
		guard let current, step == .checking || step == .working else { return }
		step = .done(
			UndoOutcome(
				id: current.id, title: "Bol restarted",
				text: "Bol restarted before this was finished. Open Undo again to see how things stand."))
	}

	func close() { current = nil }
}
