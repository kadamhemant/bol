import AppKit
import SwiftUI

extension UndoModel {
	/// Every task has something to undo, for `--render-threads`.
	static func sample(jobs: [String]) -> UndoModel {
		let model = UndoModel()
		model.update(
			changes: jobs.map { ChangeSet(id: $0, job: $0, name: "Sort the invoices", files: 4, isPutBack: false) })
		return model
	}
}

/// The undo window in each of its states, drawn with `--render-threads`.
enum UndoPreview {
	@MainActor static func render(to directory: String) {
		let set = ChangeSet(id: "a", job: "t1", name: "Sort the invoices", files: 6, isPutBack: false)
		let check = UndoCheck(
			id: "a", problem: nil,
			items: [
				.init(
					text: "~/Downloads/invoice march.pdf (moved back from ~/Documents/Invoices/2026-03.pdf)",
					isChanged: false, why: nil),
				.init(text: "~/Documents/budget.txt", isChanged: false, why: nil),
				.init(text: "~/Documents/Invoices (Bol made it; goes to the Trash)", isChanged: false, why: nil),
				.init(text: "~/Documents/summary.md", isChanged: true, why: nil),
				.init(text: "~/Movies/tour.mov", isChanged: false, why: "it was too big to copy"),
			],
			limits: ["It ran python3, which may have changed other files that Bol can’t name."])
		let many = UndoCheck(
			id: "a", problem: nil,
			items: (1...40).map {
				.init(
					text: "~/Pictures/IMG \($0).jpeg (moved back from ~/Pictures/IMG_\($0).jpg)", isChanged: false,
					why: nil)
			}, limits: [])
		let steps: [(String, (UndoModel) -> Void)] = [
			("checking", { _ in }),
			("deciding", { $0.checked(check) }),
			("many", { $0.checked(many) }),
			(
				"nothing",
				{ $0.checked(UndoCheck(id: "a", problem: "Everything is already as it was.", items: [], limits: [])) }
			),
			(
				"done",
				{
					$0.checked(check)
					$0.undo()
					$0.undone(
						UndoOutcome(
							id: "a", title: "Put back 3 files",
							text:
								"Put back:\n- ~/Documents/budget.txt\nCouldn’t be put back:\n- ~/Movies/tour.mov: it was too big to copy"
						))
				}
			),
		]
		for (name, act) in steps {
			let model = UndoModel()
			model.open(set)
			act(model)
			let controller = NSHostingController(rootView: UndoView(model: model).environment(\.colorScheme, .dark))
			let window = NSWindow(contentViewController: controller)
			window.styleMask = [.titled, .closable, .fullSizeContentView]
			window.titlebarAppearsTransparent = true
			window.appearance = NSAppearance(named: .darkAqua)
			window.orderFront(nil)
			RunLoop.current.run(until: Date().addingTimeInterval(0.5))
			if let view = window.contentView, let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) {
				view.cacheDisplay(in: view.bounds, to: rep)
				try? rep.representation(using: .png, properties: [:])?.write(
					to: URL(fileURLWithPath: directory).appendingPathComponent("undo-\(name).png"))
			}
			window.close()
		}
	}
}
