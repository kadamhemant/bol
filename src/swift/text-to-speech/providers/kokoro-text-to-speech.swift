import AVFoundation
import FluidAudio
import SwiftUI

/// Kokoro: a natural voice that runs on this Mac. Free, private and offline once its model is downloaded.
/// Each sentence is synthesized whole, so the first one plays while the rest are still being made.
struct KokoroTextToSpeech: TextToSpeechProvider {
	struct Settings: Codable, Equatable {
		var voice = "af_heart"
		var speed = 1.0
	}

	let id = TextToSpeechProviderID.kokoro
	let title = "Kokoro"
	let subtitle = "Natural and private, runs on this Mac"
	let icon = "cpu"
	let credential = ProviderCredential.none

	fileprivate static let voices: [SelectOption] = [
		("af_heart", "Heart", "American, female, warm"), ("af_bella", "Bella", "American, female, expressive"),
		("af_nicole", "Nicole", "American, female, soft"), ("af_sarah", "Sarah", "American, female"),
		("af_nova", "Nova", "American, female"), ("af_aoede", "Aoede", "American, female"),
		("af_kore", "Kore", "American, female"), ("am_michael", "Michael", "American, male"),
		("am_fenrir", "Fenrir", "American, male"), ("am_puck", "Puck", "American, male"),
		("bf_emma", "Emma", "British, female"), ("bf_isabella", "Isabella", "British, female"),
		("bm_george", "George", "British, male"), ("bm_fable", "Fable", "British, male"),
	].map { SelectOption(id: $0.0, title: $0.1, subtitle: $0.2) }

	func synthesize(text: String, config: Config) -> AsyncThrowingStream<AVAudioPCMBuffer, Error> {
		let parts = SpeechText.split(text: text)
		let settings = config.textToSpeech.kokoro
		return AsyncThrowingStream { continuation in
			let task = Task {
				// The model is a large download: say this reply with the macOS voice rather than wait for it.
				guard KokoroEngine.isInstalled else {
					continuation.finish(
						throwing: TextToSpeechFailure(reason: KokoroEngine.notInstalledReason, unspokenText: text))
					return
				}
				for (i, part) in parts.enumerated() {
					do {
						try Task.checkCancellation()
						let samples = try await KokoroEngine.shared.samples(text: part, settings: settings)
						if let buffer = Self.buffer(samples: samples) { continuation.yield(buffer) }
					} catch {
						continuation.finish(
							throwing: TextToSpeechFailure(
								reason: "Kokoro failed: \(error.localizedDescription)",
								unspokenText: parts[i...].joined(separator: " ")))
						return
					}
				}
				continuation.finish()
			}
			continuation.onTermination = { _ in task.cancel() }
		}
	}

	/// 24 kHz mono float samples as a buffer (nil if empty).
	static func buffer(samples: [Float]) -> AVAudioPCMBuffer? {
		guard !samples.isEmpty,
			let format = AVAudioFormat(
				commonFormat: .pcmFormatFloat32, sampleRate: 24000, channels: 1, interleaved: false),
			let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
			let channel = buffer.floatChannelData?[0]
		else { return nil }
		buffer.frameLength = AVAudioFrameCount(samples.count)
		samples.withUnsafeBufferPointer { source in
			if let base = source.baseAddress { channel.update(from: base, count: samples.count) }
		}
		return buffer
	}

	@MainActor func settingsSection(model: SettingsModel) -> AnyView { AnyView(KokoroSettingsSection(model: model)) }
}

/// Owns the Kokoro model: downloads it when asked, loads it on first use and keeps it loaded.
actor KokoroEngine {
	static let shared = KokoroEngine()
	static let notInstalledReason = "Kokoro isn't downloaded yet"

	private static let directory = Constants.bolDirectory.appendingPathComponent("models")
	/// Written once the model has downloaded and loaded, so a half-finished download never counts.
	private static let installedMarker = directory.appendingPathComponent("kokoro-installed")

	static var isInstalled: Bool { FileManager.default.fileExists(atPath: installedMarker.path) }

	private var loading: Task<KokoroAneManager, Error>?

	/// Downloads the model if needed, and loads it.
	func prepare() async throws { _ = try await manager() }

	func samples(text: String, settings: KokoroTextToSpeech.Settings) async throws -> [Float] {
		try await manager().synthesizeDetailed(text: text, voice: settings.voice, speed: Float(settings.speed)).samples
	}

	private func manager() async throws -> KokoroAneManager {
		if let loading { return try await loading.value }
		let task = Task {
			try FileManager.default.createDirectory(at: Self.directory, withIntermediateDirectories: true)
			let manager = KokoroAneManager(directory: Self.directory)
			try await manager.initialize()
			// A previously installed model can be loaded without writing to its directory again.
			if !Self.isInstalled { try Data().write(to: Self.installedMarker) }
			return manager
		}
		loading = task
		do {
			return try await task.value
		} catch {
			loading = nil  // the next try starts over
			throw error
		}
	}
}

/// The download's state, for Settings.
@MainActor final class KokoroDownload: ObservableObject {
	enum State: Equatable {
		case missing, downloading, installed
		case failed(String)
	}

	static let shared = KokoroDownload()
	@Published private(set) var state: State = KokoroEngine.isInstalled ? .installed : .missing

	func start() {
		guard state != .downloading, state != .installed else { return }
		state = .downloading
		Task {
			do {
				try await KokoroEngine.shared.prepare()
				state = .installed
			} catch {
				Log.info(message: "kokoro: download failed: \(error)")
				state = .failed("Couldn't download it. Check your connection and try again.")
			}
		}
	}
}

private struct KokoroSettingsSection: View {
	@ObservedObject var model: SettingsModel
	@ObservedObject private var download = KokoroDownload.shared

	var body: some View {
		SettingsGroup(
			title: "Kokoro",
			footer: "Replies are turned into speech on this Mac and never leave it. Until the download is done, "
				+ "Bol uses the macOS voice."
		) {
			SettingsRow("Model", icon: "arrow.down.circle", help: failure) {
				switch download.state {
				case .installed: StatusDot(text: "Ready", color: .green)
				case .downloading: StatusDot(text: "Downloading…", color: .orange, isSpinning: true)
				case .missing, .failed:
					Button("Download") { download.start() }.buttonStyle(SubtleButtonStyle(isProminent: true))
				}
			}
			SettingsRow("Voice", icon: "person.wave.2") {
				Select(
					options: KokoroTextToSpeech.voices,
					selection: Binding(root: model, keyPath: \.config.textToSpeech.kokoro.voice),
					isSearchable: true, prompt: "Search voices")
			}
			SettingsRow("Speed", icon: "gauge.with.dots.needle.33percent") {
				ValueSlider(value: $model.config.textToSpeech.kokoro.speed, range: 0.7...1.5, step: 0.05) {
					String(format: "%.2f×", $0)
				}
			}
		}
	}

	private var failure: String? {
		if case .failed(let reason) = download.state { return reason }
		return nil
	}
}
