import SwiftUI

/// Run Now, Pause or Resume, and Delete, which asks for a second click.
struct RoutineButtons: View {
	let routine: Routine
	let act: (_ action: Routine.Action) -> Void
	@State private var isDeleteArmed = false

	var body: some View {
		HStack(spacing: 6) {
			Button("Run Now") { act(.run) }.buttonStyle(SubtleButtonStyle()).disabled(routine.isRunning)
			if !routine.isOver {
				Button(routine.isEnabled ? "Pause" : "Resume") { act(routine.isEnabled ? .pause : .resume) }
					.buttonStyle(SubtleButtonStyle())
			}
			if isDeleteArmed {
				Button("Delete") { act(.delete) }.buttonStyle(SubtleButtonStyle()).foregroundStyle(.red)
			} else {
				IconButton(symbol: "trash", help: "Delete \(routine.name)") {
					withAnimation(.easeOut(duration: 0.12)) { isDeleteArmed = true }
					DispatchQueue.main.asyncAfter(deadline: .now() + 3) { withAnimation { isDeleteArmed = false } }
				}
			}
		}
		.fixedSize()
	}
}

/// A dot and a line: running, waiting for you, on, or paused.
struct RoutineState: View {
	let routine: Routine
	let isPlanPaused: Bool

	var body: some View {
		HStack(spacing: 6) {
			if routine.isRunning {
				ProgressView().controlSize(.mini)
			} else {
				Circle().fill(color).frame(width: 6, height: 6)
			}
			Text(routine.state(isPlanPaused: isPlanPaused)).font(UI.caption).foregroundStyle(.secondary)
				.fixedSize(horizontal: false, vertical: true)
		}
	}

	private var color: Color {
		if routine.pausedBecause != nil { return .orange }
		if !routine.isEnabled { return .secondary.opacity(0.5) }
		return isPlanPaused ? .orange : .green
	}
}

/// How its last run went, with what it said.
struct RoutineLastRun: View {
	let routine: Routine
	var lineLimit: Int? = 3

	var body: some View {
		VStack(alignment: .leading, spacing: 3) {
			Text(routine.lastLine).font(UI.caption).foregroundStyle(isProblem ? .orange : .secondary)
			if let text = routine.last?.text, !text.isEmpty {
				Text(ReplyFormat.plain(text: text)).font(UI.caption).foregroundStyle(.secondary)
					.lineLimit(lineLimit).fixedSize(horizontal: false, vertical: true)
			}
		}
	}

	private var isProblem: Bool {
		switch routine.last?.status {
		case .failed, .missed, .unanswered, .waiting: return true
		case .running, .done, .stopped, nil: return false
		}
	}
}

/// What it may do without asking, each of which can be taken back.
struct RoutineAllowed: View {
	let routine: Routine
	let remove: (_ key: String) -> Void

	var body: some View {
		VStack(alignment: .leading, spacing: 4) {
			ForEach(routine.allowed) { allowed in
				HStack(alignment: .firstTextBaseline, spacing: 6) {
					Image(systemName: "checkmark.shield").font(.system(size: 11)).foregroundStyle(.secondary)
					Text(allowed.label).font(UI.caption).foregroundStyle(.secondary)
						.lineLimit(4).fixedSize(horizontal: false, vertical: true)
					Button("Ask Again") { remove(allowed.key) }
						.buttonStyle(.plain).font(UI.caption).foregroundStyle(Color.accentColor)
						.help("Shows a card for this again, next time")
				}
			}
		}
	}
}

// MARK: - The Bol window

/// A routine in the sidebar: its name, and when it runs next.
struct RoutineSidebarRow: View {
	let routine: Routine
	let isSelected: Bool
	let action: () -> Void
	@State private var isHovering = false

	var body: some View {
		Button(action: action) {
			HStack(spacing: 9) {
				Image(systemName: "clock.arrow.circlepath")
					.font(.system(size: 10.5, weight: .medium))
					.foregroundStyle(isSelected ? .secondary : .tertiary)
					.frame(width: 14)
				Text(routine.name)
					.font(.system(size: 13, weight: isSelected ? .medium : .regular))
					.foregroundStyle(isSelected ? .primary : .secondary)
					.lineLimit(1)
				Spacer(minLength: 6)
				if routine.isRunning {
					ProgressView().controlSize(.mini).scaleEffect(0.8)
				} else if routine.last?.status == .waiting {
					Image(systemName: "hand.raised.fill").font(.system(size: 9)).foregroundStyle(.orange)
				} else if !routine.isEnabled {
					Image(systemName: routine.isOver ? "checkmark" : "pause.fill").font(.system(size: 9))
						.foregroundStyle(.tertiary)
				} else if let next = routine.nextAt {
					Text(Format.upcoming(date: next, now: Date())).font(.system(size: 11).monospacedDigit())
						.foregroundStyle(.tertiary)
				}
			}
			.padding(.horizontal, 10)
			.frame(height: 30)
			.background(
				RoundedRectangle(cornerRadius: 7, style: .continuous)
					.fill(Color.primary.opacity(isSelected ? 0.10 : isHovering ? 0.05 : 0))
			)
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.onHover { isHovering = $0 }
		.help("\(routine.name)\n\(routine.schedule)")
	}
}

/// A routine opened in the Bol window: what it does, how it's going, and its runs.
struct RoutineDetail: View {
	let routine: Routine
	let isPlanPaused: Bool
	/// Its runs that are still on this Mac, newest first.
	let runs: [TaskSummary]
	let now: Date
	let act: (_ action: Routine.Action, _ key: String?) -> Void
	let open: (_ run: TaskSummary) -> Void

	var body: some View {
		VStack(spacing: 0) {
			HStack(alignment: .top, spacing: 12) {
				VStack(alignment: .leading, spacing: 5) {
					Text(routine.name).font(.system(size: 17, weight: .semibold)).lineLimit(2)
					Text(routine.schedule + (routine.isQuiet ? " · only tells you if something matters" : ""))
						.font(UI.caption).foregroundStyle(.secondary)
					RoutineState(routine: routine, isPlanPaused: isPlanPaused)
				}
				Spacer(minLength: 0)
				RoutineButtons(routine: routine) { act($0, nil) }.id(routine.id)
			}
			.padding(.horizontal, 24)
			.padding(.top, 14)
			.padding(.bottom, 14)
			Rectangle().fill(UI.hairline).frame(height: 1)
			ScrollView {
				VStack(alignment: .leading, spacing: 22) {
					section(title: "Last result") { RoutineLastRun(routine: routine, lineLimit: nil) }
					section(title: "What it does") {
						Text(routine.instructions).font(UI.body).textSelection(.enabled)
							.fixedSize(horizontal: false, vertical: true)
					}
					if !routine.allowed.isEmpty {
						section(title: "Always allowed") {
							RoutineAllowed(routine: routine) { act(.disallow, $0) }
						}
					}
					if !runs.isEmpty {
						section(title: "Runs") {
							VStack(alignment: .leading, spacing: 2) { ForEach(runs) { run in row(run: run) } }
						}
					}
				}
				.frame(maxWidth: 736, alignment: .leading)
				.padding(.horizontal, 28)
				.padding(.vertical, 20)
				.frame(maxWidth: .infinity)
			}
		}
	}

	private func section<Content: View>(title: String, @ViewBuilder content: () -> Content) -> some View {
		VStack(alignment: .leading, spacing: 7) {
			Text(title).font(.system(size: 12, weight: .semibold)).foregroundStyle(.secondary)
			content()
		}
		.frame(maxWidth: .infinity, alignment: .leading)
	}

	private func row(run: TaskSummary) -> some View {
		Button {
			open(run)
		} label: {
			HStack(spacing: 8) {
				Text(Format.dateTime(date: run.startedAt)).font(UI.caption.monospacedDigit())
					.frame(width: 150, alignment: .leading)
				Text(run.isLive(now: now) ? "Working…" : ReplyFormat.plain(text: run.result ?? "No answer"))
					.font(UI.caption).foregroundStyle(.secondary).lineLimit(1)
				Spacer(minLength: 8)
				Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(.tertiary)
			}
			.frame(height: 26)
			.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
		.help("See everything it did")
	}
}
