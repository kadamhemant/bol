import Foundation

/// ~/.bol/bol.log on disk: readable by this user only, and kept to a size. Not thread-safe; `Log` calls it from
/// one queue.
struct LogFile {
	/// The first line of a log with none of the user's words in it. Older versions wrote what was said, dictated
	/// and answered; a log without this line is one of theirs.
	static let header = "# Bol's log, format 2: what happened, never what was said\n"

	let url: URL
	let maxBytes: Int

	/// Call once at launch: empties an older version's log (its words can span lines, so none can be trusted),
	/// except for the lines `ThreadIndex` finds early threads by.
	func prepare() {
		guard let data = try? Data(contentsOf: url) else { return }
		if data.starts(with: Self.header.utf8) {
			chmod(url.path, 0o600)
		} else {
			write(lines: Self.sessionLines(data: data))
		}
	}

	func append(line: Data) {
		if !FileManager.default.fileExists(atPath: url.path) { write(lines: Data()) }
		guard let handle = try? FileHandle(forWritingTo: url) else { return }
		defer { try? handle.close() }
		guard let end = try? handle.seekToEnd(), (try? handle.write(contentsOf: line)) != nil else { return }
		if end + UInt64(line.count) > UInt64(maxBytes) { trim() }
	}

	/// Drops the older half, except for the threads' session lines.
	private func trim() {
		guard let data = try? Data(contentsOf: url) else { return }
		let newline = UInt8(ascii: "\n")
		let half = data.index(data.endIndex, offsetBy: -min(data.count, maxBytes / 2))
		guard let cut = data[half...].firstIndex(of: newline).map({ data.index(after: $0) }) else { return }
		write(lines: Self.sessionLines(data: data[..<cut]) + data[cut...])
	}

	/// The `[date] brain: session <id> model=…` lines, exactly as the brain writes them.
	private static func sessionLines(data: Data) -> Data {
		let pattern = #"^\[[-0-9:. ]{23}\] brain: session [0-9a-f-]{36} model=\S+( effort=\S+)?( job=\S+)?$"#
		let lines = String(decoding: data, as: UTF8.self).split(separator: "\n").filter {
			$0.range(of: pattern, options: .regularExpression) != nil
		}
		return Data(lines.map { $0 + "\n" }.joined().utf8)
	}

	private func write(lines: Data) {
		try? (Data(Self.header.utf8) + lines).write(to: url, options: .atomic)
		chmod(url.path, 0o600)
	}
}
