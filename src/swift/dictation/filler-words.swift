import Foundation
import NaturalLanguage

/// Takes "um" and "uh" out of what you dictated. Only sounds that aren't words: "like", "well" and "you know" stay,
/// and so does an um that means something ("um 5 Uhr", "uh-huh", "Mr. Um", "the word um").
enum FillerWords {
	/// Drawn out as you say them: "umm", "uhh", "uhm", "erm". Not "er" or "hmm", which people mean.
	private static let filler = regex(
		#"(?<![\p{L}\p{N}\-'’"“‘./@_#])(?:u+m+|u+h+m*|e+rm+)(?![\p{L}\p{N}\-'’"”@/_]|\.[\p{L}\p{N}])"#)
	/// "uh oh", "uh huh", "uh uh".
	private static let answer = regex(#"^\s+(?:oh|huh|uh)\b"#)
	/// The um itself is what's being talked about.
	private static let mention = regex(#"\b(?:words?|says?|said|saying)\s+$"#)
	/// After one of these no comma belongs before the next word, so the pause's commas go too.
	private static let leading = regex(
		#"\b(?:i|we|you|he|she|it|they|the|a|an|to|of|and|but|or|is|are|was|were|in|on|at|for|with|from|my|your|his|her|its|our|their|this|that|i'm|i’m)$"#
	)
	/// "um" is a word there: "at" or "around" in German, "a" in Portuguese and Galician, "about" in Icelandic.
	private static let languagesWithUm: [NLLanguage] = [.german, .portuguese, .icelandic]

	static func removed(from text: String) -> String {
		var result = text
		var searchStart = result.startIndex
		var umAsAWord: Double?
		while let range = match(filler, in: result, from: searchStart) {
			let word = result[range].lowercased()
			let isWord: () -> Bool = {
				guard word.hasPrefix("um") else { return false }
				if umAsAWord == nil { umAsAWord = chanceOfUmAsAWord(text: text) }
				// A comma after it is a pause, and no language puts one after its um: "Um, no."
				return umAsAWord ?? 0 >= (result[range.upperBound...].hasPrefix(",") ? 0.5 : 0.2)
			}
			if isMeant(range: range, in: result) || isWord() {
				searchStart = range.upperBound
				continue
			}
			let offset = result.distance(from: result.startIndex, to: range.lowerBound)
			result = cut(range: range, from: result)
			// What came before stays as it is, but the cut may have joined two fillers.
			searchStart =
				result.index(result.startIndex, offsetBy: max(0, offset - 2), limitedBy: result.endIndex)
				?? result.endIndex
		}
		// Nothing but fillers: you may have meant that.
		return result.contains(where: { $0.isLetter || $0.isNumber }) ? result : text
	}

	private static func isMeant(range: Range<String.Index>, in text: String) -> Bool {
		let word = text[range]
		let before = String(text[..<range.lowerBound])
		let after = String(text[range.upperBound...])
		// The second "uh" of "uh uh" too: the first would be gone by now if it were a filler.
		if word.lowercased() == "uh", matches(answer, in: after) || before.lowercased().hasSuffix("uh ") { return true }
		if matches(mention, in: before.lowercased()) { return true }
		let isAllCapitals = word.allSatisfy(\.isUppercase)
		// "UM" is a university, unless everything is in capitals.
		if isAllCapitals, text.contains(where: \.isLowercase) { return true }
		// A capital in the middle of a sentence, or before another name: "Mr. Um", "Um Hong-gil".
		guard word.first?.isUppercase == true, !isAllCapitals else { return false }
		if !isSentenceStart(before: before) || before.hasSuffix("Mr. ") || before.hasSuffix("Ms. ") { return true }
		let next = after.drop(while: { $0 == " " })
		return next.first?.isUppercase == true && next.dropFirst().first?.isLowercase == true
	}

	private static func isSentenceStart(before: String) -> Bool {
		guard let last = before.last(where: { !$0.isWhitespace }) else { return true }
		return ".!?…:".contains(last) || before.last?.isNewline == true
	}

	/// Takes the word out with the commas and spaces its pause left behind, and starts the sentence with a capital
	/// again if it did.
	private static func cut(range: Range<String.Index>, from text: String) -> String {
		var before = String(text[..<range.lowerBound])
		var after = String(text[range.upperBound...])
		let isStart = isSentenceStart(before: before)
		let isCapital = text[range].first?.isUppercase == true

		let gap = String(before.reversed().prefix(while: { $0.isWhitespace }).reversed())
		before.removeLast(gap.count)
		let hadComma = before.hasSuffix(",")
		after = String(after.drop(while: { $0 == " " }))
		let hasComma = after.hasPrefix(",")
		if hasComma { after = String(after.dropFirst().drop(while: { $0 == " " })) }

		if isStart {
			// "Um. Okay." loses its full stop too.
			while let first = after.first, ".,!?…".contains(first) || first == " " { after.removeFirst() }
			if isCapital, let first = after.first { after = first.uppercased() + after.dropFirst() }
			return before + (after.isEmpty ? "" : gap) + after
		}
		if hadComma { before.removeLast() }
		if let first = after.first, ".!?;:)…".contains(first) || first.isNewline { return before + after }
		if after.isEmpty { return before }
		let needsComma = (hadComma || hasComma) && !matches(leading, in: before.lowercased())
		return before + (needsComma ? "," : "") + (gap.isEmpty ? " " : gap) + after
	}

	/// How likely it is that the text is in a language with a word "um".
	private static func chanceOfUmAsAWord(text: String) -> Double {
		// Without the ums, which make short English look like Portuguese.
		let range = NSRange(text.startIndex..., in: text)
		let recognizer = NLLanguageRecognizer()
		recognizer.processString(filler.stringByReplacingMatches(in: text, range: range, withTemplate: ""))
		let guesses = recognizer.languageHypotheses(withMaximum: 6)
		return languagesWithUm.reduce(0) { $0 + (guesses[$1] ?? 0) }
	}

	// MARK: Patterns

	private static func regex(_ pattern: String) -> NSRegularExpression {
		do {
			return try NSRegularExpression(pattern: pattern, options: .caseInsensitive)
		} catch {
			fatalError("bad pattern: \(pattern)")
		}
	}

	private static func matches(_ regex: NSRegularExpression, in text: String) -> Bool {
		regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
	}

	private static func match(_ regex: NSRegularExpression, in text: String, from start: String.Index) -> Range<
		String.Index
	>? {
		let range = NSRange(start..., in: text)
		// It has to see what stands before `start`.
		return regex.firstMatch(in: text, options: .withTransparentBounds, range: range)
			.flatMap { Range($0.range, in: text) }
	}
}
