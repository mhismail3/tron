import CoreML
import Foundation
import simd
import Vision

struct LipGray: Sendable {
    var pixels: [UInt8]
    var width: Int
    var height: Int
    var originX: Int
    var originY: Int
}

struct LipSimilarity {
    var a: Double
    var b: Double
    var tx: Double
    var ty: Double

    func apply(_ p: SIMD2<Double>) -> SIMD2<Double> {
        SIMD2(a * p.x - b * p.y + tx, b * p.x + a * p.y + ty)
    }

    static func fit(_ source: [SIMD2<Double>], _ target: [SIMD2<Double>]) -> LipSimilarity {
        let ms = LipGeometry.mean(source), mt = LipGeometry.mean(target)
        var dot = 0.0, cross = 0.0, norm = 0.0
        for (s, t) in zip(source, target) {
            let p = s - ms, q = t - mt
            dot += p.x * q.x + p.y * q.y
            cross += p.x * q.y - p.y * q.x
            norm += p.x * p.x + p.y * p.y
        }
        let a = dot / norm, b = cross / norm
        return LipSimilarity(a: a, b: b, tx: mt.x - (a * ms.x - b * ms.y), ty: mt.y - (b * ms.x + a * ms.y))
    }
}

enum LipGeometry {
    static let side = 96
    static let window = 6
    static let reference: [SIMD2<Double>] = [
        SIMD2(102.07394306, 94.27230352), SIMD2(156.36130542, 93.57815605),
        SIMD2(129.00373787, 135.90343029), SIMD2(129.31337323, 157.82299635),
    ]
    static let calibration: [SIMD2<Double>] = [
        SIMD2(-0.019551154309247525, 0.02623948798335424), SIMD2(-0.00868921898340437, 0.02681197194149368),
        SIMD2(0.0008705368883939195, 0.029818347365875915), SIMD2(-0.01409576400171781, 0.032438494037671566),
    ]

    static func center(_ value: Double) -> Int {
        let half = Double(side / 2)
        return Int(min(max(value, half), 256 - half).rounded(.toNearestOrEven))
    }

    static func previewCrop(_ image: LipGray, _ anchors: [SIMD2<Double>]) -> [UInt8] {
        let transform = LipSimilarity.fit(anchors, reference)
        let mouth = transform.apply(anchors[3])
        return crop(image, transform, cx: center(mouth.x), cy: center(mouth.y))
    }

    static func mean(_ points: [SIMD2<Double>]) -> SIMD2<Double> {
        points.reduce(SIMD2<Double>.zero, +) / Double(max(points.count, 1))
    }

    static func landmarksRequest() -> VNDetectFaceLandmarksRequest {
        let request = VNDetectFaceLandmarksRequest()
        request.revision = VNDetectFaceLandmarksRequestRevision3
        return request
    }

    static func anchors(_ face: VNFaceObservation, width: Int, height: Int) -> [SIMD2<Double>]? {
        guard let marks = face.landmarks, let leftEye = marks.leftEye, let rightEye = marks.rightEye,
              let nose = marks.nose, let outer = marks.outerLips, let inner = marks.innerLips,
              nose.pointCount >= 7 else { return nil }
        let size = CGSize(width: width, height: height)
        func points(_ region: VNFaceLandmarkRegion2D) -> [SIMD2<Double>] {
            region.pointsInImage(imageSize: size).map { SIMD2(Double($0.x), Double(height) - Double($0.y)) }
        }
        let nosePoints = points(nose)
        let raw = [mean(points(leftEye)), mean(points(rightEye)), mean(Array(nosePoints[2..<7])),
                   mean(points(outer) + points(inner))]
        let span = simd_distance(raw[0], raw[1])
        guard span > 1 else { return nil }
        let ux = (raw[1] - raw[0]) / span
        let uy = SIMD2(-ux.y, ux.x)
        return zip(raw, calibration).map { p, c in p + span * (c.x * ux + c.y * uy) }
    }

    static func crop(_ image: LipGray, _ transform: LipSimilarity, cx: Int, cy: Int) -> [UInt8] {
        let det = transform.a * transform.a + transform.b * transform.b
        let ia = transform.a / det, ib = transform.b / det
        let w = image.width, h = image.height, half = side / 2
        var out = [UInt8](repeating: 0, count: side * side)
        image.pixels.withUnsafeBufferPointer { src in
            func pixel(_ x: Int, _ y: Int) -> Double {
                x >= 0 && y >= 0 && x < w && y < h ? Double(src[y * w + x]) : 0
            }
            for y in 0..<side {
                for x in 0..<side {
                    let u = Double(cx - half + x) - transform.tx, v = Double(cy - half + y) - transform.ty
                    let sx = ia * u + ib * v - Double(image.originX)
                    let sy = -ib * u + ia * v - Double(image.originY)
                    let fxq = Int((sx * 32).rounded()), fyq = Int((sy * 32).rounded())
                    let x0 = fxq >> 5, y0 = fyq >> 5
                    let fx = Double(fxq & 31) / 32, fy = Double(fyq & 31) / 32
                    let top = (1 - fx) * pixel(x0, y0) + fx * pixel(x0 + 1, y0)
                    let bottom = (1 - fx) * pixel(x0, y0 + 1) + fx * pixel(x0 + 1, y0 + 1)
                    out[y * side + x] = UInt8(max(0, min(255, ((1 - fy) * top + fy * bottom).rounded())))
                }
            }
        }
        return out
    }
}

final class LipCropStream {
    private var anchors: [[SIMD2<Double>]] = []
    private var pending: [LipGray] = []
    private var count = 0
    private var lastValid = -1
    private var lastFound = -1
    private var lastAnchors: [SIMD2<Double>]?
    private var emitted = 0

    func push(_ frame: LipGray, anchors found: [SIMD2<Double>]?) -> [[UInt8]] {
        let index = count
        count += 1
        pending.append(frame)
        if let found {
            if let previous = lastAnchors {
                let gap = index - lastFound
                for k in stride(from: 1, to: gap, by: 1) {
                    let value = zip(previous, found).map { p, q in p + (q - p) * (Double(k) / Double(gap)) }
                    let slot = lastFound + k
                    if slot < anchors.count {
                        if slot >= emitted { anchors[slot] = value }
                    } else {
                        anchors.append(value)
                    }
                }
            } else {
                anchors.append(contentsOf: Array(repeating: found, count: index))
            }
            anchors.append(found)
            lastValid = index
            lastFound = index
            lastAnchors = found
        } else if let held = lastAnchors, index - lastValid > LipGeometry.window {
            anchors.append(contentsOf: Array(repeating: held, count: index - lastValid))
            lastValid = index
        } else if lastAnchors == nil, pending.count > LipGeometry.window {
            pending.removeFirst()
            emitted += 1
        }
        var out: [[UInt8]] = []
        while emitted + LipGeometry.window <= lastValid {
            out.append(emit(emitted, total: Int.max))
            emitted += 1
        }
        return out
    }

    func finish() -> [[UInt8]] {
        guard let last = lastAnchors else {
            pending.removeAll()
            return []
        }
        while anchors.count < count { anchors.append(last) }
        var out: [[UInt8]] = []
        while emitted < count {
            out.append(emit(emitted, total: count))
            emitted += 1
        }
        return out
    }

    private func emit(_ i: Int, total: Int) -> [UInt8] {
        let m = min(LipGeometry.window, i, total - 1 - i)
        var smoothed = [SIMD2<Double>](repeating: .zero, count: 4)
        for j in (i - m)...(i + m) {
            for q in 0..<4 { smoothed[q] += anchors[j][q] }
        }
        smoothed = smoothed.map { $0 / Double(2 * m + 1) }
        let shift = LipGeometry.mean(anchors[i]) - LipGeometry.mean(smoothed)
        smoothed = smoothed.map { $0 + shift }
        let transform = LipSimilarity.fit(smoothed, LipGeometry.reference)
        let mouth = transform.apply(smoothed[3])
        let cx = LipGeometry.center(mouth.x), cy = LipGeometry.center(mouth.y)
        return LipGeometry.crop(pending.removeFirst(), transform, cx: cx, cy: cy)
    }
}

struct LipLogProbs {
    let frames: Int
    let vocab: Int
    let values: [Float]
}

enum LipCTC {
    static func words(_ text: String) -> [String] {
        text.lowercased().split { !($0.isLetter || $0.isNumber || $0 == "'") }.map(String.init)
    }

    static func wordErrors(_ hypothesis: String, _ reference: String) -> (errors: Int, words: Int) {
        let h = words(hypothesis), r = words(reference)
        var d = Array(0...r.count)
        for (i, a) in h.enumerated() {
            var previous = d[0]
            d[0] = i + 1
            for (j, b) in r.enumerated() {
                let current = d[j + 1]
                d[j + 1] = min(d[j + 1] + 1, d[j] + 1, previous + (a == b ? 0 : 1))
                previous = current
            }
        }
        return (d[r.count], r.count)
    }

    static func text(_ ids: [Int], tokens: [String]) -> String {
        ids.map { tokens[$0] }.joined().replacingOccurrences(of: "▁", with: " ")
            .replacingOccurrences(of: "<eos>", with: "").split(separator: " ").joined(separator: " ")
    }

    static func greedy(_ lp: LipLogProbs) -> [Int] {
        var out: [Int] = [], previous = -1
        lp.values.withUnsafeBufferPointer { v in
            for t in 0..<lp.frames {
                var best = 0, score = -Float.infinity
                for c in 0..<lp.vocab where v[t * lp.vocab + c] > score {
                    score = v[t * lp.vocab + c]
                    best = c
                }
                if best != previous && best != 0 { out.append(best) }
                previous = best
            }
        }
        return out
    }

    static func beam(_ lp: LipLogProbs, width: Int = 8, prune: Float = -8) -> [Int] {
        let negative = -1e30
        func add(_ a: Double, _ b: Double) -> Double {
            let hi = max(a, b), lo = min(a, b)
            return lo <= negative ? hi : hi + log1p(exp(lo - hi))
        }
        var beams: [[Int]: (Double, Double)] = [[]: (0, negative)]
        lp.values.withUnsafeBufferPointer { v in
            for t in 0..<lp.frames {
                let row = t * lp.vocab
                var candidates: [Int] = []
                for c in 0..<lp.vocab where v[row + c] > prune { candidates.append(c) }
                var next: [[Int]: (Double, Double)] = [:]
                func merge(_ key: [Int], _ blank: Double, _ other: Double) {
                    if let old = next[key] { next[key] = (add(old.0, blank), add(old.1, other)) }
                    else { next[key] = (blank, other) }
                }
                for (prefix, (blank, other)) in beams {
                    let total = add(blank, other)
                    for c in candidates {
                        let p = Double(v[row + c])
                        if c == 0 { merge(prefix, total + p, negative); continue }
                        if prefix.last == c {
                            merge(prefix, negative, other + p)
                            merge(prefix + [c], negative, blank + p)
                        } else {
                            merge(prefix + [c], negative, total + p)
                        }
                    }
                }
                beams = Dictionary(uniqueKeysWithValues: next.sorted { add($0.value.0, $0.value.1) > add($1.value.0, $1.value.1) }
                    .prefix(width).map { ($0.key, $0.value) })
            }
        }
        return beams.max { add($0.value.0, $0.value.1) < add($1.value.0, $1.value.1) }?.key ?? []
    }
}

final class LipRecognizer: @unchecked Sendable {
    static let chunk = 8
    static let context = 2
    static let buckets = [32, 64, 128, 256]
    static let dim = 768
    static let crop = 88

    let tokens: [String]
    private let frontend: MLModel
    private let conformer: MLModel
    private var frames: [[Float16]] = []
    private var embeddings: [Float16] = []
    private(set) var frontendMillis = 0.0

    init(frontend frontendURL: URL, conformer conformerURL: URL, tokens: [String], units: MLComputeUnits) throws {
        let config = MLModelConfiguration()
        config.computeUnits = units
        frontend = try MLModel(contentsOf: frontendURL, configuration: config)
        conformer = try MLModel(contentsOf: conformerURL, configuration: config)
        self.tokens = tokens
    }

    static func tokens(units: String) -> [String] {
        ["<blank>"] + units.split(whereSeparator: \.isNewline).compactMap { $0.split(separator: " ").first.map(String.init) } + ["<eos>"]
    }

    var frameCount: Int { frames.count }

    func reset() {
        frames.removeAll(keepingCapacity: true)
        embeddings.removeAll(keepingCapacity: true)
        frontendMillis = 0
    }

    func warmUp() throws {
        reset()
        for _ in 0..<(Self.chunk + Self.context) { try append([UInt8](repeating: 128, count: 9216)) }
        for bucket in Self.buckets { _ = try logProbs(frames: bucket, padTo: bucket) }
        reset()
    }

    func append(_ crop: [UInt8]) throws {
        var x = [Float16](repeating: 0, count: Self.crop * Self.crop)
        for y in 0..<Self.crop {
            for c in 0..<Self.crop {
                x[y * Self.crop + c] = Float16((Float(crop[(y + 4) * 96 + c + 4]) / 255 - 0.421) / 0.165)
            }
        }
        frames.append(x)
        try advance(final: false)
    }

    private func advance(final: Bool) throws {
        while true {
            let start = embeddings.count / Self.dim
            if final ? start >= frames.count : frames.count < start + Self.chunk + Self.context { return }
            let began = DispatchTime.now().uptimeNanoseconds
            let window = Self.chunk + 2 * Self.context, plane = Self.crop * Self.crop
            let input = try MLMultiArray(shape: [1, 1, NSNumber(value: window), 88, 88], dataType: .float16)
            input.withUnsafeMutableBytes { raw, _ in
                let p = raw.bindMemory(to: Float16.self)
                for k in 0..<window {
                    let f = start + k - Self.context
                    for i in 0..<plane { p[k * plane + i] = f >= 0 && f < frames.count ? frames[f][i] : 0 }
                }
            }
            let out = try frontend.prediction(from: MLDictionaryFeatureProvider(dictionary: ["frames": input]))
            guard let embed = out.featureValue(for: "embed")?.multiArrayValue else { throw LipLabError.model("frontend output") }
            let strides = embed.strides.map(\.intValue)
            embed.withUnsafeBufferPointer(ofType: Float16.self) { e in
                for t in 0..<Self.chunk {
                    for d in 0..<Self.dim { embeddings.append(e[t * strides[1] + d * strides[2]]) }
                }
            }
            frontendMillis += Double(DispatchTime.now().uptimeNanoseconds - began) / 1e6
        }
    }

    func finish() throws -> Int {
        try advance(final: true)
        return frames.count
    }

    var readyFrames: Int { min(frames.count, embeddings.count / Self.dim) }

    func logProbs(frames count: Int, padTo forced: Int? = nil) throws -> LipLogProbs {
        let frames = min(count, Self.buckets.last!, embeddings.count / Self.dim)
        let bucket = forced ?? Self.buckets.first { $0 >= frames } ?? Self.buckets.last!
        let input = try MLMultiArray(shape: [1, NSNumber(value: bucket), NSNumber(value: Self.dim)], dataType: .float16)
        input.withUnsafeMutableBytes { raw, _ in
            let p = raw.bindMemory(to: Float16.self)
            for i in 0..<(bucket * Self.dim) { p[i] = i < frames * Self.dim ? embeddings[i] : 0 }
        }
        let length = try MLMultiArray(shape: [1], dataType: .float32)
        length[0] = NSNumber(value: Float(frames))
        let out = try conformer.prediction(from: MLDictionaryFeatureProvider(dictionary: ["embed": input, "length": length]))
        guard let logp = out.featureValue(for: "logp")?.multiArrayValue else { throw LipLabError.model("conformer output") }
        let strides = logp.strides.map(\.intValue), vocab = logp.shape[2].intValue
        var values = [Float](repeating: 0, count: frames * vocab)
        logp.withUnsafeBufferPointer(ofType: Float16.self) { v in
            for t in 0..<frames {
                for c in 0..<vocab { values[t * vocab + c] = Float(v[t * strides[1] + c * strides[2]]) }
            }
        }
        return LipLogProbs(frames: frames, vocab: vocab, values: values)
    }
}

enum LipLabError: Error, LocalizedError {
    case model(String)
    case link(String)

    var errorDescription: String? {
        switch self {
        case .model(let detail): "Model error: \(detail)"
        case .link(let detail): "Mac link error: \(detail)"
        }
    }
}
