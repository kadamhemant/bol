import Foundation

/// The routines, for Settings and the Bol window, and how much of the Claude plan is used, which they pause for.
/// Main thread only.
final class RoutinesModel: ObservableObject {
	@Published private(set) var routines: [Routine] = []
	/// They all wait: the plan is used up to the limit in Settings.
	@Published private(set) var isPlanPaused = false
	/// How much of the plan was used when last looked at, 0...100.
	@Published private(set) var planUsed: Double?

	var onAct: (_ id: String, _ action: Routine.Action, _ key: String?) -> Void = { _, _, _ in }
	/// The brain should know: `percent` is nil when nobody can say any more.
	var onPlanUsed: (_ percent: Double?) -> Void = { _ in }
	/// The model Bol runs on, which decides which limits count.
	var model: () -> ClaudeModel = { .opus }
	/// Asks how much is used. It throws when that can't be found out.
	private let fetch: () async throws -> [PlanLimit]

	private var checkedAt = Date.distantPast
	private var knownAt = Date.distantPast
	private var timer: Timer?
	/// How often to look while a routine is on. It's one small request.
	static let checkSeconds: TimeInterval = 600
	/// An older number than this says nothing about now, and must not keep the routines paused.
	static let staleSeconds: TimeInterval = 3600

	init(fetch: @escaping () async throws -> [PlanLimit] = { [] }) { self.fetch = fetch }

	func routine(id: String?) -> Routine? { routines.first { $0.id == id } }

	func act(id: String, action: Routine.Action, key: String? = nil) { onAct(id, action, key) }

	/// The brain's latest list.
	func update(routines: [Routine], isPlanPaused: Bool) {
		if self.routines != routines { self.routines = routines }
		if self.isPlanPaused != isPlanPaused { self.isPlanPaused = isPlanPaused }
		checkPlanIfDue()
	}

	/// A new brain knows nothing yet; what's still true is said at once, and the rest looked up.
	func brainIsReady(now: Date = Date()) {
		if let planUsed, now.timeIntervalSince(knownAt) < Self.staleSeconds { onPlanUsed(planUsed) }
		checkedAt = .distantPast
		guard timer == nil else { return }
		let timer = Timer(timeInterval: 60, repeats: true) { [weak self] _ in self?.checkPlanIfDue() }
		timer.tolerance = 10
		RunLoop.main.add(timer, forMode: .common)
		self.timer = timer
	}

	/// The limit changed in Settings.
	func limitChanged() { if let planUsed { onPlanUsed(planUsed) } }

	/// Nothing is asked while no routine is on.
	func checkPlanIfDue(now: Date = Date()) {
		guard routines.contains(where: \.isEnabled), now.timeIntervalSince(checkedAt) >= Self.checkSeconds else {
			return
		}
		checkedAt = now
		Task { @MainActor in await checkPlan(now: now) }
	}

	@MainActor func checkPlan(now: Date = Date()) async {
		do {
			guard let percent = PlanUsage.highest(limits: try await fetch(), model: model()) else { return }
			planUsed = percent
			knownAt = now
			onPlanUsed(percent)
		} catch {
			Log.info(message: "routines: plan usage isn't known")
			guard planUsed != nil || isPlanPaused, now.timeIntervalSince(knownAt) >= Self.staleSeconds else { return }
			planUsed = nil
			onPlanUsed(nil)
		}
	}
}

extension PlanUsage {
	/// The fullest of the limits that count for `model`: the ones for all models, and its own.
	static func highest(limits: [PlanLimit], model: ClaudeModel) -> Double? {
		let family = model.title.split(separator: " ").dropFirst().first?.lowercased() ?? ""
		return limits.filter {
			let title = $0.title.lowercased()
			return title.contains("all models") || title.contains(family)
		}.map(\.percent).max()
	}
}
