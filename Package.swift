// swift-tools-version:5.9
import Foundation
import PackageDescription

// A trial that isn't in normal or release builds: interrupting Bol by talking (src/swift/audio/hands-free.swift).
let isHandsFree = ProcessInfo.processInfo.environment["BOL_HANDS_FREE"] == "1"
let trial: [SwiftSetting] = isHandsFree ? [.define("BOL_HANDS_FREE")] : []

let package = Package(
	name: "Bol",
	platforms: [.macOS(.v14)],
	dependencies: [
		// Runs the Kokoro voice on the Neural Engine.
		.package(url: "https://github.com/FluidInference/FluidAudio.git", exact: "0.18.8")
	],
	targets: [
		.executableTarget(
			name: "Bol",
			dependencies: [.product(name: "FluidAudio", package: "FluidAudio")],
			path: "src/swift",
			swiftSettings: trial,
			linkerSettings: [
				.linkedFramework("AppKit"),
				.linkedFramework("AVFoundation"),
				.linkedFramework("ServiceManagement"),
			]
		),
		.testTarget(name: "BolTests", dependencies: ["Bol"], path: "tests/swift", swiftSettings: trial),
	]
)
