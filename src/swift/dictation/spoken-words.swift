import Foundation

/// Names and terms you want spelled right. Speech to text gets them as a hint, newest first.
enum SpokenWords {
	static let maxCharacters = 40
	static let maxCount = 300
	/// Claude reads about this many characters of them.
	static let hintCharacters = 1000

	/// The word as it's kept, or nil when it can't be one. They go into a request's header, so nothing that could end
	/// a line or start another entry.
	static func validated(word: String) -> String? {
		let word = word.precomposedStringWithCanonicalMapping.split(whereSeparator: \.isWhitespace)
			.joined(separator: " ").trimmingCharacters(in: CharacterSet(charactersIn: " .,;:!?\"“”"))
		let isAllowed: (Unicode.Scalar) -> Bool = {
			$0.properties.isAlphabetic || $0.properties.numericType != nil
				|| $0.properties.generalCategory
					== .nonspacingMark
				|| $0.properties.generalCategory == .spacingMark
				|| " '’-.&+#/".unicodeScalars
					.contains($0)
		}
		guard word.count >= 2, word.count <= maxCharacters, word.contains(where: \.isLetter),
			word.unicodeScalars.allSatisfy(isAllowed)
		else { return nil }
		return word
	}

	/// `words` with `word` as the newest; one that's already there moves up with its new spelling.
	static func adding(word: String, to words: [String]) -> [String] {
		guard let word = validated(word: word) else { return words }
		return Array(([word] + words.filter { $0.caseInsensitiveCompare(word) != .orderedSame }).prefix(maxCount))
	}

	/// What speech to text is told to expect: Bol's own terms, then yours, newest first, as many as fit.
	static func hint(words: [String], separator: String, isASCIIOnly: Bool) -> String {
		var hint = Constants.speechKeyterms.joined(separator: separator)
		var seen = Set(Constants.speechKeyterms.map { $0.lowercased() })
		for word in words {
			// The file they're kept in can be edited by hand.
			guard let valid = validated(word: word), let term = isASCIIOnly ? ascii(word: valid) : valid,
				seen.insert(term.lowercased()).inserted
			else { continue }
			guard hint.count + separator.count + term.count <= hintCharacters else { break }
			hint += separator + term
		}
		return hint
	}

	/// A header can't carry "José" or "प्रियंका", so it says "Jose" and "priyanka".
	private static func ascii(word: String) -> String? {
		let latin = word.replacingOccurrences(of: "’", with: "'")
			.applyingTransform(StringTransform("Any-Latin; Latin-ASCII"), reverse: false)
		return latin.flatMap { $0.allSatisfy(\.isASCII) ? validated(word: $0) : nil }
	}

	/// "Priyanka is spelled P R I Y A N K A" → "Priyanka". nil for anything else, such as "this is spelled wrong".
	static func spelled(in text: String) -> String? {
		let pattern =
			#"^\s*(?:the (?:name|word) )?(?<name>[^.?!,:]{1,40}?),?\s+(?:is|it's|that's|gets) (?:spelled|spelt)(?: as)?[:,]?\s+(?<letters>.+?)[.!]?\s*$"#
		guard let regex = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive),
			let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
			let nameRange = Range(match.range(withName: "name"), in: text),
			let lettersRange = Range(match.range(withName: "letters"), in: text),
			let letters = letters(spoken: String(text[lettersRange]))
		else { return nil }
		let name = text[nameRange].trimmingCharacters(in: CharacterSet(charactersIn: " \"“”"))
		return validated(word: cased(letters: letters, like: name))
	}

	/// The letters one by one ("P R I", "P-R-I", "P, R, I", "double L", "space") or already put together ("PRIYANKA").
	private static func letters(spoken: String) -> String? {
		let tokens = spoken.split { " ,-–.".contains($0) }.map(String.init)
		if tokens.count == 1, let word = tokens.first, word.count >= 2, word.allSatisfy(\.isUppercase) { return word }
		var letters = ""
		var isDouble = false
		for token in tokens {
			let word = token.lowercased()
			if token.count == 1, let letter = token.first, letter.isLetter || letter.isNumber {
				letters += String(repeating: letter, count: isDouble ? 2 : 1)
				isDouble = false
				continue
			}
			guard !isDouble else { return nil }
			switch word {
			case "double": isDouble = true
			case "space": letters += " "
			case "hyphen", "dash": letters += "-"
			case "apostrophe": letters += "'"
			case "capital", "and": continue
			default: return nil
			}
		}
		return !isDouble && letters.filter(\.isLetter).count >= 2 ? letters : nil
	}

	/// Letters come back in capitals or not; the name as it was heard says which are.
	private static func cased(letters: String, like name: String) -> String {
		let plain: (String) -> String = { $0.lowercased().filter { $0.isLetter || $0.isNumber } }
		if plain(letters) == plain(name), name.contains(where: \.isUppercase) { return name }
		if name.count <= 5, name.contains(where: \.isLetter), name == name.uppercased() { return letters.uppercased() }
		var isStart = true
		return letters.lowercased().map { letter in
			defer { isStart = letter == " " || letter == "-" }
			return isStart ? letter.uppercased() : String(letter)
		}.joined()
	}
}
