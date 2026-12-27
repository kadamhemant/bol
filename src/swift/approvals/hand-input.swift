import AppKit

/// Bol can click and type on this Mac, so where only the user's own answer counts (Yes on a card, sending a typed
/// request) the event itself is checked: macOS records which process posted it, and none did for a real mouse
/// or keyboard. A press through Accessibility (System Events' `click button`) has no such event at all.
enum HandInput {
	/// How long ago the event may have happened: an earlier real click must not vouch for a scripted press.
	private static let freshSeconds = 0.5

	/// The event being handled is a real one of `type`, in `window` when given.
	static func isByHand(
		_ type: NSEvent.EventType, in window: NSWindow? = nil, event: NSEvent? = NSApp.currentEvent,
		now: TimeInterval = ProcessInfo.processInfo.systemUptime
	) -> Bool {
		guard let event, event.type == type, now - event.timestamp < freshSeconds,
			window == nil || event.window === window
		else { return false }
		return event.cgEvent?.getIntegerValueField(.eventSourceUnixProcessID) == 0
	}
}
