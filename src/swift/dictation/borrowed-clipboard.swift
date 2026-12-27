import AppKit

/// The clipboard, used for a moment to move text in or out of the app in front. What it held is put back, unless
/// something newer was copied meanwhile. Main thread only.
final class BorrowedClipboard {
	static let general = BorrowedClipboard(pasteboard: board)
	/// The Mac's clipboard; a scripted test copy has one of its own, so it leaves yours alone.
	static let board: NSPasteboard = {
		#if BOL_DEV_HOOKS
			if UserDefaults.standard.bool(forKey: Constants.devHooksDefaultsKey) {
				return NSPasteboard(name: .init("com.agentbol.bol.test"))
			}
		#endif
		return .general
	}()

	private typealias Item = [NSPasteboard.PasteboardType: Data]
	/// Tells clipboard managers to skip what Bol puts there (nspasteboard.org convention).
	private static let transientType = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")
	/// How long an app gets to answer a ⌘C. One with nothing selected never does.
	private static let copySeconds = 0.6
	private static let pollSeconds = 0.015

	private let pasteboard: NSPasteboard
	/// What to put back, while the clipboard still is as Bol left it (`changeCount`).
	private var owed: (items: [Item], changeCount: Int)?

	init(pasteboard: NSPasteboard) { self.pasteboard = pasteboard }

	/// Puts `text` there until `giveBack()`.
	func lend(text: String) {
		let items = held()
		pasteboard.clearContents()
		let item = NSPasteboardItem()
		item.setString(text, forType: .string)
		item.setData(Data(), forType: Self.transientType)
		pasteboard.writeObjects([item])
		owed = (items, pasteboard.changeCount)
	}

	func giveBack() {
		guard let owed else { return }
		self.owed = nil
		// Something newer was copied: leave it.
		guard pasteboard.changeCount == owed.changeCount else { return }
		pasteboard.clearContents()
		guard !owed.items.isEmpty else { return }
		pasteboard.writeObjects(
			owed.items.map { types in
				let item = NSPasteboardItem()
				for (type, data) in types { item.setData(data, forType: type) }
				return item
			})
	}

	/// The text that `press` (⌘C) makes the app in front copy, or nil if it copies none. The clipboard is given back
	/// before this calls back.
	func copySelection(press: () -> Void, completion: @escaping (String?) -> Void) {
		let items = held()
		let changeCount = pasteboard.changeCount
		press()
		wait(past: changeCount, until: Date().addingTimeInterval(Self.copySeconds)) { [self] hasCopied in
			guard hasCopied else { return completion(nil) }
			let text = isWholeLineCopy ? nil : pasteboard.string(forType: .string)
			owed = (items, pasteboard.changeCount)
			giveBack()
			completion(text)
		}
	}

	private func wait(past changeCount: Int, until deadline: Date, completion: @escaping (Bool) -> Void) {
		// The text can come a moment after the clipboard was cleared for it.
		if pasteboard.changeCount != changeCount, pasteboard.string(forType: .string) != nil || Date() > deadline {
			return completion(true)
		}
		guard Date() <= deadline else { return completion(false) }
		DispatchQueue.main.asyncAfter(deadline: .now() + Self.pollSeconds) { [self] in
			wait(past: changeCount, until: deadline, completion: completion)
		}
	}

	/// VS Code copies the whole line when nothing is selected, and says so in its own data beside the text.
	private var isWholeLineCopy: Bool {
		let mark = Data("\"isFromEmptySelection\":true".utf16.flatMap { [UInt8($0 & 0xFF), UInt8($0 >> 8)] })
		let type = NSPasteboard.PasteboardType("org.chromium.web-custom-data")
		return pasteboard.data(forType: type)?.range(of: mark) != nil
	}

	/// What belongs on the clipboard: what's there, or what Bol still has to put back.
	private func held() -> [Item] {
		if let owed, owed.changeCount == pasteboard.changeCount { return owed.items }
		return (pasteboard.pasteboardItems ?? []).map { item in
			var types: Item = [:]
			for type in item.types { if let data = item.data(forType: type) { types[type] = data } }
			return types
		}
	}
}
