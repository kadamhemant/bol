import Foundation
import Testing

@testable import Bol

@Suite struct FillerWordsTests {
	/// What was heard, and what should be pasted.
	@Test(arguments: [
		("Um, I think we should go.", "I think we should go."),
		("um I think we should go", "I think we should go"),
		("Um, we should go.", "We should go."),
		("So, um, we went home.", "So, we went home."),
		("I, um, think so.", "I think so."),
		("Send the, uh, report to Sam.", "Send the report to Sam."),
		("We need milk, um, eggs and bread.", "We need milk, eggs and bread."),
		("Let's meet at, uhh, three.", "Let's meet at three."),
		("I think so, um.", "I think so."),
		("Really? Um. Okay then.", "Really? Okay then."),
		("Um, uh, erm, hello there.", "Hello there."),
		("That's fine. Um, call me at 5.", "That's fine. Call me at 5."),
		("first line\nuh second line", "first line\nsecond line"),
		("Is it, um, ready?", "Is it ready?"),
		("Um, Sarah called.", "Sarah called."),
		("main um kal aaunga", "main kal aaunga"), ("Um, no.", "No."), ("okay um yes", "okay yes"),
	]) func takesOutFillers(heard: String, pasted: String) {
		#expect(FillerWords.removed(from: heard) == pasted)
	}

	/// Real words, and sounds that mean something.
	@Test(arguments: [
		"I like it, you know, well enough.",
		"Uh-huh, that works.", "Uh oh, it broke.", "uh huh", "Uh uh, no way.",
		"Hmm, not sure.", "Ah, I see.", "Oh, nice.", "Er kommt morgen.",
		"Take him to the ER now.", "She studies at UM in Ann Arbor.",
		"Mr. Um will join us.", "Ask Um about it.", "Um Hong-gil climbed it.",
		"He typed the word um twice.", "Don't say “um” so often.", "Don't say \"uh\" so often.",
		"The umbrella is in the museum.", "Write to um@example.com or see um.edu.", "Open /um/index.html.",
		"Wir treffen uns um 5 Uhr vor dem Bahnhof.", "Er ist um die Ecke gegangen.",
		"Um 5 Uhr", "Ich gehe früh, um den Zug zu bekommen.", "Mais um.", "Quero um café.",
		"Eu tenho um carro e um cachorro em casa.",
		"um", "Uh.", "Hello there.", "", "फिर मिलते हैं।",
	]) func leavesRealWords(text: String) {
		#expect(FillerWords.removed(from: text) == text)
	}

	/// Every word that isn't a filler is still there, in order.
	@Test func losesNothingElse() {
		let text = "Um, tell Sam, uh, not to, um, sell the 300 shares before, erm, Friday, um, and call me."
		let words = { (text: String) in
			text.lowercased().components(separatedBy: CharacterSet.alphanumerics.inverted).filter { !$0.isEmpty }
		}
		let fillers: Set = ["um", "uh", "erm"]
		#expect(words(FillerWords.removed(from: text)) == words(text).filter { !fillers.contains($0) })
	}

	@Test func takesNoTime() {
		let text = String(repeating: "Um, I think, uh, we should send the report to Sam on Friday. ", count: 20)
		_ = FillerWords.removed(from: "um")  // the language guesser loads once
		let start = ContinuousClock.now
		let result = FillerWords.removed(from: text)
		#expect(ContinuousClock.now - start < .milliseconds(250))
		#expect(!result.lowercased().contains("um"))
	}
}

@Suite struct SpokenWordsTests {
	@Test func keepsOnlyWhatCanGoInAHeader() {
		#expect(SpokenWords.validated(word: "  Priyanka  Chopra, ") == "Priyanka Chopra")
		for word in ["José", "प्रियंका", "O'Brien", "C++", "GPT-5", "AT&T", "Q3"] {
			#expect(SpokenWords.validated(word: word) == word)
		}
		for word in [
			"", "a", "42", "one,two", "a: b", "x\u{0}y", "a\u{202E}b", "a;b", String(repeating: "a", count: 41),
		] {
			#expect(SpokenWords.validated(word: word) == nil)
		}
		// A line break becomes a space, so it can't start another header.
		#expect(SpokenWords.validated(word: "Sam\r\nEvil") == "Sam Evil")
		#expect(SpokenWords.validated(word: "Sam\r\nX-Evil: 1") == nil)
	}

	@Test func newestFirstWithoutRepeats() {
		var words = SpokenWords.adding(word: "Priyanka", to: [])
		words = SpokenWords.adding(word: "Kadam", to: words)
		words = SpokenWords.adding(word: "PRIYANKA", to: words)
		#expect(words == ["PRIYANKA", "Kadam"])
		#expect(SpokenWords.adding(word: "a,b", to: words) == words)
		let many = (0..<SpokenWords.maxCount).map { "word\($0)" }
		#expect(SpokenWords.adding(word: "new", to: many).count == SpokenWords.maxCount)
		#expect(SpokenWords.adding(word: "new", to: many).first == "new")
	}

	@Test func theNewestFitInTheHeader() throws {
		let words = ["José", "प्रियंका", "claude", "bad,word"] + (0..<300).map { "Longname\($0)" }
		let request = try #require(ClaudeSpeechToTextSession.makeRequest(token: "t", words: words))
		let header = try #require(request.value(forHTTPHeaderField: "x-config-keyterms"))
		#expect(header.hasPrefix("Bol,Claude,Claude Code,Jose,"))
		#expect(header.count <= SpokenWords.hintCharacters && header.count > SpokenWords.hintCharacters - 20)
		let terms = header.split(separator: ",")
		#expect(terms.contains("Longname0") && !terms.contains("Longname299"))
		#expect(terms.count == Set(terms.map { $0.lowercased() }).count)
		#expect(header.allSatisfy { $0.isASCII && !$0.isNewline } && !header.contains("bad"))
		// OpenAI's isn't a header.
		#expect(SpokenWords.hint(words: words, separator: ", ", isASCIIOnly: false).contains("José, प्रियंका"))
		#expect(SpokenWords.hint(words: [], separator: ",", isASCIIOnly: true) == "Bol,Claude,Claude Code")
	}

	@Test(arguments: [
		("Priyanka is spelled P R I Y A N K A", "Priyanka"),
		("Prianca is spelled P-R-I-Y-A-N-K-A.", "Priyanka"),
		("Priyanka is spelled P, R, I, Y, A, N, K, A.", "Priyanka"),
		("the name priyanka is spelt PRIYANKA", "Priyanka"),
		("Ana is spelled A double N A", "Anna"),
		("NATO is spelled N A T O", "NATO"),
		("Hemant Kadam is spelled H E M A N T K A D A M", "Hemant Kadam"),
		("Hemand Kadam is spelled H E M A N T space K A D A M", "Hemant Kadam"),
	]) func hearsASpelling(said: String, word: String) {
		#expect(SpokenWords.spelled(in: said) == word)
	}

	@Test(arguments: [
		"This is spelled wrong", "How is Priyanka spelled?", "Priyanka is spelled with a Y",
		"Priyanka is spelled differently in the report, fix it", "Is it spelled A or E", "It is spelled a",
		"Send Sam the word that is spelled out in the doc",
	]) func otherRequestsAreRequests(said: String) {
		#expect(SpokenWords.spelled(in: said) == nil)
	}
}

@Suite struct PolishTests {
	@Test func isOffUntilTurnedOn() throws {
		#expect(!DictationSettings().isPolishEnabled)
		#expect(DictationSettings().isFillerRemovalEnabled)
	}

	@Test func trustsOnlySmallChanges() {
		let said = "so I think we should of met at two no three on friday and bring the the contract with us"
		#expect(
			Polish.isPlausible(
				polished: "So I think we should have met at three on Friday and brought the contract with us.",
				original: said))
		#expect(!Polish.isPlausible(polished: "Meet Friday.", original: said))
		#expect(!Polish.isPlausible(polished: said + " " + said, original: said))
		#expect(!Polish.isWorthwhile(text: "yes thanks"))
		#expect(Polish.isWorthwhile(text: said))
	}

	@Test func historyKeepsWhatYouSaid() throws {
		let old = #"{"id":"3F2504E0-4F89-41D3-9A0C-0305E82C3301","at":0,"text":"Hi","app":null}"#
		#expect(try JSONDecoder().decode(DictationRecord.self, from: Data(old.utf8)).original == nil)
		let record = DictationRecord(at: Date(), text: "Hi.", app: nil, original: "um hi")
		let saved = try JSONDecoder().decode(DictationRecord.self, from: JSONEncoder().encode(record))
		#expect(saved.original == "um hi")
	}
}
