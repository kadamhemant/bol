import Foundation

/// What Bol did and when, for finding out what went wrong. Never what the user said, dictated or was told, nor
/// task names, file paths they dropped or anything read from their screen: log `size(of:)` instead.
enum Log {
	private static let queue = DispatchQueue(label: "bol.log")
	private static let formatter: DateFormatter = {
		let formatter = DateFormatter()
		formatter.dateFormat = "yyyy-MM-dd HH:mm:ss.SSS"
		return formatter
	}()

	/// Only Bol.app writes the log file: tests and debug renders (`swift test`, `.build/debug/Bol`) log to
	/// stderr alone, so they never touch the user's ~/.bol/bol.log.
	private static let writesToFile = Bundle.main.bundleURL.pathExtension == "app"

	private static let file: LogFile = {
		let file = LogFile(url: Constants.logFile, maxBytes: Constants.maxLogBytes)
		file.prepare()
		return file
	}()

	/// Appends a timestamped line to ~/.bol/bol.log (and stderr), off the calling thread.
	static func info(message: String) {
		let line = Data("[\(formatter.string(from: Date()))] \(message)\n".utf8)
		queue.async {
			FileHandle.standardError.write(line)
			guard writesToFile else { return }
			file.append(line: line)
		}
	}

	/// How long a text is, to log in its place.
	static func size(of text: String) -> String {
		let count = text.split(whereSeparator: \.isWhitespace).count
		return "\(count) word\(count == 1 ? "" : "s")"
	}
}
