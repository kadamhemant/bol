import CoreFoundation
import Foundation

/// Text you selected in an app, and where it was: the result only goes back to exactly that place.
struct TextSelection {
	let text: String
	let place: TextPlace
	/// The app didn't say what's selected, so it was read with ⌘C.
	let isCopied: Bool

	/// More than this takes Claude too long to write out again.
	static let maxCharacters = 20_000

	/// Whether putting text there would replace the selection, and nothing you can't get back as text.
	var isReplaceable: Bool { place.focus?.isEditable != false && !text.contains(Self.attachment) }

	/// What an app puts in the text for a picture or a file.
	private static let attachment = "\u{FFFC}"

	/// The result with the blank space around the original, which Claude leaves out: a selected line keeps its line
	/// break, and indented code its indent.
	func fitted(replacement: String) -> String {
		let isBlank: (Character) -> Bool = { $0.isWhitespace }
		let words = replacement.trimmingCharacters(in: .whitespacesAndNewlines)
		return String(text.prefix(while: isBlank)) + words + String(text.reversed().prefix(while: isBlank).reversed())
	}
}

/// The app, window and field that has the keyboard.
struct TextPlace: Equatable {
	let pid: pid_t
	/// The app's name, for Claude to match the tone and for the voice bar.
	let app: String?
	/// nil when the app doesn't tell.
	let focus: TextFocus?

	/// The same field, whatever is selected in it now.
	func isSame(as other: TextPlace) -> Bool {
		pid == other.pid && focus?.element == other.focus?.element && focus?.window == other.focus?.window
	}
}

/// What an app says about the field with the keyboard.
struct TextFocus: Equatable {
	let element: ScreenElement
	let window: ScreenElement?
	var isSecure = false
	/// nil when it can't be told.
	var isEditable: Bool?
	var selectedText = ""
	var selectedRange: Range<Int>?
	/// How much text it holds; nil when the app doesn't say.
	var length: Int?

	/// The app is sure that nothing is selected. One that says so about a field it calls empty may just not be telling.
	var isSurelyUnselected: Bool { selectedText.isEmpty && selectedRange?.isEmpty == true && (length ?? 0) > 0 }
}

/// Something on screen, compared the way Accessibility does.
struct ScreenElement: Equatable {
	let ref: CFTypeRef
	static func == (a: ScreenElement, b: ScreenElement) -> Bool { CFEqual(a.ref, b.ref) }
}
