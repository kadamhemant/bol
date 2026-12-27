import Foundation

/// Something Bol won't do without your yes, as the brain describes it (see src/typescript/approval-card.ts).
struct Approval: Decodable, Equatable, Identifiable {
	struct Field: Decodable, Equatable, Identifiable {
		let key: String
		let label: String
		let value: String
		/// Wording you can change; who it goes to and what it does can't be.
		let isEditable: Bool
		var id: String { key }
	}

	let id: String
	/// The task that asks, or nil for the conversation.
	let job: String?
	/// That task's name.
	let name: String?
	/// "Gmail: send message", or what Bol says it will do.
	let title: String
	/// Why it needs a yes.
	let reason: String
	/// What Bol asks out loud.
	let question: String
	/// Bol wrote what's on the card itself: it isn't the exact thing that will happen.
	let isDescribed: Bool
	let fields: [Field]
	/// What "Always Allow in This Routine" covers; nil where that isn't offered.
	var always: String? = nil
}

/// The cards waiting for your answer, and which one is showing. The brain owns the list; this only mirrors it.
final class ApprovalsModel: ObservableObject {
	@Published private(set) var cards: [Approval] = []
	@Published private(set) var current: Approval?
	/// Your wording for the current card, by field key, while editing.
	@Published var edits: [String: String]?
	/// Why a press on Yes didn't count.
	@Published var hint: String?
	/// When the current card came up: a click meant for what was there before must not land on its Yes.
	private(set) var changedAt = Date.distantPast
	static let settleSeconds = 0.7

	var index: Int { current.flatMap { card in cards.firstIndex { $0.id == card.id } } ?? 0 }
	var isEditing: Bool { edits != nil }
	func isSettled(now: Date = Date()) -> Bool { now.timeIntervalSince(changedAt) >= Self.settleSeconds }

	/// Adds a card, or replaces it with the brain's latest. What you're reading or editing stays in front.
	func add(card: Approval, now: Date = Date()) {
		if let index = cards.firstIndex(where: { $0.id == card.id }) {
			guard cards[index] != card else { return }
			cards[index] = card
			if current?.id == card.id { show(card: card, now: now) }
		} else {
			cards.append(card)
			if current == nil { show(card: card, now: now) }
		}
	}

	/// Returns whether it was there.
	@discardableResult
	func remove(id: String, now: Date = Date()) -> Bool {
		guard let index = cards.firstIndex(where: { $0.id == id }) else { return false }
		cards.remove(at: index)
		if current?.id == id { show(card: cards.isEmpty ? nil : cards[min(index, cards.count - 1)], now: now) }
		return true
	}

	func removeAll() {
		cards = []
		show(card: nil, now: Date())
	}

	func select(id: String, now: Date = Date()) {
		guard current?.id != id, let card = cards.first(where: { $0.id == id }) else { return }
		show(card: card, now: now)
	}

	func step(by offset: Int) {
		guard !isEditing, cards.count > 1 else { return }
		select(id: cards[(index + offset + cards.count) % cards.count].id)
	}

	func startEditing() {
		guard let current else { return }
		edits = Dictionary(
			current.fields.filter(\.isEditable).map { ($0.key, $0.value) }, uniquingKeysWith: { first, _ in first })
	}

	/// Only what you really changed.
	var changes: [String: String] {
		guard let current, let edits else { return [:] }
		return edits.filter { key, value in current.fields.contains { $0.key == key && $0.value != value } }
	}

	private func show(card: Approval?, now: Date) {
		current = card
		edits = nil
		hint = nil
		changedAt = now
	}
}
