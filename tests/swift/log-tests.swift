import Foundation
import Testing

@testable import Bol

@Suite struct LogTests {
	private let session = "[2026-11-17 14:10:50.933] brain: session 0f8fad5b-d9cb-469f-a165-70867728950e"

	/// A log in a folder of its own, holding `text` as an older version would have left it.
	private func logFile(text: String?, maxBytes: Int = 1_000_000) throws -> LogFile {
		let folder = FileManager.default.temporaryDirectory.appendingPathComponent("bol-log-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
		let url = folder.appendingPathComponent("bol.log")
		if let text {
			try Data(text.utf8).write(to: url)
			chmod(url.path, 0o644)
		}
		return LogFile(url: url, maxBytes: maxBytes)
	}

	private func contents(_ file: LogFile) throws -> String { try String(contentsOf: file.url, encoding: .utf8) }

	private func permissions(_ file: LogFile) throws -> Int? {
		try FileManager.default.attributesOfItem(atPath: file.url.path)[.posixPermissions] as? Int
	}

	@Test func removesTheWordsAnOlderVersionLogged() throws {
		let kept = "\(session) model=claude-opus-5-6 effort=medium job=t1\n"
		let file = try logFile(
			text: """
				[2026-11-17 14:10:49.000] heard [manual]: my secret
				[2026-11-17 14:10:50.000] reply: two lines,
				the second one secret
				\(kept)\(session) is gone, secret
				[2026-11-17 14:10:51.000] heard [manual]: secret brain: session model=x

				""")
		file.prepare()
		#expect(try contents(file) == LogFile.header + kept)
		#expect(try permissions(file) == 0o600)
		#expect(ThreadIndex.records(logText: try contents(file)).map(\.job) == ["t1"])
	}

	@Test func keepsItsOwnLogAcrossLaunches() throws {
		let file = try logFile(text: LogFile.header + "[2026-11-17 14:10:49.000] bol: ready\n")
		file.prepare()
		file.append(line: Data("next\n".utf8))
		#expect(try contents(file) == LogFile.header + "[2026-11-17 14:10:49.000] bol: ready\nnext\n")
		#expect(try permissions(file) == 0o600)
	}

	@Test func startsAPrivateLogWhenThereIsNone() throws {
		let file = try logFile(text: nil)
		file.prepare()
		file.append(line: Data("first\n".utf8))
		#expect(try contents(file) == LogFile.header + "first\n")
		#expect(try permissions(file) == 0o600)
	}

	@Test func dropsTheOldestLinesPastItsLimitButKeepsThreads() throws {
		let file = try logFile(text: nil, maxBytes: 1000)
		let kept = "\(session) model=claude-opus-5-6 effort=medium\n"
		file.append(line: Data(kept.utf8))
		for i in 1...200 { file.append(line: Data("line \(i)\n".utf8)) }
		let text = try contents(file)
		#expect(text.utf8.count <= 1000)
		#expect(text.hasPrefix(LogFile.header + kept + "line "))
		#expect(text.hasSuffix("line 199\nline 200\n"))
		#expect(!text.contains("line 1\n"))
		#expect(try permissions(file) == 0o600)
	}

	@Test func logsASizeInPlaceOfWords() {
		#expect(Log.size(of: "") == "0 words")
		#expect(Log.size(of: "Stop.") == "1 word")
		#expect(Log.size(of: "Open my\nsecret  notes") == "4 words")
	}

	@Test func describesABadMessageWithoutItsValues() {
		struct Sample: Decodable { let text: Int }
		for json in [#"{"text": "secret"}"#, #"{"other": "secret"}"#, "secret"] {
			do {
				_ = try JSONDecoder().decode(Sample.self, from: Data(json.utf8))
				Issue.record("decoded \(json)")
			} catch {
				let description = BrainBridge.describe(error: error)
				#expect(!description.isEmpty && !description.contains("secret"))
			}
		}
	}
}
