// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "NavisApp",
    platforms: [
        .macOS(.v15),
    ],
    products: [
        .library(
            name: "NavisKit",
            targets: ["NavisKit"]
        ),
        .executable(
            name: "NavisApp",
            targets: ["NavisApp"]
        ),
    ],
    targets: [
        .target(
            name: "NavisKit",
            path: "Sources/NavisKit"
        ),
        .executableTarget(
            name: "NavisApp",
            dependencies: ["NavisKit"],
            path: "Sources/NavisApp",
            resources: [
                .process("Resources"),
            ]
        ),
        .testTarget(
            name: "NavisAppTests",
            dependencies: ["NavisKit"],
            path: "Tests/NavisAppTests"
        ),
        .testTarget(
            name: "NavisKitTests",
            dependencies: ["NavisKit"],
            path: "Tests/NavisKitTests"
        ),
    ]
)
