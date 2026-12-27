import SwiftUI

/// How much of a task's plan is finished.
struct StepsBar: View {
	let steps: TaskSteps
	var width: CGFloat = 120
	var height: CGFloat = 4

	var body: some View {
		ZStack(alignment: .leading) {
			Capsule().fill(Color.primary.opacity(0.12))
			Capsule().fill(Color.primary.opacity(0.7)).frame(width: max(height, width * steps.fraction))
		}
		.frame(width: width, height: height)
		.animation(.easeOut(duration: 0.25), value: steps.fraction)
		.accessibilityElement()
		.accessibilityLabel("\(steps.label) steps done")
	}
}

/// A task's plan as a checklist, at the top of the task. Open while it works, folded once it's done.
struct StepsChecklist: View {
	let steps: TaskSteps
	let isLive: Bool
	@State private var isExpanded: Bool
	@State private var isHovering = false

	init(steps: TaskSteps, isLive: Bool) {
		self.steps = steps
		self.isLive = isLive
		_isExpanded = State(initialValue: isLive)
	}

	var body: some View {
		VStack(alignment: .leading, spacing: 8) {
			Button {
				withAnimation(.easeOut(duration: 0.15)) { isExpanded.toggle() }
			} label: {
				HStack(spacing: 9) {
					Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
						.rotationEffect(.degrees(isExpanded ? 90 : 0))
						.frame(width: 14)
					StepsBar(steps: steps)
					Text("\(steps.label) steps").monospacedDigit()
					if !isExpanded, isLive {
						Text("· \(steps.current ?? "Finishing up")").lineLimit(1).truncationMode(.tail)
					}
					Spacer(minLength: 0)
				}
				.font(.system(size: 12.5))
				.foregroundStyle(isHovering ? .primary : .secondary)
				.contentShape(Rectangle())
			}
			.buttonStyle(.plain)
			.onHover { isHovering = $0 }
			.help(isExpanded ? "Hide the steps" : "Show the steps")
			if isExpanded {
				VStack(alignment: .leading, spacing: 5) {
					ForEach(Array(steps.titles.enumerated()), id: \.offset) { index, title in
						row(title: title, isDone: index < steps.done, isCurrent: isLive && index == steps.done)
					}
				}
			}
		}
		.onChange(of: isLive) { isLive in
			withAnimation(.easeOut(duration: 0.2)) { isExpanded = isLive }
		}
	}

	private func row(title: String, isDone: Bool, isCurrent: Bool) -> some View {
		HStack(spacing: 9) {
			Group {
				if isDone {
					Image(systemName: "checkmark").font(.system(size: 9.5, weight: .bold))
				} else if isCurrent {
					ProgressView().controlSize(.mini).scaleEffect(0.8)
				} else {
					Image(systemName: "circle").font(.system(size: 8.5, weight: .medium))
				}
			}
			.foregroundStyle(isDone ? .secondary : .tertiary)
			.frame(width: 14, height: 14)
			Text(title)
				.font(.system(size: 13, weight: isCurrent ? .medium : .regular))
				.foregroundStyle(isCurrent ? .primary : .secondary)
				.lineLimit(2)
		}
		.accessibilityElement(children: .ignore)
		.accessibilityLabel("\(title), \(isDone ? "done" : isCurrent ? "in progress" : "to do")")
	}
}
