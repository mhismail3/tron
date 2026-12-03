// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "TronHotReload",
    platforms: [.iOS(.v17)],
    products: [.library(name: "TronHotReload", type: .dynamic, targets: ["TronHotReloadBoot"])],
    dependencies: [
        .package(url: "https://github.com/johnno1962/InjectionLite", revision: "a74f69ece85789c565760a8fca2d6eb8bea57eda"),
    ],
    targets: [
        .target(name: "TronHotReloadBoot", dependencies: ["TronHotReload"], publicHeadersPath: "."),
        .target(name: "TronHotReload", dependencies: [.product(name: "InjectionLite", package: "InjectionLite")]),
    ]
)
