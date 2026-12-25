import AppKit
import ApplicationServices
import Carbon.HIToolbox
import ImageIO
import UniformTypeIdentifiers

/// Sees and operates the Mac for the brain: screenshots, pointer, keyboard, clipboard, apps.
///
/// Runs in the app because the app holds the Accessibility and Screen Recording grants. Actions
/// run one at a time on their own queue (they sleep between events); results come back on main.
final class ComputerControl {
	/// Called on main around a capture, so Bol's own voice bar can stay out of the picture.
	var onCapturing: ((Bool) -> Void)?
	/// Called on main around key presses Bol sends, so its own hotkeys (Esc, ⌘J) don't catch them.
	var onSendingKeys: ((Bool) -> Void)?

	private let queue = DispatchQueue(label: "bol.control", qos: .userInitiated)
	/// Main owns the live tokens. The serial worker keeps its original token even if a job reopens.
	private var sessions: [String?: Session] = [:]
	private var heldButton: Session?
	private var current = Session()
	private let sendEvent: (CGEvent) -> Void
	private let isTrusted: () -> Bool

	init(
		sendEvent: @escaping (CGEvent) -> Void = { $0.post(tap: .cghidEventTap) },
		isTrusted: @escaping () -> Bool = { AXIsProcessTrusted() }
	) {
		self.sendEvent = sendEvent
		self.isTrusted = isTrusted
	}

	private final class Session {
		var threadId: String?
		/// What the latest screenshot showed; click coordinates are relative to it.
		var mapping: ScreenMapping?
		/// The display chosen with `switch_display`, or nil to follow the frontmost window.
		var pinnedDisplayName: String?

		private let condition = NSCondition()
		private var isCancelled = false

		func cancel() {
			condition.lock()
			isCancelled = true
			condition.broadcast()
			condition.unlock()
		}

		/// Check and post under the same lock. Releases always run, even after cancellation.
		func check(_ work: () -> Void = {}) throws {
			condition.lock()
			defer { condition.unlock() }
			guard !isCancelled else { throw ControlError(message: "Stopped by the user.") }
			work()
		}

		func pause(seconds: TimeInterval) throws {
			let end = Date().addingTimeInterval(seconds)
			condition.lock()
			while !isCancelled, condition.wait(until: end) {}
			condition.unlock()
			try check()
		}
	}

	func perform(action: ControlAction, owner: ControlOwner, completion: @escaping (ControlResult) -> Void) {
		let session = sessions[owner.job] ?? Session()
		session.threadId = owner.threadId
		sessions[owner.job] = session
		queue.async {
			self.current = session
			var result: ControlResult
			do {
				result = try self.run(action: action)
			} catch let error as ControlError {
				result = ControlResult(text: error.message, isError: true)
			} catch {
				result = ControlResult(text: "\(error)", isError: true)
			}
			DispatchQueue.main.async { completion(result) }
		}
	}

	func cancel(job: String?) {
		guard let session = sessions.removeValue(forKey: job) else { return }
		session.cancel()
		if heldButton === session {
			heldButton = nil
			postMouse(type: .leftMouseUp, at: cursorLocation)
		}
	}

	func cancel(threadId: String) {
		for (job, session) in sessions where session.threadId == threadId { cancel(job: job) }
	}

	func cancelTasks() {
		for job in sessions.keys where job != nil { cancel(job: job) }
	}

	func cancel() {
		for job in sessions.keys { cancel(job: job) }
	}

	/// Give the worker time to release keys and modifiers on quit. Main must stay free for onMain.
	func cancelAndDrain(completion: @escaping () -> Void) {
		cancel()
		// AppKit enters a modal run loop for terminateLater. The deadline must also run in that mode.
		let timeout = Timer(timeInterval: 0.5, repeats: false) { _ in completion() }
		RunLoop.main.add(timeout, forMode: .common)
		queue.async {
			DispatchQueue.main.async {
				guard timeout.isValid else { return }
				timeout.invalidate()
				completion()
			}
		}
	}

	// MARK: Actions

	private func run(action: ControlAction) throws -> ControlResult {
		try current.check()
		switch action.name {
		case .screenshot:
			return try screenshot()
		case .zoom:
			return try zoom(region: action.region)
		case .leftClick:
			return try click(action: action, button: .left, count: 1, label: "Left-clicked")
		case .rightClick:
			return try click(action: action, button: .right, count: 1, label: "Right-clicked")
		case .middleClick:
			return try click(action: action, button: .center, count: 1, label: "Middle-clicked")
		case .doubleClick:
			return try click(action: action, button: .left, count: 2, label: "Double-clicked")
		case .tripleClick:
			return try click(action: action, button: .left, count: 3, label: "Triple-clicked")
		case .leftClickDrag:
			return try drag(action: action)
		case .leftMouseDown:
			try requireAccessibility()
			try onMain {
				guard self.heldButton == nil else { throw ControlError(message: "The left button is already held.") }
				try self.current.check {
					self.postMouse(type: .leftMouseDown, at: self.cursorLocation)
					self.heldButton = self.current
				}
			}
			return ControlResult(text: "Left button pressed and held.")
		case .leftMouseUp:
			try requireAccessibility()
			try onMain {
				try self.current.check {
					guard self.heldButton === self.current else { return }
					self.postMouse(type: .leftMouseUp, at: self.cursorLocation)
					self.heldButton = nil
				}
			}
			return ControlResult(text: "Left button released.")
		case .mouseMove:
			try requireAccessibility()
			let point = try screenPoint(coordinate: action.coordinate)
			let isDragging = try canMovePointer()
			try current.check { postMouse(type: isDragging ? .leftMouseDragged : .mouseMoved, at: point) }
			try current.pause(seconds: 0.08)
			return ControlResult(text: "Moved the pointer to \(describe(coordinate: action.coordinate)).")
		case .scroll:
			return try scroll(action: action)
		case .type:
			return try type(text: action.text)
		case .key:
			return try key(action: action)
		case .holdKey:
			return try holdKey(action: action)
		case .cursorPosition:
			let point = try currentMapping().imagePoint(screen: cursorLocation)
			return ControlResult(text: "The pointer is at (\(Int(point.x)), \(Int(point.y))).")
		case .openApplication:
			return try openApplication(name: action.app)
		case .readClipboard:
			let text = try onMain {
				try self.current.check()
				return NSPasteboard.general.string(forType: .string)
			}
			return ControlResult(text: text ?? "The clipboard has no text.")
		case .writeClipboard:
			guard let text = action.text else { throw ControlError(message: "write_clipboard needs text.") }
			try onMain {
				try self.current.check()
				NSPasteboard.general.clearContents()
				NSPasteboard.general.setString(text, forType: .string)
			}
			return ControlResult(text: "Copied \(text.count) characters to the clipboard.")
		case .wait:
			let seconds = min(max(action.duration ?? 1, 0), 30)
			try current.pause(seconds: seconds)
			return ControlResult(text: "Waited \(String(format: "%.1f", seconds)) seconds.")
		case .switchDisplay:
			return try switchDisplay(name: action.display)
		case .batch:
			return try batch(actions: action.actions)
		}
	}

	private func batch(actions: [ControlAction]?) throws -> ControlResult {
		guard let actions, !actions.isEmpty else { throw ControlError(message: "computer_batch needs actions.") }
		var combined = ControlResult(text: "")
		var lines: [String] = []
		for (index, action) in actions.enumerated() {
			do {
				let result = try run(action: action)
				lines.append("\(index + 1). \(result.text)")
				combined.imagePaths += result.imagePaths
			} catch let error as ControlError {
				// Like a person would: stop at the first thing that goes wrong.
				lines.append("\(index + 1). \(action.name.rawValue) failed: \(error.message)")
				lines.append("Stopped: the remaining \(actions.count - index - 1) action(s) were not run.")
				combined.isError = true
				break
			}
		}
		combined.text = lines.joined(separator: "\n")
		return combined
	}

	// MARK: Seeing

	private func screenshot() throws -> ControlResult {
		try requireScreenRecording()
		let display = targetDisplay()
		let planned = ScreenMapping(frame: display.frame, displayName: display.name)
		let image = try capture(rect: display.frame, maxEdge: max(planned.imageSize.width, planned.imageSize.height))
		// The scale that was actually produced, so clicks land exactly where the picture shows.
		let actual = ScreenMapping(
			frame: display.frame, scale: image.size.width / display.frame.width, displayName: display.name)
		current.mapping = actual
		var text = "Screenshot of \(display.name), \(Int(image.size.width))x\(Int(image.size.height)) pixels. "
		text += "Coordinates for clicks are pixels in this image."
		if let app = onMain({ NSWorkspace.shared.frontmostApplication?.localizedName }) {
			text += " Frontmost app: \(app)."
		}
		let others = displays().map(\.name).filter { $0 != display.name }
		if !others.isEmpty { text += " Other displays: \(others.joined(separator: ", "))." }
		return ControlResult(text: text, imagePaths: [image.path])
	}

	private func zoom(region: [Double]?) throws -> ControlResult {
		try requireScreenRecording()
		guard let region, region.count == 4 else {
			throw ControlError(message: "zoom needs region [x0, y0, x1, y1] in screenshot pixels.")
		}
		let mapping = try currentMapping()
		let a = mapping.screenPoint(imageX: min(region[0], region[2]), imageY: min(region[1], region[3]))
		let b = mapping.screenPoint(imageX: max(region[0], region[2]), imageY: max(region[1], region[3]))
		let rect = CGRect(x: a.x, y: a.y, width: max(b.x - a.x, 8), height: max(b.y - a.y, 8))
		let image = try capture(rect: rect, maxEdge: ScreenMapping.maxImageEdge)
		return ControlResult(
			text: "Zoomed view of that region. Click coordinates still refer to the full screenshot, not this image.",
			imagePaths: [image.path])
	}

	/// Captures a rectangle (global points) as a JPEG whose longer edge is at most `maxEdge` pixels.
	private func capture(rect: CGRect, maxEdge: CGFloat) throws -> (path: String, size: CGSize) {
		let directory = FileManager.default.temporaryDirectory
		let raw = directory.appendingPathComponent("bol-capture-\(UUID().uuidString).png")
		let output = directory.appendingPathComponent("bol-screen-\(UUID().uuidString).jpg")
		defer { try? FileManager.default.removeItem(at: raw) }

		try onMain {
			try self.current.check()
			self.onCapturing?(true)
		}
		defer { onMain { self.onCapturing?(false) } }
		try current.pause(seconds: 0.06)  // one frame, so the voice bar is gone from the next composite
		let process = Process()
		process.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
		let area = [rect.minX, rect.minY, rect.width, rect.height].map { String(Int($0.rounded())) }.joined(
			separator: ",")
		process.arguments = ["-x", "-t", "png", "-R", area, raw.path]
		try current.check()
		do {
			try process.run()
			process.waitUntilExit()
		} catch {
			throw ControlError(message: "Couldn't run screencapture: \(error.localizedDescription)")
		}

		try current.check()
		let options: [CFString: Any] = [
			kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: Int(maxEdge),
			kCGImageSourceCreateThumbnailWithTransform: true,
		]
		guard let source = CGImageSourceCreateWithURL(raw as CFURL, nil),
			let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
			let destination = CGImageDestinationCreateWithURL(
				output as CFURL, UTType.jpeg.identifier as CFString, 1, nil)
		else {
			throw ControlError(
				message: "The screenshot failed. Bol may need Screen Recording permission in System Settings.")
		}
		CGImageDestinationAddImage(
			destination, image, [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary)
		guard CGImageDestinationFinalize(destination) else {
			throw ControlError(message: "Couldn't save the screenshot.")
		}
		return (output.path, CGSize(width: image.width, height: image.height))
	}

	// MARK: Pointer

	/// A button held across tool calls belongs exclusively to the session that pressed it.
	private func canMovePointer() throws -> Bool {
		try onMain {
			guard let heldButton = self.heldButton else { return false }
			guard heldButton === self.current else { throw ControlError(message: "Another task holds the mouse.") }
			return true
		}
	}

	private func click(action: ControlAction, button: CGMouseButton, count: Int, label: String) throws -> ControlResult
	{
		try requireAccessibility()
		let point = try screenPoint(coordinate: action.coordinate)
		var held = KeyCombo(keyCode: nil, modifiers: [])
		if let text = action.text, !text.isEmpty {
			guard let combo = KeyCombo.parse(text: text), combo.keyCode == nil else {
				throw ControlError(
					message: "Click modifiers must be keys like shift, cmd, ctrl or alt, got \"\(text)\".")
			}
			held = combo
		}
		let (down, up): (CGEventType, CGEventType)
		switch button {
		case .left: (down, up) = (.leftMouseDown, .leftMouseUp)
		case .right: (down, up) = (.rightMouseDown, .rightMouseUp)
		case .center: (down, up) = (.otherMouseDown, .otherMouseUp)
		@unknown default: (down, up) = (.leftMouseDown, .leftMouseUp)
		}
		guard try !canMovePointer() else { throw ControlError(message: "Release the left button first.") }
		try current.check { postMouse(type: .mouseMoved, at: point) }
		try current.pause(seconds: 0.04)
		try withModifiers(held.modifiers) {
			for state in 1...count {
				try current.check {
					postMouse(type: down, at: point, button: button, clickState: state, flags: held.flags)
				}
				do {
					defer { postMouse(type: up, at: point, button: button, clickState: state, flags: held.flags) }
					try current.pause(seconds: 0.02)
				}
				try current.pause(seconds: 0.05)
			}
		}
		try current.pause(seconds: 0.12)
		return ControlResult(text: "\(label) at \(describe(coordinate: action.coordinate)).")
	}

	private func drag(action: ControlAction) throws -> ControlResult {
		try requireAccessibility()
		let end = try screenPoint(coordinate: action.coordinate)
		let start = try action.startCoordinate.map { try screenPoint(coordinate: $0) } ?? cursorLocation
		guard try !canMovePointer() else { throw ControlError(message: "Release the left button first.") }
		try current.check { postMouse(type: .mouseMoved, at: start) }
		try current.pause(seconds: 0.05)
		try current.check { postMouse(type: .leftMouseDown, at: start) }
		do {
			var point = start
			defer { postMouse(type: .leftMouseUp, at: point) }
			try current.pause(seconds: 0.08)
			let steps = 12
			for step in 1...steps {
				let t = CGFloat(step) / CGFloat(steps)
				try current.check {
					point = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
					postMouse(type: .leftMouseDragged, at: point)
				}
				try current.pause(seconds: 0.015)
			}
			try current.pause(seconds: 0.08)
		}
		try current.pause(seconds: 0.12)
		return ControlResult(text: "Dragged to \(describe(coordinate: action.coordinate)).")
	}

	private func scroll(action: ControlAction) throws -> ControlResult {
		try requireAccessibility()
		let point = try screenPoint(coordinate: action.coordinate)
		let amount = Int32(min(max(action.scrollAmount ?? 3, 1), 100))
		var vertical: Int32 = 0
		var horizontal: Int32 = 0
		switch action.scrollDirection {
		case "up": vertical = amount
		case "down": vertical = -amount
		case "left": horizontal = amount
		case "right": horizontal = -amount
		default: throw ControlError(message: "scroll_direction must be up, down, left or right.")
		}
		_ = try canMovePointer()
		try current.check { postMouse(type: .mouseMoved, at: point) }
		try current.pause(seconds: 0.04)
		// One wheel notch at a time, as a mouse would send them.
		for _ in 0..<Int(amount) {
			let event = CGEvent(
				scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: vertical.signum() * 3,
				wheel2: horizontal.signum() * 3, wheel3: 0)
			try current.check { if let event { sendEvent(event) } }
			try current.pause(seconds: 0.012)
		}
		try current.pause(seconds: 0.15)
		return ControlResult(
			text: "Scrolled \(action.scrollDirection ?? "") by \(amount) at \(describe(coordinate: action.coordinate))."
		)
	}

	private func postMouse(
		type: CGEventType, at point: CGPoint, button: CGMouseButton = .left, clickState: Int = 1,
		flags: CGEventFlags = []
	) {
		guard
			let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button)
		else { return }
		event.setIntegerValueField(.mouseEventClickState, value: Int64(clickState))
		event.flags = flags
		sendEvent(event)
	}

	/// The pointer's position in global screen points (origin top left).
	private var cursorLocation: CGPoint { CGEvent(source: nil)?.location ?? .zero }

	// MARK: Keyboard

	private func type(text: String?) throws -> ControlResult {
		try requireAccessibility()
		guard let text, !text.isEmpty else { throw ControlError(message: "type needs text.") }
		var pending = ""
		func flush() throws {
			guard !pending.isEmpty else { return }
			let units = Array(pending.utf16)
			// An event carries a short string; longer text goes out in pieces.
			for start in stride(from: 0, to: units.count, by: 16) {
				let chunk = Array(units[start..<min(start + 16, units.count)])
				try current.check {
					for isDown in [true, false] {
						let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: isDown)
						event?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
						if let event { sendEvent(event) }
					}
				}
				try current.pause(seconds: 0.008)
			}
			pending = ""
		}
		for character in text {
			switch character {
			case "\n", "\r\n":
				try flush()
				try tap(keyCode: CGKeyCode(kVK_Return), flags: [])
			case "\t":
				try flush()
				try tap(keyCode: CGKeyCode(kVK_Tab), flags: [])
			default:
				pending.append(character)
			}
		}
		try flush()
		try current.pause(seconds: 0.08)
		return ControlResult(text: "Typed \(text.count) characters.")
	}

	private func key(action: ControlAction) throws -> ControlResult {
		try requireAccessibility()
		let combo = try keyCombo(text: action.text)
		let times = min(max(action.repeat ?? 1, 1), 100)
		try onMain {
			try self.current.check()
			self.onSendingKeys?(true)
		}
		defer { onMain { self.onSendingKeys?(false) } }
		try withModifiers(combo.modifiers) {
			for _ in 0..<times {
				if let keyCode = combo.keyCode { try tap(keyCode: keyCode, flags: combo.flags) }
				try current.pause(seconds: 0.03)
			}
		}
		try current.pause(seconds: 0.1)
		return ControlResult(text: "Pressed \(action.text ?? "")\(times > 1 ? " \(times) times" : "").")
	}

	private func holdKey(action: ControlAction) throws -> ControlResult {
		try requireAccessibility()
		let combo = try keyCombo(text: action.text)
		let seconds = min(max(action.duration ?? 1, 0), 30)
		try onMain {
			try self.current.check()
			self.onSendingKeys?(true)
		}
		defer { onMain { self.onSendingKeys?(false) } }
		try withModifiers(combo.modifiers) {
			if let keyCode = combo.keyCode {
				try current.check { postKey(keyCode: keyCode, isDown: true, flags: combo.flags) }
				defer { postKey(keyCode: keyCode, isDown: false, flags: combo.flags) }
				try current.pause(seconds: seconds)
			} else {
				try current.pause(seconds: seconds)
			}
		}
		return ControlResult(text: "Held \(action.text ?? "") for \(String(format: "%.1f", seconds)) seconds.")
	}

	private func keyCombo(text: String?) throws -> KeyCombo {
		guard let text, let combo = KeyCombo.parse(text: text) else {
			throw ControlError(
				message:
					"Unknown key \"\(text ?? "")\". Use names like return, escape, tab, space, up, f5, cmd+a, ctrl+shift+tab."
			)
		}
		return combo
	}

	/// Modifier keys go down and up as real key events, so system shortcuts see them too.
	private func withModifiers(_ modifiers: [KeyCombo.Modifier], work: () throws -> Void) throws {
		var flags = CGEventFlags()
		var held: [KeyCombo.Modifier] = []
		defer {
			for modifier in held.reversed() { postKey(keyCode: modifier.keyCode, isDown: false, flags: []) }
		}
		for modifier in modifiers {
			flags.insert(modifier.flag)
			try current.check { postKey(keyCode: modifier.keyCode, isDown: true, flags: flags) }
			held.append(modifier)
			try current.pause(seconds: 0.01)
		}
		try work()
	}

	private func tap(keyCode: CGKeyCode, flags: CGEventFlags) throws {
		try current.check { postKey(keyCode: keyCode, isDown: true, flags: flags) }
		postKey(keyCode: keyCode, isDown: false, flags: flags)
	}

	private func postKey(keyCode: CGKeyCode, isDown: Bool, flags: CGEventFlags) {
		let event = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: isDown)
		event?.flags = flags
		if let event { sendEvent(event) }
	}

	// MARK: Apps and displays

	private func openApplication(name: String?) throws -> ControlResult {
		guard let name, !name.isEmpty else { throw ControlError(message: "open_application needs an app name.") }
		for flag in ["-a", "-b"] {  // by name, then by bundle identifier
			let process = Process()
			process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
			process.arguments = [flag, name]
			process.standardError = FileHandle.nullDevice
			try current.check()
			guard (try? process.run()) != nil else { continue }
			process.waitUntilExit()
			if process.terminationStatus == 0 {
				try current.pause(seconds: 0.6)  // time to come to the front
				return ControlResult(text: "Opened \(name).")
			}
		}
		throw ControlError(message: "Couldn't find an app called \"\(name)\".")
	}

	private func switchDisplay(name: String?) throws -> ControlResult {
		guard let name, !name.isEmpty else {
			throw ControlError(message: "switch_display needs a display name or \"auto\".")
		}
		if name.lowercased() == "auto" {
			current.pinnedDisplayName = nil
			current.mapping = nil
			return ControlResult(text: "Following the frontmost window's display again. Take a screenshot to see it.")
		}
		let all = displays()
		guard let match = all.first(where: { $0.name.lowercased() == name.lowercased() }) else {
			throw ControlError(
				message: "No display called \"\(name)\". Attached: \(all.map(\.name).joined(separator: ", ")).")
		}
		try current.check()
		current.pinnedDisplayName = match.name
		current.mapping = nil
		return ControlResult(text: "Switched to \(match.name). Take a screenshot to see it.")
	}

	/// Attached displays, with frames in global points (origin at the primary display's top left).
	private func displays() -> [(name: String, frame: CGRect)] {
		onMain {
			let primaryHeight = NSScreen.screens.first?.frame.height ?? 0
			return NSScreen.screens.map { screen in
				let frame = screen.frame
				return (
					screen.localizedName,
					CGRect(x: frame.minX, y: primaryHeight - frame.maxY, width: frame.width, height: frame.height)
				)
			}
		}
	}

	/// The pinned display, else the one showing the frontmost app's window, else the primary one.
	private func targetDisplay() -> (name: String, frame: CGRect) {
		let all = displays()
		if let pinnedDisplayName = current.pinnedDisplayName,
			let pinned = all.first(where: { $0.name == pinnedDisplayName })
		{
			return pinned
		}
		let fallback = all.first ?? ("Display", CGRect(x: 0, y: 0, width: 1440, height: 900))
		guard let pid = onMain({ NSWorkspace.shared.frontmostApplication?.processIdentifier }),
			let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
				as? [[CFString: Any]]
		else { return fallback }
		for window in windows {
			guard (window[kCGWindowOwnerPID] as? pid_t) == pid, (window[kCGWindowLayer] as? Int) == 0,
				let bounds = window[kCGWindowBounds] as? [String: Any],
				let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary)
			else { continue }
			let center = CGPoint(x: rect.midX, y: rect.midY)
			return all.first(where: { $0.frame.contains(center) }) ?? fallback
		}
		return fallback
	}

	/// Never reinterpret coordinates from a stopped session on whichever monitor is frontmost now.
	private func currentMapping() throws -> ScreenMapping {
		guard let mapping = current.mapping else {
			throw ControlError(message: "Take a new screenshot before using screen coordinates.")
		}
		return mapping
	}

	private func screenPoint(coordinate: [Double]?) throws -> CGPoint {
		guard let coordinate, coordinate.count == 2 else {
			throw ControlError(message: "This action needs coordinate [x, y] in screenshot pixels.")
		}
		return try currentMapping().screenPoint(imageX: coordinate[0], imageY: coordinate[1])
	}

	private func describe(coordinate: [Double]?) -> String {
		guard let coordinate, coordinate.count == 2 else { return "the pointer" }
		return "(\(Int(coordinate[0])), \(Int(coordinate[1])))"
	}

	// MARK: Permissions and helpers

	private func requireAccessibility() throws {
		guard isTrusted() else {
			throw ControlError(
				message: "Bol can't control the pointer or keyboard yet: it needs Accessibility permission. "
					+ "Tell the user to enable Bol in System Settings, Privacy & Security, Accessibility.")
		}
	}

	private func requireScreenRecording() throws {
		guard CGPreflightScreenCaptureAccess() else {
			throw ControlError(
				message: "Bol can't see the screen yet: it needs Screen Recording permission. "
					+ "Tell the user to enable Bol in System Settings, Privacy & Security, Screen & System Audio Recording."
			)
		}
	}

	/// AppKit state (screens, pasteboard, frontmost app) is read on the main thread.
	private func onMain<T>(_ work: () throws -> T) rethrows -> T {
		try Thread.isMainThread ? work() : DispatchQueue.main.sync(execute: work)
	}
}
