import Foundation

/// Whether to have Claude fix a dictation's grammar, and whether what came back can be trusted to be the same thing.
enum Polish {
	/// "Yes, thanks" has no grammar to fix, and would only wait.
	static func isWorthwhile(text: String) -> Bool {
		text.split(whereSeparator: \.isWhitespace).count >= 4 && text.count <= 4_000
	}

	/// Fixing grammar changes a few words. Much shorter or longer is something else: a summary, or an answer.
	static func isPlausible(polished: String, original: String) -> Bool {
		let count = Double(polished.split(whereSeparator: \.isWhitespace).count)
		let originalCount = Double(original.split(whereSeparator: \.isWhitespace).count)
		return count >= originalCount * 0.5 - 1 && count <= originalCount * 1.3 + 3
	}
}
