import AppKit
import ApplicationServices
import Carbon.HIToolbox

/// Puts dictated text where you're typing: through the clipboard and ⌘V, then puts
/// back what the clipboard held. Main thread only.
enum Paster {
	/// Long enough for the app in front to read the clipboard before it's restored.
	private static let restoreSeconds = 0.6

	/// Pastes `text` into the app in front. Without Accessibility Bol can't press ⌘V, so the text is
	/// left on the clipboard and this returns false.
	static func paste(text: String) -> Bool {
		guard AXIsProcessTrusted() else {
			copy(text: text)
			return false
		}
		let clipboard = BorrowedClipboard.general
		clipboard.lend(text: text)
		press(character: "v")
		pasteCount += 1
		let current = pasteCount
		DispatchQueue.main.asyncAfter(deadline: .now() + restoreSeconds) {
			// A later paste gives it back once the app has read that one.
			if current == pasteCount { clipboard.giveBack() }
		}
		return true
	}

	private static var pasteCount = 0

	/// Puts text on the clipboard, for when it couldn't be pasted.
	static func copy(text: String) {
		BorrowedClipboard.board.clearContents()
		BorrowedClipboard.board.setString(text, forType: .string)
	}

	/// ⌘ and the key for `character`, with only Command set, so a dictation key or shortcut still held doesn't turn it
	/// into another one.
	static func press(character: String) {
		let source = CGEventSource(stateID: .combinedSessionState)
		let key = keyCode(character: character) ?? CGKeyCode(character == "c" ? kVK_ANSI_C : kVK_ANSI_V)
		for isDown in [true, false] {
			let event = CGEvent(keyboardEventSource: source, virtualKey: key, keyDown: isDown)
			event?.flags = .maskCommand
			event?.post(tap: .cghidEventTap)
		}
	}

	/// The key that types `character` on the current keyboard layout (Dvorak's V isn't QWERTY's).
	private static func keyCode(character: String) -> CGKeyCode? {
		guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
			let pointer = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData)
		else { return nil }
		let layoutData = Unmanaged<CFData>.fromOpaque(pointer).takeUnretainedValue() as Data
		return layoutData.withUnsafeBytes { raw -> CGKeyCode? in
			guard let layout = raw.baseAddress?.assumingMemoryBound(to: UCKeyboardLayout.self) else { return nil }
			for code in 0..<128 {
				var deadKeys: UInt32 = 0
				var length = 0
				var chars = [UniChar](repeating: 0, count: 4)
				let status = UCKeyTranslate(
					layout, UInt16(code), UInt16(kUCKeyActionDisplay), 0, UInt32(LMGetKbdType()),
					OptionBits(kUCKeyTranslateNoDeadKeysBit), &deadKeys, chars.count, &length, &chars)
				if status == noErr, length > 0, String(utf16CodeUnits: chars, count: length) == character {
					return CGKeyCode(code)
				}
			}
			return nil
		}
	}
}
