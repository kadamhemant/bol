// swift-tools-version:5.9
import PackageDescription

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
			linkerSettings: [
				.linkedFramework("AppKit"),
				.linkedFramework("AVFoundation"),
				.linkedFramework("ServiceManagement"),
			]
		),
		.testTarget(name: "BolTests", dependencies: ["Bol"], path: "tests/swift"),
	]
)
