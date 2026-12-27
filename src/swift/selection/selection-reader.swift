import AppKit
import ApplicationServices
import Carbon.HIToolbox

/// Reads what you've selected in the app in front, and later checks that it's still there. Asks the app through
/// Accessibility; one that doesn't answer gets a ⌘C, and the clipboard is given back. Main thread only.
final class SelectionReader {
	enum Problem: Error, Equatable {
		case needsAccessibility
		/// A password field, or an app that keeps the keyboard to itself.
		case secure
		case nothingSelected
		case tooLong
	}

	private let screen: ScreenReading
	/// One at a time: a newer read replaces an older one that's still waiting for its ⌘C.
	private var attempt = 0

	init(screen: ScreenReading = SystemScreen()) { self.screen = screen }

	func read(completion: @escaping (Result<TextSelection, Problem>) -> Void) {
		attempt += 1
		guard screen.isTrusted else { return completion(.failure(.needsAccessibility)) }
		guard !screen.isSecureInputOn else { return completion(.failure(.secure)) }
		guard let place = screen.place() else { return completion(.failure(.nothingSelected)) }
		if place.focus?.isSecure == true { return completion(.failure(.secure)) }
		if let text = place.focus?.selectedText, !text.isEmpty {
			return completion(Self.selection(text: text, place: place, isCopied: false))
		}
		if place.focus?.isSurelyUnselected == true { return completion(.failure(.nothingSelected)) }
		copy { completion(Self.selection(text: $0 ?? "", place: place, isCopied: true)) }
	}

	/// Whether the same text is still selected in the same field of the same app.
	func isStillThere(selection: TextSelection, completion: @escaping (Bool) -> Void) {
		attempt += 1
		guard isSamePlace(selection: selection), let now = screen.place() else { return completion(false) }
		guard selection.isCopied else {
			return completion(
				now.focus?.selectedText == selection.text
					&& now.focus?.selectedRange == selection.place.focus?.selectedRange)
		}
		copy { [weak self] text in
			// You may have moved on while the app was copying.
			completion(text == selection.text && self?.isSamePlace(selection: selection) == true)
		}
	}

	private func isSamePlace(selection: TextSelection) -> Bool {
		guard screen.isTrusted, !screen.isSecureInputOn, let now = screen.place() else { return false }
		return now.focus?.isSecure != true && now.isSame(as: selection.place)
	}

	private func copy(completion: @escaping (String?) -> Void) {
		let current = attempt
		screen.copySelection { [weak self] text in
			guard let self, self.attempt == current else { return }
			completion(text)
		}
	}

	private static func selection(text: String, place: TextPlace, isCopied: Bool) -> Result<TextSelection, Problem> {
		guard text.contains(where: { !$0.isWhitespace }) else { return .failure(.nothingSelected) }
		guard text.count <= TextSelection.maxCharacters else { return .failure(.tooLong) }
		return .success(TextSelection(text: text, place: place, isCopied: isCopied))
	}
}

/// What the reader needs from macOS; tests stand in for it.
protocol ScreenReading {
	/// Bol may use Accessibility.
	var isTrusted: Bool { get }
	/// macOS says a password is being typed somewhere.
	var isSecureInputOn: Bool { get }
	func place() -> TextPlace?
	/// What ⌘C copies, or nil. The clipboard holds what it held before when this calls back.
	func copySelection(completion: @escaping (String?) -> Void)
}

/// The Mac itself.
struct SystemScreen: ScreenReading {
	/// An app that hangs must not hang Bol.
	private static let answerSeconds: Float = 0.3

	var isTrusted: Bool { AXIsProcessTrusted() }
	var isSecureInputOn: Bool { IsSecureEventInputEnabled() }

	func place() -> TextPlace? {
		guard let app = NSWorkspace.shared.frontmostApplication else { return nil }
		let pid = app.processIdentifier
		// Bol can't ask itself while it's waiting for the answer.
		let focus = pid == getpid() ? nil : Self.focus(pid: pid)
		return TextPlace(pid: pid, app: app.localizedName, focus: focus)
	}

	func copySelection(completion: @escaping (String?) -> Void) {
		BorrowedClipboard.general.copySelection(press: { Paster.press(character: "c") }, completion: completion)
	}

	private static func focus(pid: pid_t) -> TextFocus? {
		let app = AXUIElementCreateApplication(pid)
		AXUIElementSetMessagingTimeout(app, answerSeconds)
		guard let element = element(of: app, attribute: kAXFocusedUIElementAttribute) else { return nil }
		AXUIElementSetMessagingTimeout(element, answerSeconds)
		var focus = TextFocus(
			element: ScreenElement(ref: element),
			window: self.element(of: app, attribute: kAXFocusedWindowAttribute).map { ScreenElement(ref: $0) })
		focus.isSecure = value(of: element, attribute: kAXSubroleAttribute) as? String == kAXSecureTextFieldSubrole
		guard !focus.isSecure else { return focus }  // nothing in it is read
		let role = value(of: element, attribute: kAXRoleAttribute) as? String
		focus.isEditable = role.map { role in
			var isSettable = DarwinBoolean(false)
			AXUIElementIsAttributeSettable(element, kAXSelectedTextAttribute as CFString, &isSettable)
			// Editable web fields say they're a text field or area, but not that their selection can be set.
			return isSettable.boolValue || isValueSettable(element: element, role: role)
		}
		focus.selectedText = value(of: element, attribute: kAXSelectedTextAttribute) as? String ?? ""
		focus.length = value(of: element, attribute: kAXNumberOfCharactersAttribute) as? Int
		if let range = value(of: element, attribute: kAXSelectedTextRangeAttribute),
			CFGetTypeID(range) == AXValueGetTypeID()
		{
			var selected = CFRange()
			if AXValueGetValue(range as! AXValue, .cfRange, &selected), selected.location >= 0, selected.length >= 0 {
				focus.selectedRange = selected.location..<(selected.location + selected.length)
			}
		}
		return focus
	}

	private static func isValueSettable(element: AXUIElement, role: String) -> Bool {
		guard [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole].contains(role) else { return false }
		var isSettable = DarwinBoolean(false)
		AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &isSettable)
		return isSettable.boolValue
	}

	private static func value(of element: AXUIElement, attribute: String) -> CFTypeRef? {
		var value: CFTypeRef?
		guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
		return value
	}

	private static func element(of element: AXUIElement, attribute: String) -> AXUIElement? {
		guard let value = value(of: element, attribute: attribute), CFGetTypeID(value) == AXUIElementGetTypeID()
		else { return nil }
		return (value as! AXUIElement)
	}
}
