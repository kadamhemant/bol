import AppKit

/// A running task's line in the menu: its name, a small bar, and "3 of 5".
enum MenuProgress {
	private static let barSize = NSSize(width: 52, height: 5)

	static func title(name: String, steps: TaskSteps) -> NSAttributedString {
		let font = NSFont.menuFont(ofSize: 0)
		let title = NSMutableAttributedString(string: name + "   ", attributes: [.font: font])
		let bar = NSTextAttachment()
		bar.image = barImage(fraction: steps.fraction)
		bar.bounds = NSRect(
			x: 0, y: (font.capHeight - barSize.height) / 2, width: barSize.width, height: barSize.height)
		title.append(NSAttributedString(attachment: bar))
		let digits = NSFont.monospacedDigitSystemFont(ofSize: font.pointSize - 1, weight: .regular)
		title.append(NSAttributedString(string: "  " + steps.label, attributes: [.font: digits]))
		return title
	}

	/// Drawn when shown, so it follows light and dark mode.
	private static func barImage(fraction: Double) -> NSImage {
		NSImage(size: barSize, flipped: false) { rect in
			let radius = rect.height / 2
			NSColor.labelColor.withAlphaComponent(0.18).setFill()
			NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).fill()
			var filled = rect
			filled.size.width = max(rect.height, rect.width * fraction)
			NSColor.labelColor.withAlphaComponent(0.75).setFill()
			NSBezierPath(roundedRect: filled, xRadius: radius, yRadius: radius).fill()
			return true
		}
	}
}
