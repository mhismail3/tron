// swift-tools-version: 6.2

import PackageDescription

let package = Package(
    name: "TronLockedUse",
    platforms: [.macOS(.v15)],
    products: [.executable(name: "tron-locked-use", targets: ["tron-locked-use"])],
    targets: [
        .target(name: "LockedUseCore"),
        .executableTarget(name: "tron-locked-use", dependencies: ["LockedUseCore"], swiftSettings: [.swiftLanguageMode(.v5)]),
        .testTarget(name: "LockedUseCoreTests", dependencies: ["LockedUseCore"]),
    ])
