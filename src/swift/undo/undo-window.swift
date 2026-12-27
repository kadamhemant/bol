import AppKit
import SwiftUI

/// Shows what an undo will put back, asks, and says what it did.
///
/// As on an approval card, no key means Undo and only a real click does (see `HandInput`): Bol can press buttons on
/// this Mac, and what it reads there may tell it to.
@MainActor final class UndoWindowController: NSObject, NSWindowDelegate {
	private let model: UndoModel
	private var window: NSWindow?

	init(model: UndoModel) {
		self.model = model
	}

	func show(_ set: ChangeSet) {
		model.open(set)
		if window == nil {
			let host = NSHostingController(
				rootView: UndoView(
					model: model, onUndo: { [weak self] in self?.undo() },
					onClose: { [weak self] in self?.window?.close() }
				))
			let w = NSWindow(contentViewController: host)
			w.title = "Undo Changes"
			w.styleMask = [.titled, .closable, .fullSizeContentView]
			w.titlebarAppearsTransparent = true
			w.titleVisibility = .hidden
			w.isReleasedWhenClosed = false
			w.delegate = self
			w.center()
			window = w
		}
		if let window { AppPresence.show(window: window) }
	}

	private func undo() {
		guard HandInput.isByHand(.leftMouseUp, in: window) else {
			Log.info(message: "undo: ignored a press on Undo that wasn't made by hand")
			model.hint = "Click with your own mouse or trackpad, or say “undo that”."
			return
		}
		model.undo()
	}

	func windowWillClose(_ notification: Notification) {
		model.close()
		AppPresence.windowClosed()
		DispatchQueue.main.async { [weak self] in
			guard let self, self.window?.isVisible != true else { return }
			self.window?.delegate = nil
			self.window = nil
		}
	}
}

struct UndoView: View {
	@ObservedObject var model: UndoModel
	var onUndo: () -> Void = {}
	var onClose: () -> Void = {}
	/// Longer lists scroll.
	private static let listHeight: CGFloat = 300

	private var isRedo: Bool { model.current?.isPutBack == true }

	var body: some View {
		VStack(alignment: .leading, spacing: 14) {
			VStack(alignment: .leading, spacing: 3) {
				Text(title).font(.system(size: 16, weight: .semibold))
				if let name = model.current?.name {
					Text("From the task “\(name)”").font(UI.caption).foregroundStyle(.secondary).lineLimit(1)
				}
			}
			switch model.step {
			case .checking: progress("Looking at the files…")
			case .working: progress(isRedo ? "Making the changes again…" : "Putting things back…")
			case .deciding(let check): decision(check: check)
			case .done(let outcome):
				list { Text(outcome.text).font(UI.body).textSelection(.enabled) }
			}
			if let hint = model.hint {
				Text(hint).font(UI.caption).foregroundStyle(.orange)
			}
			buttons
		}
		.padding(.horizontal, 22)
		.padding(.top, 14)
		.padding(.bottom, 18)
		.frame(width: 480, alignment: .leading)
		.background(Color(nsColor: .windowBackgroundColor))
	}

	private var title: String {
		if case .done(let outcome) = model.step { return outcome.title }
		return isRedo ? "Make these changes again?" : "Undo these changes?"
	}

	@ViewBuilder private func decision(check: UndoCheck) -> some View {
		if let problem = check.problem {
			Text(problem).font(UI.body)
		} else {
			list {
				section(isRedo ? "Will be changed again" : "Will be put back", items: check.ready.map(\.text))
				section("Changed since", items: check.changed.map(\.text))
				section("Can’t be put back", items: check.impossible.map { "\($0.text): \($0.why ?? "")" })
			}
			if !check.changed.isEmpty {
				Toggle(isOn: $model.isReplacing) {
					Text(
						check.changed.count == 1
							? "Also replace the file that changed since"
							: "Also replace the \(check.changed.count) files that changed since"
					)
					.font(UI.body)
				}
				.toggleStyle(.checkbox)
			}
		}
		ForEach(check.limits, id: \.self) { limit in
			Label(limit, systemImage: "info.circle")
				.font(UI.caption).foregroundStyle(.secondary)
				.fixedSize(horizontal: false, vertical: true)
		}
	}

	@ViewBuilder private func section(_ title: String, items: [String]) -> some View {
		if !items.isEmpty {
			VStack(alignment: .leading, spacing: 4) {
				Text(title).font(UI.caption.weight(.semibold)).foregroundStyle(.secondary)
				ForEach(items.indices, id: \.self) { index in
					Text(items[index]).font(UI.body).textSelection(.enabled)
						.fixedSize(horizontal: false, vertical: true)
				}
			}
		}
	}

	private func list<Content: View>(@ViewBuilder content: () -> Content) -> some View {
		let rows = VStack(alignment: .leading, spacing: 12, content: content)
			.frame(maxWidth: .infinity, alignment: .leading)
			.padding(12)
		return ViewThatFits(in: .vertical) {
			rows
			ScrollView { rows }
		}
		.frame(maxHeight: Self.listHeight)
		.background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: UI.radius, style: .continuous))
		.fixedSize(horizontal: false, vertical: true)
	}

	private func progress(_ text: String) -> some View {
		HStack(spacing: 8) {
			ProgressView().controlSize(.small)
			Text(text).font(UI.body).foregroundStyle(.secondary)
		}
	}

	private var buttons: some View {
		HStack(spacing: 8) {
			Spacer()
			if case .done = model.step {
				Button("Done", action: onClose).buttonStyle(SubtleButtonStyle()).keyboardShortcut(.cancelAction)
			} else {
				Button("Cancel", action: onClose).buttonStyle(SubtleButtonStyle()).keyboardShortcut(.cancelAction)
					.disabled(model.step == .working)
				Button(isRedo ? "Redo" : "Undo", action: onUndo).buttonStyle(SubtleButtonStyle(isProminent: true))
					.disabled(!model.canUndo)
			}
		}
	}
}
