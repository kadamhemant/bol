import SwiftUI

/// Settings → Routines: what Bol does by itself, and from how much of your Claude plan on it waits.
struct RoutinesPane: View {
	@ObservedObject var model: SettingsModel
	@ObservedObject var routines: RoutinesModel

	var body: some View {
		VStack(alignment: .leading, spacing: 22) {
			if routines.isPlanPaused {
				Label(
					"Routines are waiting: your Claude plan is used up to the limit below.",
					systemImage: "exclamationmark.triangle"
				)
				.font(UI.caption).foregroundStyle(.orange)
			}
			SettingsGroup(
				title: routines.routines.isEmpty ? "Routines" : nil,
				footer:
					"They run while Bol is open and the Mac is awake. One missed by less than two hours runs when the Mac wakes; Bol tells you about older ones. Anything a run wants to send or change waits for your yes."
			) {
				if routines.routines.isEmpty { empty }
				ForEach(routines.routines) { routine in
					RoutineRow(routine: routine, isPlanPaused: routines.isPlanPaused) { action, key in
						routines.act(id: routine.id, action: action, key: key)
					}
				}
			}
			SettingsGroup(
				title: "Your Claude plan",
				footer:
					"A routine also runs at most once every 15 minutes and 24 times a day, and is paused after failing three times in a row."
			) {
				SettingsRow("Wait when my plan is", icon: "gauge.with.dots.needle.67percent", help: usage) {
					ValueSlider(value: $model.config.routinePlanLimit, range: 20...100, step: 5) {
						"\(Int($0.rounded()))%"
					}
				}
			}
		}
	}

	private var usage: String {
		"So routines never use up what you need. "
			+ (routines.planUsed.map { "It's \(Int($0))% used now." } ?? "Checked every 10 minutes while one is on.")
	}

	private var empty: some View {
		VStack(spacing: 6) {
			Image(systemName: "clock.arrow.circlepath").font(.system(size: 22, weight: .light)).foregroundStyle(
				.tertiary)
			Text("No routines yet").font(UI.body).foregroundStyle(.secondary)
			Text("Try “Every weekday at 8, tell me my meetings and important email”,").font(UI.caption)
				.foregroundStyle(.tertiary)
			Text("or “When a PDF lands in Downloads, file it”.").font(UI.caption).foregroundStyle(.tertiary)
		}
		.padding(.vertical, 28)
		.frame(maxWidth: .infinity)
	}
}

private struct RoutineRow: View {
	let routine: Routine
	let isPlanPaused: Bool
	let act: (_ action: Routine.Action, _ key: String?) -> Void
	@State private var isShowingInstructions = false

	var body: some View {
		VStack(alignment: .leading, spacing: 8) {
			HStack(alignment: .top, spacing: 10) {
				VStack(alignment: .leading, spacing: 3) {
					Text(routine.name).font(UI.bodyMedium)
					Text(routine.schedule + (routine.isQuiet ? " · only if something matters" : ""))
						.font(UI.caption).foregroundStyle(.secondary)
						.fixedSize(horizontal: false, vertical: true)
				}
				Spacer(minLength: 8)
				RoutineButtons(routine: routine) { act($0, nil) }
			}
			RoutineState(routine: routine, isPlanPaused: isPlanPaused)
			RoutineLastRun(routine: routine)
			if !routine.allowed.isEmpty { RoutineAllowed(routine: routine) { act(.disallow, $0) } }
			Button(isShowingInstructions ? "Hide what it does" : "Show what it does") {
				withAnimation(.easeOut(duration: 0.15)) { isShowingInstructions.toggle() }
			}
			.buttonStyle(.plain).font(UI.caption).foregroundStyle(Color.accentColor)
			if isShowingInstructions {
				Text(routine.instructions).font(UI.caption).foregroundStyle(.secondary).textSelection(.enabled)
					.fixedSize(horizontal: false, vertical: true)
			}
		}
		.padding(.horizontal, 14)
		.padding(.vertical, 12)
		.frame(maxWidth: .infinity, alignment: .leading)
	}
}
