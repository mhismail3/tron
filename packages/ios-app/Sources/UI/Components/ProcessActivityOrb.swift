import SwiftUI

struct ProcessActivityOrbPoint: Equatable, Sendable {
    let x: Double
    let y: Double
}

struct ProcessActivityOrbDot: Equatable, Sendable {
    let center: ProcessActivityOrbPoint
    let depth: Double
    let radius: Double
    let opacity: Double
}

enum ProcessActivityOrbEngine {
    static let reducedMotionTime = 0.6

    static func animationPaused(reduceMotion: Bool, sceneActive: Bool, surfaceActive: Bool) -> Bool {
        reduceMotion || !sceneActive || !surfaceActive
    }

    private struct Move: Sendable {
        let axis: Int
        let lower: Double
        let upper: Double
        let angle: Double
    }

    private static let size = 20.0
    private static let solvingMoves = makeMoves(count: 8)

    static func dots(time: Double) -> [ProcessActivityOrbDot] {
        let center = size / 2
        let sphereRadius = (size / 2) * 0.78
        let project = projector(
            yaw: time * 0.55,
            tilt: 0.35 + 0.1 * sin(time * 0.9),
            centerX: center,
            centerY: center,
            scale: sphereRadius
        )
        let moves = solvingMoves
        let cycle = solveCycle(time: time, count: moves.count, slotDuration: 0.48, rest: 1.4)
        var dots: [ProcessActivityOrbDot] = []
        let latitudeRings = 3
        let longitudeDensity = 8
        dots.reserveCapacity(16)

        for latitudeIndex in 0...latitudeRings {
            let latitude = -Double.pi / 2 + (Double(latitudeIndex) / Double(latitudeRings)) * Double.pi
            let cosineLatitude = cos(latitude)
            let sineLatitude = sin(latitude)
            let longitudeCount = max(1, Int((abs(cosineLatitude) * Double(longitudeDensity)).rounded()))
            for longitudeIndex in 0..<longitudeCount {
                let longitude = (Double(longitudeIndex) / Double(longitudeCount)) * 2 * Double.pi
                let moved = applyMoves(
                    point: (cosineLatitude * cos(longitude), sineLatitude, cosineLatitude * sin(longitude)),
                    moves: moves,
                    amounts: cycle.amounts,
                    active: cycle.active
                )
                let projected = project(moved.x, moved.y, moved.z)
                let depth = min(1, max(0, (projected.z + 1) / 2))
                dots.append(ProcessActivityOrbDot(
                    center: ProcessActivityOrbPoint(x: projected.x, y: projected.y),
                    depth: projected.z,
                    radius: 0.7 + 0.52 * depth + (moved.inActive ? 0.16 : 0),
                    opacity: 0.38 + 0.62 * depth
                ))
            }
        }
        return dots.sorted { $0.depth < $1.depth }
    }

    private static func solveCycle(
        time: Double,
        count: Int,
        slotDuration: Double,
        rest: Double
    ) -> (amounts: [Double], active: Int) {
        let cycleDuration = 2 * Double(count) * slotDuration + rest
        let cycleTime = positiveRemainder(time, cycleDuration)
        var amounts = Array(repeating: 0.0, count: count)
        var active = -1
        if cycleTime < 2 * Double(count) * slotDuration {
            let slot = Int(floor(cycleTime / slotDuration))
            let progress = (cycleTime - Double(slot) * slotDuration) / slotDuration
            let clamped = min(1, progress / 0.7)
            let eased = 1 - pow(1 - clamped, 3)
            if slot < count {
                if slot > 0 {
                    for index in 0..<slot { amounts[index] = 1 }
                }
                amounts[slot] = eased
                active = slot
            } else {
                let undo = 2 * count - 1 - slot
                if undo > 0 {
                    for index in 0..<undo { amounts[index] = 1 }
                }
                amounts[undo] = 1 - eased
                active = undo
            }
        }
        return (amounts, active)
    }

    private static func makeMoves(count: Int) -> [Move] {
        (0..<count).map { index in
            let axis = min(2, Int(floor(hash(Double(index), 2.3) * 3)))
            let lower = -1 + 0.5 * Double(min(3, Int(floor(hash(Double(index), 5.9) * 4))))
            let direction = hash(Double(index), 7.7) < 0.5 ? 1.0 : -1.0
            return Move(axis: axis, lower: lower, upper: lower + 0.5, angle: direction * .pi / 2)
        }
    }

    private static func applyMoves(
        point: (x: Double, y: Double, z: Double),
        moves: [Move],
        amounts: [Double],
        active: Int
    ) -> (x: Double, y: Double, z: Double, inActive: Bool) {
        var x = point.x
        var y = point.y
        var z = point.z
        var inActive = false
        for index in moves.indices where amounts[index] > 0 {
            let move = moves[index]
            let coordinate = move.axis == 0 ? x : (move.axis == 1 ? y : z)
            guard coordinate >= move.lower, coordinate < move.upper else { continue }
            if index == active { inActive = true }
            let angle = move.angle * amounts[index]
            let cosine = cos(angle)
            let sine = sin(angle)
            switch move.axis {
            case 0:
                let nextY = y * cosine - z * sine
                z = y * sine + z * cosine
                y = nextY
            case 1:
                let nextX = x * cosine + z * sine
                z = -x * sine + z * cosine
                x = nextX
            default:
                let nextX = x * cosine - y * sine
                y = x * sine + y * cosine
                x = nextX
            }
        }
        return (x, y, z, inActive)
    }

    private typealias Projector = (Double, Double, Double) -> (x: Double, y: Double, z: Double)

    private static func projector(
        yaw: Double,
        tilt: Double,
        centerX: Double,
        centerY: Double,
        scale: Double
    ) -> Projector {
        let sineTilt = sin(tilt)
        let cosineTilt = cos(tilt)
        let sineYaw = sin(yaw)
        let cosineYaw = cos(yaw)
        return { x, y, z in
            let rotatedX = x * cosineYaw + z * sineYaw
            let rotatedZ = -x * sineYaw + z * cosineYaw
            let rotatedY = y * cosineTilt - rotatedZ * sineTilt
            let depth = y * sineTilt + rotatedZ * cosineTilt
            return (centerX + rotatedX * scale, centerY - rotatedY * scale, depth)
        }
    }

    private static func hash(_ first: Double, _ second: Double) -> Double {
        let value = sin(first * 12.9898 + second * 78.233) * 43_758.5453
        return value - floor(value)
    }

    private static func positiveRemainder(_ value: Double, _ divisor: Double) -> Double {
        value - floor(value / divisor) * divisor
    }
}

struct ProcessActivityOrb: View {
    var size: CGFloat = 20
    var accent: Color = .tronAccent

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.tronPresentationActivity) private var presentationActivity

    var body: some View {
        TimelineView(.animation(
            minimumInterval: 1 / 30,
            paused: ProcessActivityOrbEngine.animationPaused(
                reduceMotion: reduceMotion,
                sceneActive: scenePhase == .active,
                surfaceActive: presentationActivity.allowsContinuousAnimation
            )
        )) { _ in
            Canvas(rendersAsynchronously: false) { context, canvasSize in
                let time = reduceMotion
                    ? ProcessActivityOrbEngine.reducedMotionTime
                    : ProcessInfo.processInfo.systemUptime * 1.95
                let scale = min(canvasSize.width, canvasSize.height) / 20
                for dot in ProcessActivityOrbEngine.dots(time: time) {
                    let radius = dot.radius * scale
                    let center = CGPoint(x: CGFloat(dot.center.x) * scale, y: CGFloat(dot.center.y) * scale)
                    context.fill(
                        Path(ellipseIn: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2)),
                        with: .color(accent.opacity(dot.opacity))
                    )
                }
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}
