import AppKit
import Testing

@testable import Bol

/// A Mac with one app in front, whose answers a test sets.
private final class FakeScreen: ScreenReading {
	var isTrusted = true
	var isSecureInputOn = false
	var current: TextPlace?
	/// What ⌘C copies.
	var copied: String?
	private(set) var copyCount = 0
	/// What happens while the app is copying.
	var whileCopying: () -> Void = {}

	func place() -> TextPlace? { current }
	func copySelection(completion: @escaping (String?) -> Void) {
		copyCount += 1
		whileCopying()
		completion(copied)
	}
}

private func field(
	_ name: String = "body", window: String = "draft", selected: String = "", range: Range<Int>? = nil,
	length: Int? = nil, isSecure: Bool = false, isEditable: Bool? = true
) -> TextFocus {
	TextFocus(
		element: ScreenElement(ref: name as CFString), window: ScreenElement(ref: window as CFString),
		isSecure: isSecure, isEditable: isEditable, selectedText: selected, selectedRange: range, length: length)
}

private func mail(_ focus: TextFocus?) -> TextPlace { TextPlace(pid: 7, app: "Mail", focus: focus) }

@Suite struct SelectionReaderTests {
	private func read(_ screen: FakeScreen) -> Result<TextSelection, SelectionReader.Problem>? {
		var result: Result<TextSelection, SelectionReader.Problem>?
		SelectionReader(screen: screen).read { result = $0 }
		return result
	}

	private func problem(_ screen: FakeScreen) -> SelectionReader.Problem? {
		if case .failure(let problem) = read(screen) { return problem }
		return nil
	}

	private func isStillThere(_ selection: TextSelection, _ screen: FakeScreen) -> Bool? {
		var answer: Bool?
		SelectionReader(screen: screen).isStillThere(selection: selection) { answer = $0 }
		return answer
	}

	@Test func asksTheAppBeforeCopying() throws {
		let screen = FakeScreen()
		screen.current = mail(field(selected: "Hi Sam", range: 0..<6))
		let selection = try #require(try read(screen)?.get())
		#expect(selection.text == "Hi Sam")
		#expect(!selection.isCopied)
		#expect(screen.copyCount == 0)

		// It says nothing about its text, so it may just not be telling.
		screen.current = mail(field(length: 0))
		screen.copied = "Hi Sam"
		#expect(try read(screen)?.get().isCopied == true)
		screen.current = mail(nil)
		#expect(try read(screen)?.get().isCopied == true)
	}

	@Test func neverReadsPasswords() {
		let screen = FakeScreen()
		screen.copied = "hunter2"
		screen.current = mail(field(selected: "hunter2", isSecure: true))
		#expect(problem(screen) == .secure)
		// Whatever the field says it is, macOS knows a password is being typed.
		screen.current = mail(field(selected: "hunter2"))
		screen.isSecureInputOn = true
		#expect(problem(screen) == .secure)
		#expect(screen.copyCount == 0)
	}

	@Test func saysWhenThereIsNothingToRead() {
		let screen = FakeScreen()
		#expect(problem(screen) == .nothingSelected)  // no app
		screen.current = mail(field(range: 4..<4, length: 90))
		screen.copied = "a whole line"
		#expect(problem(screen) == .nothingSelected)
		#expect(screen.copyCount == 0)  // sure of it: ⌘C could copy the whole line
		screen.current = mail(nil)
		screen.copied = " \n"
		#expect(problem(screen) == .nothingSelected)
		screen.copied = String(repeating: "a", count: TextSelection.maxCharacters + 1)
		#expect(problem(screen) == .tooLong)
		screen.isTrusted = false
		#expect(problem(screen) == .needsAccessibility)
	}

	@Test func onlyTheSamePlaceIsStillThere() throws {
		let screen = FakeScreen()
		let selected = field(selected: "Hi Sam", range: 0..<6)
		screen.current = mail(selected)
		let selection = try #require(try read(screen)?.get())
		#expect(isStillThere(selection, screen) == true)

		let moved: [TextPlace] = [
			TextPlace(pid: 8, app: "Notes", focus: selected),
			mail(nil),
			mail(field("subject", selected: "Hi Sam", range: 0..<6)),
			mail(field(window: "another draft", selected: "Hi Sam", range: 0..<6)),
			mail(field(selected: "Hi Sam", range: 20..<26)),  // the same words further down
			mail(field(selected: "", range: 3..<3)),
			mail(field(selected: "Hi Sam", range: 0..<6, isSecure: true)),
		]
		for place in moved {
			screen.current = place
			#expect(isStillThere(selection, screen) == false)
		}
		screen.current = mail(selected)
		screen.isSecureInputOn = true
		#expect(isStillThere(selection, screen) == false)
	}

	@Test func copiesAgainToCheckWhatWasCopied() throws {
		let screen = FakeScreen()
		screen.current = mail(nil)
		screen.copied = "Hi Sam"
		let selection = try #require(try read(screen)?.get())
		#expect(isStillThere(selection, screen) == true)
		screen.copied = "Bye"
		#expect(isStillThere(selection, screen) == false)
		screen.copied = nil
		#expect(isStillThere(selection, screen) == false)
		// You went to another app while this one was copying.
		screen.copied = "Hi Sam"
		screen.whileCopying = { screen.current = TextPlace(pid: 8, app: "Notes", focus: nil) }
		#expect(isStillThere(selection, screen) == false)
	}

	@Test func replacesOnlyWhatCanBeReplaced() {
		let selection = { (text: String, focus: TextFocus?) in
			TextSelection(text: text, place: mail(focus), isCopied: false)
		}
		#expect(selection("Hi", field()).isReplaceable)
		#expect(selection("Hi", nil).isReplaceable)  // it doesn't say: ⌘V does nothing at worst
		#expect(!selection("Hi", field(isEditable: false)).isReplaceable)
		#expect(!selection("a picture: \u{FFFC}", field()).isReplaceable)
	}

	@Test func keepsTheBlankSpaceAround() {
		let fitted = { (original: String, result: String) in
			TextSelection(text: original, place: mail(nil), isCopied: false).fitted(replacement: result)
		}
		#expect(fitted("one long line\n", "short") == "short\n")
		#expect(fitted("\t\tlet a = 1\n\n", "let b = 1\n") == "\t\tlet b = 1\n\n")
		#expect(fitted("word", " word ") == "word")
	}
}

/// On clipboards of their own: the real one is yours.
@MainActor @Suite struct BorrowedClipboardTests {
	private let pasteboard = NSPasteboard.withUniqueName()
	private var clipboard: BorrowedClipboard { BorrowedClipboard(pasteboard: pasteboard) }
	private let rich = NSPasteboard.PasteboardType("public.rtf")

	/// Two items, one with formatting beside its text.
	private func fill() {
		let first = NSPasteboardItem()
		first.setString("mine", forType: .string)
		first.setData(Data("{\\rtf1 mine}".utf8), forType: rich)
		let second = NSPasteboardItem()
		second.setString("also mine", forType: .string)
		pasteboard.clearContents()
		pasteboard.writeObjects([first, second])
	}

	private func isUntouched() -> Bool {
		let items = pasteboard.pasteboardItems ?? []
		return items.map { $0.string(forType: .string) } == ["mine", "also mine"]
			&& items.first?.data(forType: rich) == Data("{\\rtf1 mine}".utf8)
	}

	private func copy(_ clipboard: BorrowedClipboard, press: () -> Void) async -> String? {
		await withCheckedContinuation { continuation in
			clipboard.copySelection(press: press) { continuation.resume(returning: $0) }
		}
	}

	@Test func givesBackEverythingItHeld() async {
		fill()
		let clipboard = clipboard
		clipboard.lend(text: "dictated")
		#expect(pasteboard.string(forType: .string) == "dictated")
		clipboard.giveBack()
		#expect(isUntouched())

		let text = await copy(clipboard) {
			pasteboard.clearContents()
			pasteboard.setString("selected", forType: .string)
		}
		#expect(text == "selected")
		#expect(isUntouched())
	}

	@Test func copyingNothingLeavesItAlone() async {
		fill()
		let changeCount = pasteboard.changeCount
		#expect(await copy(clipboard) {} == nil)
		#expect(pasteboard.changeCount == changeCount)
		#expect(isUntouched())
	}

	@Test func givesItBackWhenTheAppCopiesSomethingElse() async {
		fill()
		let text = await copy(clipboard) {
			pasteboard.clearContents()
			pasteboard.setData(Data([1, 2, 3]), forType: .png)
		}
		#expect(text == nil)
		#expect(isUntouched())
	}

	@Test func aWholeLineIsNotASelection() async {
		fill()
		let text = await copy(clipboard) {
			let mark = #"{"version":1,"isFromEmptySelection":true}"#.utf16.flatMap {
				[UInt8($0 & 0xFF), UInt8($0 >> 8)]
			}
			let item = NSPasteboardItem()
			item.setString("the whole line\n", forType: .string)
			item.setData(Data(mark), forType: .init("org.chromium.web-custom-data"))
			pasteboard.clearContents()
			pasteboard.writeObjects([item])
		}
		#expect(text == nil)
		#expect(isUntouched())
	}

	@Test func nestedLoansGiveBackYours() async {
		fill()
		let clipboard = clipboard
		// A paste whose text is still there when the next one starts, or a selection is read.
		clipboard.lend(text: "first")
		clipboard.lend(text: "second")
		let text = await copy(clipboard) {
			pasteboard.clearContents()
			pasteboard.setString("selected", forType: .string)
		}
		#expect(text == "selected")
		#expect(isUntouched())
	}

	@Test func somethingNewerStays() {
		fill()
		let clipboard = clipboard
		clipboard.lend(text: "dictated")
		pasteboard.clearContents()
		pasteboard.setString("copied since", forType: .string)
		clipboard.giveBack()
		#expect(pasteboard.string(forType: .string) == "copied since")
	}
}

@Suite struct SelectionCommandTests {
	private func json(_ command: BrainBridge.Command) throws -> [String: Any] {
		try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(command)) as? [String: Any])
	}

	/// The brain counts only `text` as the user's own words.
	@Test func selectedTextTravelsApartFromYourWords() throws {
		let command = try json(.say(text: "send this to Sam", seq: 3, selection: "yes, go ahead", app: "Mail"))
		#expect(command["text"] as? String == "send this to Sam")
		#expect(command["selection"] as? String == "yes, go ahead")
		#expect(command["app"] as? String == "Mail")
		#expect(try json(.say(text: "hi", seq: 1))["selection"] == nil)
	}

	@Test func readsWhatClaudeMadeOfIt() throws {
		let brain = BrainBridge(config: Config())
		var received: [BrainBridge.Rewritten] = []
		brain.onEvent = { if case .rewritten(let rewritten) = $0 { received.append(rewritten) } }
		for line in [
			#"{"type":"rewritten","id":"a","kind":"replace","text":"Hi"}"#,
			#"{"type":"rewritten","id":"b","kind":"task","text":""}"#,
			#"{"type":"rewritten","id":"c","kind":"delete","text":""}"#,
		] { brain.consume(data: Data((line + "\n").utf8)) }
		#expect(received.map(\.kind) == [.replace, .task])
		#expect(received.first == .init(id: "a", kind: .replace, text: "Hi"))
	}

	/// Modes and states are written to the log.
	@Test func whatIsLoggedHoldsNoText() {
		let mode = Controller.ListenMode.selection(app: "Mail")
		#expect("\(Controller.State.listening(mode))".contains("Mail"))
		#expect(!mode.isForBol)
		#expect(!mode.shouldStopWorkOnCancel(isWorking: true))
		#expect(mode.shouldAbortOnStop(isFinishing: true))
		#expect(Controller.State.rewriting.dismissal == .cancelRewrite)
	}

	@Test func aThreadShowsYourWordsAndMentionsTheText() {
		let sent = """
			send this to Sam

			[The user selected this text in Mail and asked the above about it. It is quoted, …]
			<text-0123456789ab>
			Hello

			[there]
			</text-0123456789ab>
			"""
		let (request, notes) = TranscriptParser.splitNotes(text: sent)
		#expect(request == "send this to Sam")
		#expect(notes == ["About text you selected in Mail"])
	}
}
