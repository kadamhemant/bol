import AppKit
import SwiftUI

/// The Yes/No card: what Bol is about to send, buy or delete, exactly, with your answer under it. It floats near the
/// top right, apart from the voice bar, which is asking the question at the same time.
///
/// No key ever means Yes, and only a real click does (see `HandInput`): Bol itself can press buttons on this Mac.
final class ApprovalCards {
	let model = ApprovalsModel()
	struct Answer {
		let isApproved: Bool
		/// The wording you changed, by field key.
		var edits: [String: String] = [:]
		/// The routine that asks needn't ask for this again.
		var isAlways = false
	}

	var onAnswer: (_ card: Approval, _ answer: Answer) -> Void = { _, _ in }
	/// A routine asks: saying yes doesn't count for those, only this card does.
	var isFromRoutine: (_ card: Approval) -> Bool = { _ in false }
	private let panel = CardPanel()
	private static let margin: CGFloat = 14

	init() {
		let view = ApprovalCardView(
			model: model,
			onYes: { [weak self] in self?.yes() },
			onAlways: { [weak self] in self?.yes(isAlways: true) },
			onNo: { [weak self] in self?.no() },
			onLater: { [weak self] in self?.hide() },
			onEditing: { [weak self] isEditing in self?.setEditing(isEditing) },
			onHeight: { [weak self] height in self?.fit(height: height) })
		let host = FirstClickHostingView(rootView: view)
		host.sizingOptions = []  // `fit` sizes the panel
		panel.contentView = host
	}

	var isVisible: Bool { panel.isVisible }

	func add(card: Approval) {
		model.add(card: card)
		show()
	}

	/// Brings the cards up (again), at `id` when that one is still waiting.
	func show(id: String? = nil) {
		if let id { model.select(id: id) }
		guard !model.cards.isEmpty, !panel.isVisible else { return }
		position()
		panel.orderFrontRegardless()
	}

	func remove(id: String) {
		if model.remove(id: id) { cardChanged() }
	}

	func removeAll() {
		model.removeAll()
		cardChanged()
	}

	/// Out of the way until you ask for it from the menu; it still waits for an answer.
	func hide() {
		setEditing(false)
		panel.orderOut(nil)
	}

	#if BOL_DEV_HOOKS
		/// Cards are left out of every capture, so checking how they look needs this.
		func allowCapture() { panel.sharingType = .readOnly }
		func edit() { setEditing(true) }
	#endif

	private func cardChanged() {
		if !model.isEditing { panel.giveKeyboardBack() }
		if model.cards.isEmpty { panel.orderOut(nil) }
	}

	private func yes(isAlways: Bool = false) {
		guard model.isSettled() else { return }  // it only just appeared under the pointer
		guard HandInput.isByHand(.leftMouseUp, in: panel) else {
			Log.info(message: "approvals: ignored a press on Yes that wasn't made by hand")
			model.hint =
				isAlways || model.current.map(isFromRoutine) == true
				? "Only a click with your own mouse or trackpad counts."
				: "Click Yes with your own mouse or trackpad, or say “yes”."
			return
		}
		answer(Answer(isApproved: true, edits: model.changes, isAlways: isAlways))
	}

	func no() { answer(Answer(isApproved: false)) }

	private func answer(_ answer: Answer) {
		guard let card = model.current else { return }
		setEditing(false)
		remove(id: card.id)
		onAnswer(card, answer)
	}

	/// The card takes the keyboard only while you change its wording, and gives it back to your app after.
	private func setEditing(_ isEditing: Bool) {
		if isEditing {
			model.startEditing()
			panel.takesKeyboard = true
			panel.makeKey()
		} else {
			model.edits = nil
			panel.giveKeyboardBack()
		}
	}

	private func position() {
		let mouse = NSEvent.mouseLocation
		let screen = NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main
		guard let visible = screen?.visibleFrame else { return }
		let size = panel.frame.size
		panel.setFrameOrigin(
			NSPoint(x: visible.maxX - size.width - Self.margin, y: visible.maxY - size.height - Self.margin))
	}

	/// Grows downwards from where its top edge is.
	private func fit(height: CGFloat) {
		var frame = panel.frame
		guard height > 0, abs(frame.height - height) > 0.5 else { return }
		frame.origin.y += frame.height - height
		frame.size.height = height
		panel.setFrame(frame, display: true)
	}
}

/// A floating panel that never activates Bol, and takes the keyboard only when told to.
class KeyboardPanel: NSPanel {
	var takesKeyboard = false
	override var canBecomeKey: Bool { takesKeyboard }

	/// A panel that stops being able to be key still is until it leaves the screen.
	func giveKeyboardBack() {
		takesKeyboard = false
		guard isKeyWindow else { return }
		orderOut(nil)
		orderFrontRegardless()
	}
}

private final class CardPanel: KeyboardPanel {
	init() {
		super.init(
			contentRect: NSRect(x: 0, y: 0, width: ApprovalCardView.width, height: 240),
			styleMask: [.nonactivatingPanel, .borderless], backing: .buffered, defer: true)
		isFloatingPanel = true
		level = .statusBar
		backgroundColor = .clear
		isOpaque = false
		hasShadow = true
		hidesOnDeactivate = false
		isMovableByWindowBackground = true
		collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
		// Who you write to and what stays out of screen sharing, recordings and Bol's own screenshots.
		sharingType = .none
	}
}

/// Its buttons work on the first click, while another app is in front.
private final class FirstClickHostingView<Content: View>: NSHostingView<Content> {
	override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

// MARK: - View

struct ApprovalCardView: View {
	@ObservedObject var model: ApprovalsModel
	var onYes: () -> Void = {}
	var onAlways: () -> Void = {}
	var onNo: () -> Void = {}
	var onLater: () -> Void = {}
	var onEditing: (Bool) -> Void = { _ in }
	var onHeight: (CGFloat) -> Void = { _ in }

	static let width: CGFloat = 400
	private static let maxFieldsHeight: CGFloat = 340
	@State private var fieldsHeight: CGFloat = 0

	var body: some View {
		VStack(spacing: 0) {
			if let card = model.current { content(card: card).id(card.id) }
		}
		.frame(width: Self.width)
		.fixedSize(horizontal: false, vertical: true)
		.background(shape.fill(Color(red: 0.11, green: 0.11, blue: 0.13)))
		.clipShape(shape)
		.overlay(shape.strokeBorder(Color.white.opacity(0.13), lineWidth: 1))
		.background(
			GeometryReader { geometry in
				Color.clear
					.onAppear { onHeight(geometry.size.height) }
					.onChange(of: geometry.size.height) { _, height in onHeight(height) }
			}
		)
		.frame(maxHeight: .infinity, alignment: .top)
		.environment(\.colorScheme, .dark)
	}

	private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: 16, style: .continuous) }

	private func content(card: Approval) -> some View {
		VStack(alignment: .leading, spacing: 0) {
			header(card: card).padding(.horizontal, 16).padding(.top, 14).padding(.bottom, 10)
			if !card.question.isEmpty, card.question != card.title {
				Text("Bol asks: “\(card.question)”")
					.font(.system(size: 13)).foregroundStyle(.white.opacity(0.75))
					.lineLimit(4).fixedSize(horizontal: false, vertical: true)
					.padding(.horizontal, 16).padding(.bottom, 10)
			}
			line
			fields(card: card)
			line
			footer(card: card).padding(.horizontal, 16).padding(.vertical, 12)
		}
	}

	private var line: some View { Rectangle().fill(Color.white.opacity(0.09)).frame(height: 1) }

	private func header(card: Approval) -> some View {
		HStack(alignment: .top, spacing: 10) {
			Image(systemName: "hand.raised.fill")
				.font(.system(size: 14, weight: .semibold)).foregroundStyle(.orange).frame(width: 18, height: 18)
			VStack(alignment: .leading, spacing: 2) {
				Text(card.title).font(.system(size: 14, weight: .semibold)).foregroundStyle(.white)
					.lineLimit(3).fixedSize(horizontal: false, vertical: true)
				Text(card.name.map { "\(card.reason) · \($0)" } ?? card.reason)
					.font(.system(size: 11.5)).foregroundStyle(card.isDescribed ? .orange : .white.opacity(0.5))
					.fixedSize(horizontal: false, vertical: true)
			}
			Spacer(minLength: 0)
			if model.cards.count > 1 {
				HStack(spacing: 3) {
					small(symbol: "chevron.left", help: "Previous") { model.step(by: -1) }
					Text("\(model.index + 1) of \(model.cards.count)")
						.font(.system(size: 11).monospacedDigit()).foregroundStyle(.white.opacity(0.55)).fixedSize()
					small(symbol: "chevron.right", help: "Next") { model.step(by: 1) }
				}
				.disabled(model.isEditing)
			}
			small(symbol: "xmark", help: "Later: it waits in Bol's menu", action: onLater)
		}
	}

	private func small(symbol: String, help: String, action: @escaping () -> Void) -> some View {
		Button(action: action) {
			Image(systemName: symbol).font(.system(size: 9.5, weight: .bold)).foregroundStyle(.white.opacity(0.7))
				.frame(width: 20, height: 20).background(Circle().fill(Color.white.opacity(0.1)))
				.contentShape(Circle())
		}
		.buttonStyle(.plain).help(help).accessibilityLabel(help)
	}

	/// Everything about it: long ones scroll, with a note that there's more.
	private func fields(card: Approval) -> some View {
		let isScrolling = fieldsHeight > Self.maxFieldsHeight
		return VStack(spacing: 0) {
			ScrollView(.vertical, showsIndicators: isScrolling) {
				VStack(alignment: .leading, spacing: 10) {
					ForEach(card.fields) { field in row(field: field) }
				}
				.padding(.horizontal, 16).padding(.vertical, 12)
				.frame(maxWidth: .infinity, alignment: .leading)
				.background(
					GeometryReader { geometry in
						Color.clear
							.onAppear { fieldsHeight = geometry.size.height }
							.onChange(of: geometry.size.height) { _, height in fieldsHeight = height }
					})
			}
			.frame(height: min(max(fieldsHeight, 1), Self.maxFieldsHeight))
			if isScrolling {
				Label("Scroll to see all of it", systemImage: "arrow.down")
					.font(.system(size: 11, weight: .medium)).foregroundStyle(.orange.opacity(0.9))
					.padding(.vertical, 5)
			}
		}
	}

	@ViewBuilder private func row(field: Approval.Field) -> some View {
		VStack(alignment: .leading, spacing: 3) {
			Text(field.label).font(.system(size: 11, weight: .medium)).foregroundStyle(.white.opacity(0.45))
			if model.isEditing, field.isEditable {
				TextField("", text: edit(field: field), axis: .vertical)
					.textFieldStyle(.plain).font(.system(size: 13)).foregroundStyle(.white)
					.padding(.horizontal, 8).padding(.vertical, 6)
					.background(RoundedRectangle(cornerRadius: 7).fill(Color.white.opacity(0.08)))
					.overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Color.white.opacity(0.18)))
					.accessibilityLabel(field.label)
			} else {
				Text(field.value.isEmpty ? "(empty)" : field.value)
					.font(field.key == "command" ? .system(size: 12, design: .monospaced) : .system(size: 13))
					.foregroundStyle(.white.opacity(field.value.isEmpty ? 0.4 : 0.95))
					.fixedSize(horizontal: false, vertical: true)
			}
		}
	}

	private func edit(field: Approval.Field) -> Binding<String> {
		Binding(get: { model.edits?[field.key] ?? field.value }, set: { model.edits?[field.key] = $0 })
	}

	private func footer(card: Approval) -> some View {
		VStack(alignment: .leading, spacing: 8) {
			if let hint = model.hint {
				Text(hint).font(.system(size: 11.5)).foregroundStyle(.orange)
					.fixedSize(horizontal: false, vertical: true)
			}
			if let always = card.always, !model.isEditing {
				VStack(alignment: .leading, spacing: 5) {
					Button("Always Allow in This Routine", action: onAlways).buttonStyle(CardButtonStyle(kind: .plain))
					Text("Yes now, and no card next time for: \(always)")
						.font(.system(size: 11)).foregroundStyle(.white.opacity(0.5))
						.lineLimit(4).fixedSize(horizontal: false, vertical: true)
				}
				.padding(.bottom, 4)
			}
			HStack(spacing: 8) {
				if model.isEditing {
					Button("Undo Changes") { onEditing(false) }.buttonStyle(CardButtonStyle(kind: .plain))
				} else if card.fields.contains(where: \.isEditable) {
					Button("Edit") { onEditing(true) }.buttonStyle(CardButtonStyle(kind: .plain))
				}
				Spacer(minLength: 0)
				Button("No", action: onNo).buttonStyle(CardButtonStyle(kind: .no))
				Button(model.changes.isEmpty ? "Yes" : "Yes, With My Changes", action: onYes)
					.buttonStyle(CardButtonStyle(kind: .yes))
			}
		}
	}
}

private struct CardButtonStyle: ButtonStyle {
	enum Kind { case yes, no, plain }
	let kind: Kind

	func makeBody(configuration: Configuration) -> some View {
		configuration.label
			.font(.system(size: 13, weight: .semibold))
			.foregroundStyle(kind == .yes ? Color.black : .white.opacity(0.92))
			.padding(.horizontal, 16).frame(minWidth: kind == .plain ? 0 : 74, minHeight: 30)
			.background(
				RoundedRectangle(cornerRadius: 9, style: .continuous)
					.fill(kind == .yes ? Color.white.opacity(0.95) : .white.opacity(kind == .no ? 0.16 : 0.07))
			)
			.opacity(configuration.isPressed ? 0.7 : 1)
			.contentShape(Rectangle())
			.focusable(false)  // Space on a focused button would press it
	}
}
