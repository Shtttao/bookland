import Foundation
import PDFKit
import Vision

/// All document and image operations stay on one utility queue. The web view
/// issues one request at a time and can close a job while Vision is running.
@MainActor final class BookWorker {
    private let queue = DispatchQueue(label: "local.shuyu.book", qos: .utility,
                                      autoreleaseFrequency: .workItem)
    private var source: BookSource?
    private var busy = false

    func stop() {
        guard let old = source else { return }
        source = nil
        busy = false
        old.cancel()
        queue.async { old.close() }
    }

    func receive(_ body: [String: Any], id: String, reply: @escaping @MainActor (String, String) -> Void) {
        guard UUID(uuidString: id) != nil, let op = body["op"] as? String,
              let raw = body["token"] as? String, let token = UUID(uuidString: raw) else {
            return reply("", "无效的后台识别任务。")
        }
        if op == "close" {
            if source?.token == token { stop() }
            return reply("{}", "")
        }
        guard !busy else { return reply("", "后台正在处理上次请求。") }
        if op == "open" {
            guard source == nil else { return reply("", "已有后台识别任务。") }
            source = BookSource(token: token)
        }
        guard let job = source, job.token == token else {
            return reply("", "后台识别任务已结束。")
        }
        let page = body["page"] as? Int ?? 0
        let data = body["data"] as? String ?? ""
        busy = true
        queue.async {
            let output: (String, String)
            do {
                output = (try job.execute(op, data: data, page: page), "")
            } catch let error as BookFailure {
                output = ("", error.reason)
            } catch {
                output = ("", "后台识别中断，请检查空间并重试。")
            }
            DispatchQueue.main.async { [self] in
                guard source === job else { return reply("", "后台识别已停止。") }
                busy = false
                if op == "open" && !output.1.isEmpty { stop() }
                reply(output.0, output.1)
            }
        }
    }
}

private struct BookFailure: Error {
    let reason: String
    init(_ reason: String) { self.reason = reason }
}

final class BookSource: @unchecked Sendable {
    let token: UUID
    // The cancel flag and current Vision request are the only shared state.
    private let lock = NSLock()
    private var cancelled = false
    private var recognizing: VNRecognizeTextRequest?
    private var stream: FileHandle?
    private var size = 0
    private var document: PDFDocument?
    private var fileURL: URL?
    private var pageWindow = PDFPageWindow()
    var pageOffset: Int { pageWindow.offset }
    // Compatibility bridge: reuse the single read-only mapping. PDFKit caches
    // parts of every accessed page on its document, even inside autoreleasepool.
    private var mapping: Data?
    private var legacyCount = 0

    private let separateFallback: Bool
    init(token: UUID, separateFallback: Bool = false) {
        self.token = token
        self.separateFallback = separateFallback
    }
    struct RetryScan: Error {
        let count: Int
        let reason: String
    }

    func cancel() {
        let request = lock.withLock {
            cancelled = true
            return recognizing
        }
        request?.cancel()
    }

    func close() {
        document = nil
        fileURL = nil
        pageWindow = PDFPageWindow()
        mapping = nil
        legacyCount = 0
        try? stream?.close()
        stream = nil
    }

    // Native-only path. The caller supplies an already authorized local file.
    // Never accept a path in an operation sent by the web view.
    func openLocalFile(_ url: URL) throws -> Int {
        guard !lock.withLock({ cancelled }) else { throw CancellationError() }
        guard url.isFileURL, stream == nil, document == nil else {
            throw BookFailure("后台识别文件无效或已经打开。")
        }
        guard let pdf = PDFDocument(url: url), !pdf.isLocked, pdf.pageCount > 0 else {
            throw BookFailure("原书损坏或需要密码。")
        }
        document = pdf
        fileURL = url
        return pdf.pageCount
    }

    struct DeferredOCR: Error {}

    func execute(_ op: String, data: String, page: Int, deferOCR: Bool = false, reduced: Bool = false,
                 allowOCR: (Int) -> Bool = { _ in true }) throws -> String {
        dispatchPrecondition(condition: .notOnQueue(.main))
        guard !lock.withLock({ cancelled }) else { throw CancellationError() }
        switch op {
        case "open":
            // mkstemp creates a private file. Unlink it before writing the first
            // byte so a crash cannot leave an extra named copy of the book.
            let template = FileManager.default.temporaryDirectory.appendingPathComponent("ShuyuBook.XXXXXX")
            var path = template.path.utf8CString
            let fd = path.withUnsafeMutableBufferPointer { mkstemp($0.baseAddress!) }
            guard fd >= 0 else { throw BookFailure("无法创建后台识别缓存。") }
            let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
            guard path.withUnsafeBufferPointer({ unlink($0.baseAddress!) }) == 0,
                  fcntl(fd, F_SETFD, FD_CLOEXEC) != -1 else {
                try? handle.close()
                throw BookFailure("无法隔离后台识别缓存。")
            }
            stream = handle
        case "append":
            guard let stream, !data.isEmpty, data.utf8.count <= 512 * 1024,
                  let bytes = Data(base64Encoded: data), !bytes.isEmpty,
                  bytes.count <= 384 * 1024, size + bytes.count <= 256 * 1024 * 1024 else {
                throw BookFailure("无效的后台文档片段或超过文件大小上限。")
            }
            try stream.write(contentsOf: bytes)
            size += bytes.count
        case "ready":
            guard let file = stream, size > 0 else { throw BookFailure("后台识别缺少原书。") }
            let ptr = mmap(nil, size, PROT_READ, MAP_PRIVATE, file.fileDescriptor, 0)
            guard let ptr, ptr != MAP_FAILED else { throw BookFailure("原书缓存无法读取。") }
            let content = Data(bytesNoCopy: ptr, count: size, deallocator: .unmap)
            try file.close()
            stream = nil
            guard let pdf = PDFDocument(data: content), !pdf.isLocked, pdf.pageCount > 0 else {
                throw BookFailure("原书损坏或需要密码。")
            }
            document = pdf
            mapping = content
            return "{\"pages\":\(pdf.pageCount)}"
        case "extract":
            if let mapping, legacyCount >= 24 {
                document = nil
                document = PDFDocument(data: mapping)
                legacyCount = 0
            }
            guard let pdf = document, (1...pdf.pageCount).contains(page) else {
                throw BookFailure("后台识别页码无效。")
            }
            if mapping != nil { legacyCount += 1 }
            // Never retain a chapter's worth of bitmaps or observations.
            let result = try autoreleasepool {
                // Old jobs can still carry the "reduced" retry flag. Retry the
                // complete page directly, never change DPI or force a warning.
                let source: PDFPage?
                if let fileURL {
                    source = pageWindow.page(in:pdf, url:fileURL, index:page-1)
                } else {
                    source = pdf.page(at:page-1)
                }
                return try extract(source, force: data == "force", deferOCR: deferOCR,
                            fullOnly: reduced, preferFullScan: data == "scanFull", allowOCR: allowOCR)
            }
            return String(decoding: try JSONEncoder().encode(result), as: UTF8.self)
        default:
            throw BookFailure("未知的后台识别操作。")
        }
        return "{}"
    }

    private struct Output: Encodable {
        let text: String
        let layout: [[Double]]?
        let ocr: Bool
        let review: Bool
        var kind: String?
        var ocrPath: String?
        var pageType = "text"
        var bandCount = 0
        var bandFallback: String?
        var repair: RepairRequest?
        let reason: String
        let confidence: Float?

        init(text: String, ocr: Bool, reason: String = "", confidence: Float? = nil, lines: [Line] = []) {
            let aligned = BookSource.aligned(text, lines)
            self.text = aligned?.text ?? text
            self.layout = aligned?.boxes
            self.ocr = ocr
            self.reason = reason
            self.review = !reason.isEmpty
            self.confidence = confidence
        }
    }

    private struct Line {
        let text: String
        let box: CGRect
        var confidence: Float? = nil
    }

    // Match visual lines against the original characters. PDFKit sometimes
    // returns just a space between physical rows. Retain spaces within each
    // row and never infer a box when the two representations disagree.
    private static func aligned(_ text: String, _ lines: [Line]) -> (text: String, boxes: [[Double]])? {
        guard !lines.isEmpty, lines.count <= 1024 else { return nil }
        var boxes = [[Double]]()
        let unit = CGRect(x: 0, y: 0, width: 1, height: 1)
        for line in lines {
            let box = line.box.intersection(unit)
            guard !box.isEmpty, box.width.isFinite, box.height.isFinite,
                  !line.text.contains(where: \.isNewline) else { return nil }
            // Use top-left coordinates and keep the per-page JSON compact.
            let coords = [box.minX, 1 - box.maxY, box.width, box.height].map {
                (Double($0) * 100_000).rounded() / 100_000
            }
            guard coords[2] > 0, coords[3] > 0 else { return nil }
            boxes.append(coords)
        }
        let rows = text.split(whereSeparator: \.isNewline).filter { !$0.allSatisfy(\.isWhitespace) }
        if rows.count == lines.count && zip(rows, lines).allSatisfy({ compact(String($0)) == compact($1.text) }) {
            return (text, boxes)
        }
        var cursor = text.startIndex, result = [String]()
        for line in lines {
            let start = cursor
            for character in line.text where !character.isWhitespace {
                while cursor < text.endIndex && text[cursor].isWhitespace { text.formIndex(after: &cursor) }
                guard cursor < text.endIndex, text[cursor] == character else { return nil }
                text.formIndex(after: &cursor)
            }
            let row = text[start..<cursor].trimmingCharacters(in: .whitespacesAndNewlines)
            guard !row.isEmpty else { return nil }
            result.append(row.replacingOccurrences(of: "\n", with: " "))
        }
        guard text[cursor...].allSatisfy(\.isWhitespace) else { return nil }
        return (result.joined(separator: "\n"), boxes)
    }

    private static func isFolio(_ text: String) -> Bool {
        text.utf8.count < 80 && text.range(
            of: #"^[\s—·\-]*\d{1,6}(\s*/\s*\d+)?[\s—·\-]*$"#, options: .regularExpression) != nil
    }

    private static func damaged(_ text: String) -> Bool {
        text.unicodeScalars.contains { $0.value == 0xFFFD || (0xE000...0xF8FF).contains($0.value) || $0.value == 0 }
    }

    private static func compact(_ text: String) -> String { text.filter { !$0.isWhitespace } }

    // Opening an unprocessed page must not start Vision or scan its neighbors.
    static func preview(_ page: PDFPage, ref: CGPDFPage) -> (text: String, layout: [[Double]]?) {
        let raw = String((page.string ?? "").prefix(150_000))
        guard let geometry = PageGeometry(ref) else { return (raw, nil) }
        let lines = nativeLines(page, geometry, raw)
        let ordered = columns(lines)
        let text = ordered?.map(\.text).joined(separator: "\n") ?? raw
        guard let result = aligned(text, ordered ?? lines), result.text.count <= 150_000 else { return (raw, nil) }
        return (result.text, result.boxes)
    }

    private func extract(_ page: PDFPage?, force: Bool, deferOCR: Bool, fullOnly: Bool, preferFullScan: Bool = false,
                         proof: ProofCapture? = nil,
                         allowOCR: (Int) -> Bool) throws -> Output {
        guard let page else { throw BookFailure("原页读取失败，请重试") }
        let raw = (page.string ?? "").replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        let original = Self.isFolio(raw) ? "" : raw
        guard let ref = page.pageRef, let geometry = PageGeometry(ref) else {
            throw BookFailure("原页无法渲染，请重试")
        }
        let embedded = Self.nativeLines(page, geometry, original)
        let ordered = Self.columns(embedded)
        let native = ordered?.map(\.text).joined(separator: "\n") ?? original
        let nativeLines = ordered ?? embedded
        // Long headers, annotations or an incomplete text layer can coexist
        // with a scanned body. A character count cannot establish coverage.
        let pageType = original.isEmpty ? "scan" : (Self.hasImage(ref) ? "mixed" : "text")
        if !force && pageType == "text" && !Self.damaged(original) {
            return Output(text: native, ocr: false, lines: nativeLines)
        }
        // The host can retire a text-heavy worker before allocating the page
        // bitmap or starting Vision. No recognition has run for this page yet.
        if deferOCR { throw DeferredOCR() }
        let area = geometry.pixels(2048)
        let tryLocal = !force && !fullOnly && !(preferFullScan && raw.isEmpty) && ordered == nil && !Self.damaged(raw)
                    && (raw.isEmpty || !embedded.isEmpty)
        var bands = BandReport()
        if tryLocal {
            let local: [Line]?
            if raw.isEmpty {
                local = try scanLines(ref, geometry, report:&bands, allowOCR:allowOCR)
            } else {
                local = try localLines(ref, geometry, embedded:embedded, report:&bands, allowOCR:allowOCR)
            }
            if let local {
                var result = Self.merge(local, embedded: embedded, native: native, nativeLines: nativeLines)
                if !result.review && result.layout != nil && result.ocr {
                    result.pageType = pageType
                    result.ocrPath = raw.isEmpty ? "bands" : "local"
                    result.bandCount = bands.count
                    return result
                }
                if raw.isEmpty { bands.fallback = "layout" }
            }
        }
        // Vision keeps private model caches after a request has ended. In the
        // worker, discard its process before a second pass over the same ink.
        if separateFallback && bands.count > 0 {
            throw RetryScan(count:bands.count,reason:bands.fallback ?? "layout")
        }
        // Release all preview and tile resources before checking the remaining
        // budget for the normal full-color page. No partial text is committed.
        try checkBudget(area, gray: false, allowOCR)
        let image: CGImage
        let fullPage = autoreleasepool {
            Self.raster(ref, longSide: 2048, gray: false, detectWhite: native.isEmpty, fileBacked: true, proof: proof)
        }
        switch fullPage {
        case .image(let bitmap): image = bitmap
        case .white:
            var result = Output(text: "", ocr: false, reason: "原页为空白，已保留原版")
            result.kind = "blank"
            result.pageType = "blank"
            return result
        case nil:
            throw BookFailure("扫描页无法渲染，请重试")
        }
        let recognized = try recognize(image, in: CGRect(x:0,y:0,width:1,height:1))
        proof?.raw = recognized
        var result: Output
        if recognized.isEmpty || (recognized.count == 1 && Self.isFolio(recognized[0].text)) {
            result = Output(text: native, ocr: native.isEmpty, reason: "未识别到扫描正文", lines: nativeLines)
        } else {
            result = Self.merge(recognized, embedded: embedded, native: native, nativeLines: nativeLines)
        }
        result.ocrPath = tryLocal ? "fallback" : "full"
        result.pageType = pageType
        result.bandCount = bands.count
        result.bandFallback = bands.fallback
        // Image-only with no readable prose is a hint, never a decision
        // to drop text. The edition must corroborate it with nearby pages.
        if !force && raw.isEmpty && Self.artworkCandidate(recognized) && Self.hasImage(ref) {
            result.kind = "artwork"
        }
        // Private worker pipe only. Never expose anchors through the legacy
        // bridge, reprocess a manual override, or change a selectable layer.
        if proof == nil && separateFallback && !force && raw.isEmpty && result.kind == nil && result.review {
            result.repair = Self.missingLine(result, observations:recognized)
        }
        return result
    }

    private func checkBudget(_ area: CGRect, gray: Bool, _ allowOCR: (Int) -> Bool) throws {
        guard !lock.withLock({ cancelled }) else { throw CancellationError() }
        guard !area.isEmpty else { throw BookFailure("扫描页尺寸无效") }
        guard allowOCR(Int(area.width) * Int(area.height) * (gray ? 1 : 4)) else { throw DeferredOCR() }
    }

    // One suspect physical row, in the same top-left coordinates as layout.
    // The anchors are private IPC data. Keep them out of logs and the index.
    private struct RepairRequest: Codable {
        let index: Int
        let center, pitch, left: Double
        let before, after, numbers: String
        let marker: Int?

        static func decode(_ value: [String:Any]) -> RepairRequest? {
            guard JSONSerialization.isValidJSONObject(value),
                  let data = try? JSONSerialization.data(withJSONObject:value), data.count <= 4096,
                  let r = try? JSONDecoder().decode(Self.self,from:data),
                  (2...254).contains(r.index), (0.008...0.04).contains(r.pitch),
                  (0.0...0.4).contains(r.left), r.center > 2*r.pitch, r.center < 1-2*r.pitch,
                  !r.before.isEmpty, !r.after.isEmpty else { return nil }
            return r
        }
    }

    private static func circle(_ s: String) -> Int? {
        guard let v = s.unicodeScalars.first?.value, (0x2460...0x2473).contains(v) else { return nil }
        return Int(v)
    }

    // A low page minimum is common on good scans. Require independent
    // geometric evidence: a single gap twice the local pitch, bounded by
    // full lines in the same column, AND a rejected observation there.
    // Numbered notes additionally need a matching gap in the sequence.
    private static func missingLine(_ out: Output, observations: [Line]) -> RepairRequest? {
        guard out.pageType == "scan", out.review, out.ocr, let boxes = out.layout,
              (5...256).contains(boxes.count), observations.count <= 512 else { return nil }
        let rows = out.text.components(separatedBy:"\n")
        guard rows.count == boxes.count else { return nil }
        let y = boxes.map { $0[1] + $0[3]/2 }
        guard zip(y,y.dropFirst()).allSatisfy({ $0 < $1 }) else { return nil }
        let rejected = observations.filter { ($0.confidence ?? 0) < 0.45 || damaged($0.text) }
        guard rejected.count == 1 else { return nil }
        var result: RepairRequest?
        for i in 2..<(rows.count-1) {
            let a = boxes[i-1], b = boxes[i]
            let pitch = (y[i]-y[i-1])/2, center = (y[i]+y[i-1])/2
            let local = (pitch*0.75)...(pitch*1.25)
            guard (0.008...0.04).contains(pitch), center > 2*pitch, center < 1-2*pitch,
                  local.contains(y[i-1]-y[i-2]), local.contains(y[i+1]-y[i]),
                  abs(a[0]-b[0]) < 0.04, max(a[0],b[0]) <= 0.4, min(a[2],b[2]) >= 0.2,
                  min(a[3],b[3]) >= 0.45*pitch, max(a[3],b[3]) <= 1.55*pitch else { continue }
            let before = compact(rows[i-1]), after = compact(rows[i])
            guard (6...160).contains(before.count), (6...160).contains(after.count) else { continue }
            let marker: Int?
            if let first = circle(before), let last = circle(after), last == first+2 {
                marker = first+1
            } else {
                // Mixed numbering styles, year headings and numeric labels
                // are ambiguous. Accept only unnumbered prose in this case.
                guard before.first?.isNumber == false, after.first?.isNumber == false else { continue }
                marker = nil
            }
            let weak = rejected[0].box
            let numbers = rejected[0].text.filter(\.isNumber)
            guard abs(1-Double(weak.midY)-center) <= pitch*0.32,
                  weak.width > 0.06, weak.height < pitch*1.65, weak.height > pitch*0.35,
                  abs(Double(weak.minX)-a[0]) < 0.08, numbers.count <= 80 else { continue }
            guard result == nil else { return nil }
            result = RepairRequest(index:i,center:center,pitch:pitch,left:a[0],
                                   before:before,after:after,numbers:numbers,marker:marker)
        }
        return result
    }

    private static func plausible(_ text: String, box: [Double], confidence: Double,
                                  request r: RepairRequest, corroborated: Bool = false) -> Bool {
        let numbered = corroborated && r.marker != nil
        guard box.count == 4, box.allSatisfy({ $0.isFinite && $0 >= 0 && $0 <= 1 }),
              box[0]+box[2] <= 1.00001, box[1]+box[3] <= 1.00001,
              abs(box[1]+box[3]/2-r.center) <= 0.28*r.pitch, abs(box[0]-r.left) <= 0.05,
              box[2] >= 0.08, box[3] >= r.pitch*0.45, box[3] <= r.pitch*1.55,
              ((numbered ? 0.5 : 0.8)...1.0).contains(confidence), !damaged(text), !text.contains(where:\.isNewline),
              (4...160).contains(compact(text).count), !isFolio(text) else { return false }
        let value = compact(text)
        guard numbered || value.filter(\.isNumber) == r.numbers else { return false }
        if let expected = r.marker {
            return circle(value) == expected && !value.dropFirst().contains { circle(String($0)) != nil }
        }
        return value.first?.isNumber == false
    }

    private static func confirmed(_ observations: [Line], request r: RepairRequest, second: [Line] = []) -> [String:Any] {
        let rows = topDown(observations.filter { abs(1-Double($0.box.midY)-r.center) <= 1.45*r.pitch })
        guard rows.count == 3, compact(rows[0].text) == r.before, compact(rows[2].text) == r.after else { return [:] }
        for i in [0,2] {
            let expected = r.center + Double(i-1)*r.pitch
            guard (rows[i].confidence ?? 0) >= 0.45, abs(1-Double(rows[i].box.midY)-expected) <= 0.28*r.pitch,
                  abs(Double(rows[i].box.minX)-r.left) <= 0.06 else { return [:] }
        }
        let row = rows[1]
        guard let box=aligned(row.text,[row])?.boxes.first, let confidence=row.confidence else { return [:] }
        if plausible(row.text,box:box,confidence:Double(confidence),request:r) {
            return ["text":row.text,"box":box,"confidence":confidence]
        }
        // Circled notes alone have an independent ordinal on either side.
        // The weaker initial, rejected line is never used as replacement text.
        // Two new render scales must agree including digits and punctuation.
        let matches=second.filter { abs(1-Double($0.box.midY)-r.center) <= r.pitch*0.48 }
        guard r.marker != nil, matches.count == 1, let other=matches.first,
              compact(row.text)==compact(other.text), let otherScore=other.confidence,
              sameRow(row.box,other.box,tolerance:0.012),
              let otherBox=aligned(other.text,[other])?.boxes.first,
              plausible(row.text,box:box,confidence:Double(confidence),request:r,corroborated:true),
              plausible(other.text,box:otherBox,confidence:Double(otherScore),request:r,corroborated:true)
        else {return [:]}
        return ["text":row.text,"box":box,"confidence":min(confidence,otherScore),"corroborated":true]
    }

    // Invoked only after the full-page process has exited. Draw a narrow
    // original-PDF strip at an equivalent 3072 px long side, never allocate
    // a full 3072 px page or rescale an already recognized bitmap.
    func repair(page: Int, request: [String:Any], allowOCR: (Int) -> Bool) throws -> [String:Any] {
        guard separateFallback, let r = RepairRequest.decode(request), let pdf = document,
              let url = fileURL, (1...pdf.pageCount).contains(page),
              let source = pageWindow.page(in:pdf,url:url,index:page-1),
              let ref = source.pageRef, let geometry = PageGeometry(ref) else { return [:] }
        func cropLines(_ side: CGFloat) throws -> [Line] {
            let size = geometry.size
            let scale = side/max(size.width,size.height)
            let area = CGRect(x:0,y:0,width:(size.width*scale).rounded(),height:(size.height*scale).rounded())
            let bottom = (area.height * (1-r.center-2*r.pitch)).rounded(.down)
            let top = (area.height * (1-r.center+2*r.pitch)).rounded(.up)
            let crop = CGRect(x:0,y:bottom,width:area.width,height:top-bottom)
            guard area.contains(crop), !crop.isEmpty, crop.height <= 500, crop.width <= 3072 else { return [] }
            try checkBudget(crop,gray:false,allowOCR)
            return try autoreleasepool {
                let image = autoreleasepool { () -> CGImage? in
                    guard let ctx = Self.render(ref,geometry,area:area,crop:crop,gray:false) else { return nil }
                    return Self.mappedPixels(ctx) ?? ctx.makeImage()
                }
                guard let image else { return [] }
                let region = CGRect(x:0,y:crop.minY/area.height,width:1,height:crop.height/area.height)
                return try recognize(image,in:region)
            }
        }
        let lines=try cropLines(r.marker == nil ? 3072 : 2688)
        let result=Self.confirmed(lines,request:r)
        if !result.isEmpty || r.marker == nil {return result}
        return Self.confirmed(lines,request:r,second:try cropLines(3072))
    }

    // One insertion only. Existing accepted characters, row coordinates,
    // review state and change history remain untouched, even on failure.
    @discardableResult
    static func applyRepair(_ candidate: [String:Any], to row: inout [String:Any]) -> Bool {
        guard let value = row.removeValue(forKey:"repair") as? [String:Any],
              let r = RepairRequest.decode(value), row["pageType"] as? String == "scan",
              row["review"] as? Bool == true, let source = row["text"] as? String,
              var layout = row["layout"] as? [[Double]], let text = candidate["text"] as? String,
              let box = candidate["box"] as? [Double], let score = candidate["confidence"] as? NSNumber,
              plausible(text,box:box,confidence:score.doubleValue,request:r,
                        corroborated:candidate["corroborated"] as? Bool == true) else { return false }
        var lines = source.components(separatedBy:"\n")
        let i = r.index
        guard lines.count == layout.count, i < lines.count,
              compact(lines[i-1]) == r.before, compact(lines[i]) == r.after,
              layout[i-1].count == 4, layout[i].count == 4,
              abs(layout[i-1][1]+layout[i-1][3]/2-(r.center-r.pitch)) < 0.0001,
              abs(layout[i][1]+layout[i][3]/2-(r.center+r.pitch)) < 0.0001 else { return false }
        lines.insert(text,at:i)
        layout.insert(box,at:i)
        row["text"] = lines.joined(separator:"\n")
        row["layout"] = layout
        if let old = row["confidence"] as? NSNumber, score.doubleValue < old.doubleValue { row["confidence"] = score }
        return true
    }

    private func recognize(_ image: CGImage, in region: CGRect) throws -> [Line] {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["zh-Hans", "en-US"]
        request.usesLanguageCorrection = true
        request.preferBackgroundProcessing = true
        guard lock.withLock({
            if cancelled { return false }
            recognizing = request
            return true
        }) else { throw CancellationError() }
        defer { lock.withLock { recognizing = nil } }
        do {
            try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
        } catch {
            throw BookFailure("文字识别中断，请重试")
        }
        guard !lock.withLock({ cancelled }) else { throw CancellationError() }
        return (request.results ?? []).compactMap { observation -> Line? in
            guard let candidate = observation.topCandidates(1).first else { return nil }
            let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return nil }
            let b = observation.boundingBox
            let box = CGRect(x:region.minX + b.minX * region.width, y:region.minY + b.minY * region.height,
                             width:b.width * region.width, height:b.height * region.height)
            return Line(text: text, box: box, confidence: candidate.confidence)
        }
    }

    // Only clearly separated, horizontal single-column rows are eligible.
    // A 512 px grayscale image supplies locations, never recognized characters.
    // Recheck the ink in each RGB strip so even a faint mark that disappears
    // in the preview can veto the shortcut. Bitmap row zero is the page top.
    private static func inkRows(_ ctx: CGContext, crop: CGRect, area: CGRect, scan: Bool = false) -> [CGRect]? {
        guard let data = ctx.data else { return nil }
        let gray = ctx.bitsPerPixel == 8
        // Narrow vertical scanner edges can join every row. Exclude the
        // outer 1% from projection only. Vision still sees the full width.
        let edge = scan ? ctx.width / 100 : 0
        var rows = [CGRect](), start = 0, left = ctx.width, right = -1
        var columns = [Int](repeating: 0, count: ctx.width)
        for y in 0...ctx.height {
            var ink = false
            if y < ctx.height {
                let p = data.advanced(by: y * ctx.bytesPerRow).assumingMemoryBound(to: UInt8.self)
                for x in edge..<(ctx.width-edge) {
                    if gray ? p[x] == 255 : (p[4*x] == 255 && p[4*x+1] == 255 && p[4*x+2] == 255) { continue }
                    if right < 0 { start = y }
                    ink = true
                    columns[x] += 1
                    left = min(left,x)
                    right = max(right,x)
                }
            }
            if ink || right < 0 { continue }
            let height = y - start
            // Ignore isolated scanner specks only for locating whitespace.
            // Never alter pixels or suppress a Vision observation. A second
            // substantial run separated by a wide gap suggests columns.
            let span = left...right
            let speck = gray ? 2 : 5
            var run = left, mass = 0, end = left-1
            right = -1
            for x in span where columns[x] > 0 {
                if x-end > height * 2 {
                    guard scan else { return nil }
                    if end-run+1 > speck || mass > speck*speck {
                        guard right < 0 else { return nil }
                        left = run
                        right = end
                    }
                    run = x
                    mass = 0
                }
                mass += columns[x]
                columns[x] = 0
                end = x
            }
            if !scan || end-run+1 > speck || mass > speck*speck {
                guard right < 0 else { return nil }
                left = run
                right = end
            }
            if right < 0 { left = ctx.width; continue }
            let width = right - left + 1
            let margin = min(crop.maxY-CGFloat(start),area.height-crop.maxY+CGFloat(y)) < 0.1 * area.height
            guard height >= 3, CGFloat(height) <= area.height * (scan ? 0.05 : 0.09),
                  width >= 3 * height || (scan && margin),
                  start > 0, y < ctx.height, left > edge, right + 1 < ctx.width-edge, rows.count < 80 else { return nil }
            rows.append(CGRect(x:CGFloat(left)/area.width, y:(crop.maxY-CGFloat(y))/area.height,
                               width:CGFloat(width)/area.width, height:CGFloat(height)/area.height))
            left = ctx.width
            right = -1
        }
        return rows
    }

    private static func sameRow(_ a: CGRect, _ b: CGRect, tolerance: CGFloat) -> Bool {
        let overlap = a.intersection(b)
        return !overlap.isEmpty && overlap.height >= min(a.height, b.height) * 0.7
            && abs(a.minX-b.minX) <= tolerance && abs(a.maxX-b.maxX) <= tolerance
            && abs(a.minY-b.minY) <= tolerance && abs(a.maxY-b.maxY) <= tolerance
    }

    // Compare two tiles in *page* coordinates. Different observations in the
    // same place must be resolved by a fresh full-page pass, never by guessing.
    private static func reconcile(_ earlier: [Line], _ later: [Line]) -> [Line]? {
        var lines = earlier
        for line in later {
            guard (line.confidence ?? 0) >= 0.8, !damaged(line.text), !isFolio(line.text),
                  line.box.width > line.box.height, compact(line.text).count >= 2 else { return nil }
            if let i = lines.firstIndex(where: { $0.box.intersects(line.box) }) {
                let other = lines[i]
                guard sameRow(other.box, line.box, tolerance:0.012), other.text == line.text else { return nil }
                if (line.confidence ?? 0) > (other.confidence ?? 0) { lines[i] = line }
            } else { lines.append(line) }
        }
        return topDown(lines)
    }

    private struct BandReport {
        var count = 0
        var fallback: String?
    }

    // Two whitespace cuts around each seam give both adjacent strips a
    // complete copy of one physical row. All coordinates use PDF bottom-left.
    private static func scanStrips(_ rows: [CGRect], area: CGRect) -> [CGRect]? {
        guard rows.count >= 8, area.width <= area.height else { return nil }
        let joints = rows.indices.dropFirst().dropLast().filter { i in
            min(rows[i-1].minY-rows[i].maxY, rows[i].minY-rows[i+1].maxY) * area.height >= 8
        }
        func nearest(_ y: CGFloat) -> Int? {
            joints.min { abs(rows[$0].midY-y) < abs(rows[$1].midY-y) }
        }
        guard let a = nearest(2.0/3), let b = nearest(1.0/3), a < b else { return nil }
        func boundary(_ end: Int) -> CGFloat {
            ((rows[end].minY+rows[end+1].maxY) * area.height / 2).rounded()
        }
        let bounds = [(area.height,boundary(a)), (boundary(a-1),boundary(b)), (boundary(b-1),CGFloat.zero)]
        let strips = bounds.map { CGRect(x:0,y:$0.1,width:area.width,height:$0.0-$0.1) }
        guard strips.allSatisfy({ $0.height > 0 && $0.height <= area.height / 2 }) else { return nil }
        return strips
    }

    // Never use a text match alone to remove a duplicate. Each observation
    // must account for its own ink row and the shared row must agree exactly.
    private static func joinScan(_ earlier: [Line], _ tile: [Line], expected: [CGRect]) -> [Line]? {
        guard tile.count == expected.count, !tile.isEmpty else { return nil }
        for (line, row) in zip(tile,expected) {
            guard (line.confidence ?? 0) >= 0.8, !damaged(line.text),
                  sameRow(line.box,row,tolerance:0.014),
                  (line.box.width > line.box.height && compact(line.text).count >= 2)
                  || (isFolio(line.text) && (row.midY < 0.1 || row.midY > 0.9)) else { return nil }
        }
        guard let previous = earlier.last else { return tile }
        guard previous.text == tile[0].text, sameRow(previous.box,tile[0].box,tolerance:0.012) else { return nil }
        return earlier + tile.dropFirst()
    }

    private func scanLines(_ page: CGPDFPage, _ geometry: PageGeometry, report: inout BandReport,
                           allowOCR: (Int) -> Bool) throws -> [Line]? {
        let small = geometry.pixels(512), area = geometry.pixels(2048)
        report.fallback = "projection"
        guard small.width >= 256, small.width <= small.height else { return nil }
        try checkBudget(small,gray:true,allowOCR)
        let preview = autoreleasepool { () -> [CGRect]? in
            guard let ctx = Self.render(page,geometry,area:small,crop:small,gray:true) else { return nil }
            return Self.inkRows(ctx,crop:small,area:small,scan:true)
        }
        guard let rows = preview, let strips = Self.scanStrips(rows,area:area) else { return nil }
        var lines = [Line]()
        for crop in strips {
            try checkBudget(crop,gray:false,allowOCR)
            let region = CGRect(x:0,y:crop.minY/area.height,width:1,height:crop.height/area.height)
            let expected = rows.filter { region.contains($0) }
            report.fallback = "coverage"
            let found = try autoreleasepool { () throws -> [Line]? in
                // Drop the drawing context before starting Vision, then
                // release this image, handler and request before the next.
                let image = autoreleasepool { () -> CGImage? in
                    guard let ctx = Self.render(page,geometry,area:area,crop:crop,gray:false),
                          let fine = Self.inkRows(ctx,crop:crop,area:area,scan:true),
                          expected.count == fine.count,
                          zip(expected,fine).allSatisfy({ Self.sameRow($0,$1,tolerance:0.008) }) else { return nil }
                    return Self.mappedPixels(ctx) ?? ctx.makeImage()
                }
                guard let image else { return nil }
                report.count += 1
                return Self.topDown(try recognize(image,in:region))
            }
            guard let found else { return nil }
            report.fallback = found.contains { ($0.confidence ?? 0) < 0.8 } ? "confidence" : "alignment"
            guard let joined = Self.joinScan(lines,found,expected:expected) else { return nil }
            lines = joined
        }
        report.fallback = "layout"
        guard lines.count == rows.count, Self.columns(lines) == nil, !Self.artworkCandidate(lines) else { return nil }
        report.fallback = nil
        return lines
    }

    private func localLines(_ page: CGPDFPage, _ geometry: PageGeometry, embedded: [Line], report: inout BandReport,
                            allowOCR: (Int) -> Bool) throws -> [Line]? {
        let small = geometry.pixels(512), area = geometry.pixels(2048)
        guard min(small.width,small.height) >= 256 else { return nil }
        try checkBudget(small, gray:true, allowOCR)
        let preview = autoreleasepool { () -> [CGRect]? in
            guard let ctx = Self.render(page, geometry, area:small, crop:small, gray:true) else { return nil }
            return Self.inkRows(ctx, crop:small, area:small)
        }
        guard let rows = preview, rows.count > embedded.count else { return nil }
        var missing = rows
        for line in embedded {
            let hits = missing.indices.filter { line.box.intersects(missing[$0]) }
            guard hits.count == 1, let index = hits.first,
                  Self.sameRow(line.box, missing[index], tolerance:0.018) else { return nil }
            missing.remove(at:index)
        }
        // Two independent strips with a common band. Move both cuts into
        // whitespace. If a clear split is unavailable, use the normal page.
        let candidates: [CGFloat] = (40...60).map { CGFloat($0) / 100 }
        let cuts = candidates.filter { y in
            rows.allSatisfy { $0.minY > y + 0.008 || $0.maxY < y - 0.008 }
        }
        guard let bottom = cuts.first, let top = cuts.last, bottom < top else { return nil }
        let strips = [CGRect(x:0,y:bottom * area.height,width:area.width,height:(1-bottom) * area.height).integral,
                      CGRect(x:0,y:0,width:area.width,height:top * area.height).integral]
        var lines = [Line]()
        for crop in strips {
            try checkBudget(crop, gray:false, allowOCR)
            let tile = try autoreleasepool { () throws -> [Line]? in
                let region = CGRect(x:0,y:crop.minY/area.height,width:1,height:crop.height/area.height)
                let expected = rows.filter { region.contains($0) }
                guard let ctx = Self.render(page,geometry,area:area,crop:crop,gray:false),
                      let fine = Self.inkRows(ctx,crop:crop,area:area), expected.count == fine.count,
                      zip(expected,fine).allSatisfy({ Self.sameRow($0,$1,tolerance:0.008) }) else { return nil }
                let targets = missing.filter { region.contains($0) }
                guard let first = targets.first, let last = targets.last else { return [] }
                let y0 = max(crop.minY, (last.minY * area.height).rounded(.down) - 48)
                let y1 = min(crop.maxY, (first.maxY * area.height).rounded(.up) + 48)
                let rect = CGRect(x:0,y:crop.maxY-y1,width:area.width,height:y1-y0)
                let normalized = CGRect(x:0,y:y0/area.height,width:1,height:rect.height/area.height)
                guard let image = ctx.makeImage()?.cropping(to:rect) else { return nil }
                report.count += 1
                let found = Self.topDown(try recognize(image, in:normalized))
                guard found.count == targets.count,
                      zip(found,targets).allSatisfy({ Self.sameRow($0.box,$1,tolerance:0.014) }) else { return nil }
                return found
            }
            guard let tile, let union = Self.reconcile(lines,tile) else { return nil }
            lines = union
        }
        guard lines.count == missing.count, Self.columns(lines + embedded) == nil,
              !Self.artworkCandidate(lines), !lines.contains(where: { candidate in
                  embedded.contains { $0.box.intersects(candidate.box) }
              }) else { return nil }
        return lines
    }

    // PDFKit can report two overlapping selections for "...字\n尾" and
    // "字\n尾". Their shared box encloses two distant glyphs. Recover
    // only when the first run and the other glyph's physical gap agree.
    private static func splitOverlaps(_ page: PDFPage, _ geometry: PageGeometry,
                                      _ parts: [PDFSelection], _ lines: [Line]) -> [Line]? {
        guard parts.count == lines.count else { return nil }
        var result = lines
        let neighbors = lines.filter { !$0.text.contains(where: \.isNewline) }
        var repaired = 0
        for i in result.indices where result[i].text.contains(where: \.isNewline) {
            guard i+1 < parts.count, repaired < 16 else { return nil }
            let pieces = result[i].text.split(whereSeparator: \.isNewline)
            let tail = result[i+1]
            guard pieces.count == 2, pieces[0].count >= 2, pieces[1].count == 1,
                  let final = pieces[0].last, !final.isWhitespace,
                  compact(tail.text) == String(final) + pieces[1] else { return nil }
            let a = parts[i].range(at: 0, on: page), b = parts[i+1].range(at: 0, on: page)
            let length = pieces[0].dropLast().utf16.count
            guard NSMaxRange(a) == NSMaxRange(b), a.location + length == b.location,
                  let prefix = page.selection(for: NSRange(location: a.location, length: length)),
                  prefix.string == String(pieces[0].dropLast()) else { return nil }
            let head = prefix.bounds(for: page).applying(geometry.normalized)
            let h = head.height, w = h * geometry.size.height / geometry.size.width
            let box = tail.box
            guard w > 0, h > 0, box.width >= 0.82*w, box.maxX > head.maxX,
                  min(abs(box.minY-head.minY),abs(box.maxY-head.maxY)) < h*0.4 else { return nil }
            let x = box.minX < head.maxX-w*0.5 ? box.minX : box.maxX-w
            let y = abs(box.minY-head.minY) < h*0.4 ? box.maxY-h : box.minY
            var row = neighbors.filter { abs($0.box.midY-y-h/2) < h*0.45 }
            if abs(head.minY-y) < h*0.4 { row.append(Line(text: "", box: head)) }
            let before = row.map(\.box.maxX).filter { abs($0-x)<0.4*w }.max()
            let after = row.map(\.box.minX).filter { abs($0-x-w)<0.4*w }.min()
            guard before != nil || after != nil else { return nil }
            let left = before ?? x, right = after ?? x+w
            guard right-left > w*0.5, right-left < w*1.5,
                  !row.contains(where: { min(right,$0.box.maxX)-max(left,$0.box.minX) > w*0.35 }) else { return nil }
            result[i] = Line(text: String(pieces[0]), box: CGRect(x: head.minX, y: head.minY,
                width: min(box.maxX,head.maxX+w)-head.minX, height: h))
            result[i+1] = Line(text: String(pieces[1]), box: CGRect(x: left, y: y, width: right-left, height: h))
            repaired += 1
        }
        return repaired > 0 ? result : nil
    }

    // Multiple detached glyphs may produce three identical overlapping
    // selections. In that case use PDFKit's glyph boxes only for the affected
    // lines. Glyph indices omit line breaks, unlike selection ranges. Reject
    // ambiguous indices, including ligatures, rather than shifting the text.
    private static func glyphFallback(_ page: PDFPage, _ geometry: PageGeometry,
                                      _ text: String, _ lines: [Line]) -> [Line]? {
        guard text.utf16.count <= 4096, text.utf16.count == page.numberOfCharacters,
              text.utf16.count == text.count, text.contains(where: \.isNewline) else { return nil }
        let rows = text.split(whereSeparator: \.isNewline)
        let valid = lines.filter { !$0.text.contains(where: \.isNewline) }
        let count = rows.reduce(0) { $0 + $1.utf16.count }
        guard rows.count == lines.count, valid.count >= 2, (1...48).contains(lines.count - valid.count),
              count > 0, page.characterBounds(at: count) == .zero,
              page.characterBounds(at: count-1) != .zero else { return nil }
        let h = valid.map(\.box.height).sorted()[valid.count/2]
        let em = h * geometry.size.height / geometry.size.width
        var result = lines, offset = 0
        for (i, str) in rows.enumerated() {
            defer { offset += str.utf16.count }
            let line = lines[i]
            let initial = page.characterBounds(at: offset)
            guard initial != .zero else { return nil }
            let first = initial.applying(geometry.normalized)
            if !line.text.contains(where: \.isNewline) {
                guard compact(line.text) == compact(String(str)),
                      line.box.insetBy(dx: -em*0.5, dy: -h*0.5).contains(CGPoint(x: first.midX, y: first.midY)) else { return nil }
                continue
            }
            let s = String(str)
            guard !s.contains(where: \.isWhitespace), line.text.split(whereSeparator: \.isNewline).contains(str) else { return nil }
            // A glyph without ink bounds still retains its baseline origin.
            let y = first.midY + (first.isEmpty ? 0.3*h : 0)
            let row = valid.filter { abs($0.box.midY-y) < 0.62*h }
            let sameRow = line.box.height < h*1.55
            let mid = sameRow ? line.box.midY : row.first?.box.midY ?? y
            var left = first.minX
            var right = first.minX + (sameRow ? line.box.height * em / h : em)
            for j in offset..<(offset + str.utf16.count) {
                let rect = page.characterBounds(at: j).applying(geometry.normalized)
                guard abs(rect.midY-mid) <= h*0.85, rect.minX >= left-em*0.35 else { return nil }
                right = max(right, rect.maxX)
            }
            if let edge = row.map(\.box.maxX).filter({ abs($0-left) < em*0.67 }).max() { left = edge }
            if let edge = row.map(\.box.minX).filter({ abs($0-right) < em*0.67 }).min() { right = edge }
            if sameRow, offset + str.count < count {
                let next = page.characterBounds(at: offset+str.count).applying(geometry.normalized)
                if next.isEmpty, abs(next.midY-mid) < h*0.85, next.minX > right, next.minX - right < em {
                    right = next.minX
                }
            }
            guard right > left, line.box.insetBy(dx: -em/2, dy: -h/2).contains(CGPoint(x: left, y: mid)),
                  !row.contains(where: { min(right,$0.box.maxX)-max(left,$0.box.minX) > em*0.5 }) else { return nil }
            let height = sameRow ? line.box.height : h
            result[i] = Line(text: s, box: CGRect(x: left, y: mid-height/2, width: right-left, height: height))
        }
        return result
    }

    // Prefer line selections to individual glyph indices. PDFKit's string may
    // have spaces instead of line breaks between adjacent physical rows.
    private static func nativeLines(_ page: PDFPage, _ geometry: PageGeometry, _ text: String) -> [Line] {
        guard !text.isEmpty, page.numberOfCharacters <= 32_768,
              let selection = page.selection(for: NSRange(location: 0, length: page.numberOfCharacters)) else { return [] }
        let parts = selection.selectionsByLine()
        guard parts.count <= 1024 else { return [] }
        let unit = CGRect(x: 0, y: 0, width: 1, height: 1)
        var lines = [Line]()
        for part in parts {
            let value = (part.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if value.isEmpty { continue }
            let rect = part.bounds(for: page).applying(geometry.normalized).intersection(unit)
            guard !rect.isEmpty, rect.width.isFinite, rect.height.isFinite else { return [] }
            lines.append(Line(text: value, box: rect))
        }
        // Do not silently replace native text with lossy selection fragments.
        guard compact(lines.map(\.text).joined()) == compact(text) else {
            guard let recovered = splitOverlaps(page, geometry, parts, lines)
                    ?? glyphFallback(page, geometry, text, lines),
                  compact(recovered.map(\.text).joined()) == compact(text) else { return [] }
            return recovered
        }
        return lines
    }

    private static func topDown(_ lines: [Line]) -> [Line] {
        lines.sorted { a, b in
            if a.box.midY == b.box.midY { return a.box.minX < b.box.minX }
            return a.box.midY > b.box.midY
        }
    }

    // Identify a persistent whitespace gutter. Wide titles and full-width
    // paragraphs split the page into independently ordered column bands.
    private static func columns(_ lines: [Line]) -> [Line]? {
        guard lines.count >= 4 else { return nil }
        let sorted = topDown(lines)
        var best: [Line]?, bestCount = 0
        for cut: CGFloat in [0.50, 0.46, 0.54, 0.42, 0.58, 0.38, 0.62] {
            var left = [Line](), right = [Line](), result = [Line](), count = 0
            func flush() {
                if left.count >= 2, right.count >= 2,
                   min(left[0].box.midY, right[0].box.midY) >
                    max(left.last!.box.midY, right.last!.box.midY) {
                    result += left + right
                    count += left.count + right.count
                } else { result += topDown(left + right) }
                left.removeAll(keepingCapacity: true)
                right.removeAll(keepingCapacity: true)
            }
            for line in sorted {
                if line.box.maxX < cut - 0.008 { left.append(line) }
                else if line.box.minX > cut + 0.008 { right.append(line) }
                else { flush(); result.append(line) }
            }
            flush()
            if count > bestCount { bestCount = count; best = result }
        }
        return best
    }

    private static func merge(_ candidates: [Line], embedded: [Line], native: String, nativeLines: [Line]) -> Output {
        // An uncertain line used to be added to the reading edition even
        // when it was flagged for review. Filter before matching or replacing
        // native content. A trustworthy title may be only one character.
        let scanned = candidates.filter { ($0.confidence ?? 0) >= 0.45 && !damaged($0.text) }
        let withheld = candidates.count != scanned.count
        let warning = "部分图片文字不确定，已保留原版供核对"
        guard !scanned.isEmpty, !(scanned.count == 1 && isFolio(scanned[0].text)) else {
            return Output(text: native, ocr: native.isEmpty, reason: warning, lines: nativeLines)
        }
        if !native.isEmpty && embedded.isEmpty {
            // Without positions, consume only exact, one-to-one line matches.
            // A substring match could silently swallow repeated dialogue.
            var counts = [String:Int]()
            for line in native.split(separator: "\n") { counts[compact(String(line)), default: 0] += 1 }
            let extra = scanned.filter { line in
                let key = compact(line.text)
                guard counts[key, default: 0] > 0 else { return true }
                counts[key, default: 0] -= 1
                return false
            }
            let body = ([native] + topDown(extra).map(\.text)).joined(separator: "\n")
            return Output(text: body, ocr: !extra.isEmpty, reason: "文字层坐标不完整，请对照原页",
                          confidence: extra.compactMap(\.confidence).min())
        }
        var merged = embedded
        var uncertain = false
        for scan in scanned {
            // Match by physical overlap only. Identical dialogue in a different
            // location must remain present. Do not let OCR replace good type.
            var best: Int?, coverage: CGFloat = 0
            for (i, line) in embedded.enumerated() {
                let overlap = line.box.intersection(scan.box)
                if overlap.isEmpty || overlap.height < min(line.box.height, scan.box.height) * 0.52 { continue }
                let width = overlap.width / scan.box.width
                if width > coverage { coverage = width; best = i }
            }
            if let i = best {
                let original = embedded[i]
                if coverage >= 0.6, compact(original.text).contains(compact(scan.text)) { continue }
                if damaged(original.text), coverage >= 0.7, (scan.confidence ?? 0) >= 0.45,
                   compact(scan.text).count * 4 >= compact(original.text).count * 3,
                   merged[i].confidence == nil {
                    merged[i] = scan
                    uncertain = true
                    continue
                }
                // A truncated selectable line can be a verbatim substring
                // of a longer observed line. Retain the literal original.
                if scan.text.contains(original.text), merged[i].confidence == nil {
                    merged[i] = scan
                    continue
                }
                if coverage >= 0.8 {
                    // A different spelling on top of clean digital text should
                    // never erase that layer or duplicate the line.
                    if compact(scan.text).count > compact(original.text).count + 2 { uncertain = true }
                    continue
                }
                if coverage > 0.15 { uncertain = true }
            }
            merged.append(scan)
        }
        // If an intact body is already available and other detections were
        // unreliable, a lone extra label needs stronger evidence. Keep clear
        // captions, multi-line scans and repairs to the original text layer.
        if withheld, merged.count == embedded.count + 1,
           let extra = merged.last?.confidence, extra < 0.65,
           merged.dropLast().allSatisfy({ $0.confidence == nil }),
           embedded.contains(where: { (0.12...0.88).contains($0.box.midY) }), !damaged(native) {
            return Output(text: native, ocr: false, reason: warning, lines: nativeLines)
        }
        let confidence = merged.compactMap(\.confidence).min()
        let ordered = confidence == nil ? nativeLines : (columns(merged) ?? topDown(merged))
        let text = confidence == nil ? native : ordered.map(\.text).joined(separator: "\n")
        let reason: String
        if uncertain || damaged(text) { reason = "文字层和扫描结果存在差异，请对照原页" }
        else if withheld { reason = warning }
        else if confidence == nil && !embedded.contains(where: { (0.12...0.88).contains($0.box.midY) }) {
            reason = "仅识别到页边文字，请对照原页"
        } else { reason = "" }
        return Output(text: text, ocr: confidence != nil, reason: reason, confidence: confidence, lines: ordered)
    }

    private static func artworkCandidate(_ lines: [Line]) -> Bool {
        guard lines.count <= 12 else { return false }
        let reliable = lines.filter { ($0.confidence ?? 0) >= 0.45 }
        return reliable.count <= 4 && reliable.allSatisfy { line in
            let n = line.text.count
            return n <= 1 || (n <= 12 && line.box.height > line.box.width * 1.65)
        }
    }

    static func hasImage(_ page: CGPDFPage) -> Bool {
        // Images can be nested in Form XObjects or referenced by inherited
        // resources. Bound traversal even on cyclic, malformed PDF graphs.
        var remaining = 256
        func inspect(_ dictionary: CGPDFDictionaryRef, depth: Int) -> Bool {
            var resources, objects: CGPDFDictionaryRef?
            guard CGPDFDictionaryGetDictionary(dictionary, "Resources", &resources), let resources,
                  CGPDFDictionaryGetDictionary(resources, "XObject", &objects), let objects else { return false }
            if depth > 5 { return true }
            var found = false
            CGPDFDictionaryApplyBlock(objects, { name, _, _ in
                remaining -= 1
                if remaining < 0 { found = true; return false }
                var stream: CGPDFStreamRef?
                guard CGPDFDictionaryGetStream(objects, name, &stream), let stream,
                      let dict = CGPDFStreamGetDictionary(stream) else { return true }
                var width: CGPDFInteger = 0, height: CGPDFInteger = 0
                if CGPDFDictionaryGetInteger(dict, "Width", &width),
                   CGPDFDictionaryGetInteger(dict, "Height", &height) {
                    found = min(width, height) >= 32 && max(width, height) >= 160
                } else {
                    found = inspect(dict, depth: depth + 1)
                }
                return !found
            }, nil)
            return found
        }
        var node = page.dictionary
        for _ in 0..<16 {
            guard let current = node else { return false }
            var resources: CGPDFDictionaryRef?
            if CGPDFDictionaryGetDictionary(current, "Resources", &resources) { return inspect(current, depth: 0) }
            if !CGPDFDictionaryGetDictionary(current, "Parent", &node) { return false }
        }
        return true
    }

    // PDFKit text bounds and Vision observations share a normalized, bottom-left
    // coordinate system after applying this transform, including on rotated pages.
    private struct PageGeometry {
        let size: CGSize
        let normalized: CGAffineTransform

        func pixels(_ longSide: Int) -> CGRect {
            let maxSide = max(size.width, size.height)
            let side = CGFloat(min(2048, longSide))
            return CGRect(x: 0, y: 0, width: (size.width / maxSide * side).rounded(),
                          height: (size.height / maxSide * side).rounded())
        }

        init?(_ page: CGPDFPage) {
            let rect = page.getBoxRect(.cropBox).standardized
            guard rect.width.isFinite, rect.height.isFinite, rect.width > 0, rect.height > 0,
                  rect.origin.x.isFinite, rect.origin.y.isFinite else { return nil }
            size = page.rotationAngle % 180 == 0 ? rect.size : CGSize(width: rect.height, height: rect.width)
            let transform = page.getDrawingTransform(.cropBox, rect: CGRect(origin: .zero, size: size),
                                                     rotate: 0, preserveAspectRatio: true)
            normalized = transform.concatenating(CGAffineTransform(scaleX: 1/size.width, y: 1/size.height))
            guard [normalized.a, normalized.b, normalized.c, normalized.d,
                   normalized.tx, normalized.ty].allSatisfy({ $0.isFinite }) else { return nil }
        }
    }

    static func image(_ page: CGPDFPage, longSide: Int = 2048, gray: Bool = false) -> CGImage? {
        guard case .image(let image) = raster(page, longSide: longSide, gray: gray, detectWhite: false) else { return nil }
        return image
    }

    private enum Raster { case image(CGImage), white }

    // Inspect only the existing bitmap. Never sample or threshold a possibly
    // faint scan, and ignore the unused byte of RGBX pixels.
    private static func isWhite(_ ctx: CGContext, gray: Bool) -> Bool {
        guard let data = ctx.data else { return false }
        for y in 0..<ctx.height {
            let row = data.advanced(by: y * ctx.bytesPerRow).assumingMemoryBound(to: UInt8.self)
            if gray {
                for x in 0..<ctx.width where row[x] != 255 { return false }
            } else {
                for x in stride(from: 0, to: ctx.width * 4, by: 4) {
                    if row[x] != 255 || row[x+1] != 255 || row[x+2] != 255 { return false }
                }
            }
        }
        return true
    }

    // Vision can load its models while the color page is still live. Supply
    // immutable, file-backed RGBX pixels instead of pinning the drawing
    // buffer in anonymous memory. Unlink before writing any page data. Never
    // map beyond bytes actually written, including on a full disk.
    private static func mappedPixels(_ ctx: CGContext) -> CGImage? {
        guard let base=ctx.data, let space=ctx.colorSpace,ctx.bitsPerPixel==32,
              ((ctx.width<=2048 && ctx.height<=2048) ||
               (ctx.width<=3072 && ctx.height<=1350 && ctx.width*ctx.height<=2048*2048)),
              ctx.bytesPerRow==ctx.width*4 else {return nil}
        ctx.flush()
        let length=ctx.bytesPerRow*ctx.height
        var name=FileManager.default.temporaryDirectory.appendingPathComponent("ShuyuRaster.XXXXXX").path.utf8CString
        let fd=name.withUnsafeMutableBufferPointer {mkstemp($0.baseAddress!)}
        guard fd>=0 else {return nil}
        defer {Darwin.close(fd)}
        guard name.withUnsafeBufferPointer({unlink($0.baseAddress!)})==0,
              fcntl(fd,F_SETFD,FD_CLOEXEC) != -1 else {return nil}
        var offset=0
        while offset<length {
            let n=Darwin.write(fd,base.advanced(by:offset),min(length-offset,256*1024))
            if n<0 && errno==EINTR {continue}
            guard n>0 else {return nil}
            offset+=n
        }
        guard let ptr=mmap(nil,length,PROT_READ,MAP_PRIVATE,fd,0),ptr != MAP_FAILED else {return nil}
        guard let provider=CGDataProvider(dataInfo:nil,data:ptr,size:length,releaseData:{ _,b,n in
            munmap(UnsafeMutableRawPointer(mutating:b),n)
        }) else {munmap(ptr,length);return nil}
        return CGImage(width:ctx.width,height:ctx.height,bitsPerComponent:ctx.bitsPerComponent,
                       bitsPerPixel:ctx.bitsPerPixel,bytesPerRow:ctx.bytesPerRow,space:space,
                       bitmapInfo:ctx.bitmapInfo,provider:provider,decode:nil,shouldInterpolate:true,
                       intent:.defaultIntent)
    }

    private static func raster(_ page: CGPDFPage, longSide: Int, gray: Bool, detectWhite: Bool,
                               fileBacked: Bool = false, proof: ProofCapture? = nil) -> Raster? {
        guard longSide > 0, let geometry = PageGeometry(page) else { return nil }
        let area = geometry.pixels(longSide)
        guard let ctx = render(page, geometry, area: area, crop: area, gray: gray) else { return nil }
        if let proof { proof.image = proofImageEvidence(ctx) }
        if detectWhite && isWhite(ctx, gray: gray) { return .white }
        if fileBacked,ctx.bytesPerRow*ctx.height>=2*1024*1024,let image=mappedPixels(ctx) {
            return .image(image)
        }
        return ctx.makeImage().map(Raster.image)
    }

    // Crop in page pixels, without stretching the selected strip to a new DPI.
    private static func render(_ page: CGPDFPage, _ geometry: PageGeometry, area: CGRect, crop: CGRect,
                               gray: Bool) -> CGContext? {
        let width = Int(crop.width), height = Int(crop.height)
        guard width > 0, height > 0,
              let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                  bytesPerRow: gray ? width : width * 4,
                                  space: gray ? CGColorSpaceCreateDeviceGray() : CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: (gray ? CGImageAlphaInfo.none : .noneSkipLast).rawValue) else { return nil }
        ctx.setFillColor(gray: 1, alpha: 1)
        ctx.fill(CGRect(origin:.zero,size:crop.size))
        // CGPDFPageGetDrawingTransform may only center small pages in a larger
        // target. Explicit scaling makes the content fill the bounded bitmap.
        ctx.translateBy(x: -crop.minX, y: -crop.minY)
        ctx.scaleBy(x: area.width, y: area.height)
        ctx.concatenate(geometry.normalized)
        ctx.drawPDFPage(page)
        return ctx
    }
}

// Optical proofreading runs in a separate, explicitly requested queue. Each
// worker sees one original PDF page at one scale. Only text and coordinates
// cross the private pipe. No page bitmap is retained or sent to the host.
extension BookSource {
    private final class ProofCapture {
        var raw = [Line]()
        var image = [String:Any]()
    }

    // These sampled ratios describe the image, never decide whether ink can
    // be discarded. Only the exhaustive RGB white test can declare a blank.
    private static func proofImageEvidence(_ ctx: CGContext) -> [String:Any] {
        guard ctx.bitsPerPixel == 32, let data = ctx.data else { return [:] }
        var samples = 0, ink = 0, gray = 0, dark = 0, color = 0, central = 0, centralDark = 0
        for y in stride(from:1,to:ctx.height,by:4) {
            let row = data.advanced(by:y*ctx.bytesPerRow).assumingMemoryBound(to:UInt8.self)
            for x in stride(from:1,to:ctx.width,by:4) {
                let r = Int(row[4*x]), g = Int(row[4*x+1]), b = Int(row[4*x+2])
                let luminance = (54*r + 183*g + 19*b) >> 8
                samples += 1
                if luminance < 245 { ink += 1 }
                if luminance < 80 { dark += 1 } else if luminance < 210 { gray += 1 }
                if max(r,g,b)-min(r,g,b) > 24 { color += 1 }
                if x >= ctx.width/4 && x < 3*ctx.width/4 && y >= ctx.height/4 && y < 3*ctx.height/4 {
                    central += 1
                    if luminance < 80 { centralDark += 1 }
                }
            }
        }
        func ratio(_ n: Int) -> Double { Double(n)/Double(max(1,samples)) }
        return ["width":ctx.width,"height":ctx.height,"samples":samples,"ink":ratio(ink),
                "gray":ratio(gray),"dark":ratio(dark),"color":ratio(color),
                "centralDark":Double(centralDark)/Double(max(1,central))]
    }

    private static func proofImageKind(_ output: Output, page: Int, evidence: [String:Any]) -> String {
        if output.pageType != "scan" { return output.pageType }
        let dark = evidence["dark"] as? Double ?? 0, center = evidence["centralDark"] as? Double ?? 0
        let color = evidence["color"] as? Double ?? 0, ink = evidence["ink"] as? Double ?? 1
        if page <= 2 && color > 0.16 && ink > 0.35 { return "coverCandidate" }
        if (output.layout?.count ?? 0) <= 4 {
            if ink < 0.04 && dark < 0.01 { return "faint" }
            // A dense central image with open margins is only a possible
            // portrait. No identity or content is inferred from the image.
            if center > 0.25 && dark > 0.06 && center > dark*1.8 { return "portraitCandidate" }
            if output.kind == "artwork" || output.text.isEmpty { return "artwork" }
        }
        return "scan"
    }

    private struct ProofLine: Codable {
        let text: String
        let box: [Double]
        let confidence: Double
        var x: Double { box[0] }
        var y: Double { box[1] + h/2 }
        var w: Double { box[2] }
        var h: Double { box[3] }
        var valid: Bool {
            box.count == 4 && box.allSatisfy { $0.isFinite && (0...1).contains($0) } &&
                w > 0 && h > 0 && x+w <= 1.00002 && box[1]+h <= 1.00002 &&
                (0...1).contains(confidence) && !text.isEmpty && !text.contains(where:\.isNewline)
        }
        func close(to other: Self) -> Bool {
            abs(y-other.y) <= min(h,other.h)*0.38 && abs(x-other.x) <= 0.035 &&
                abs((x+w)-(other.x+other.w)) <= 0.045
        }
    }

    private struct ProofRegion: Codable {
        let page, part, side: Int
        let rect: [Double]
        let lines: [ProofLine]

        static func read(_ record: [String:Any]) throws -> Self {
            let data = try JSONSerialization.data(withJSONObject:record)
            guard data.count <= 2*1024*1024 else { throw BookFailure("本页复核数据过大，已保留原版") }
            let r = try JSONDecoder().decode(Self.self,from:data)
            guard (0...6).contains(r.part), r.rect.count == 4, r.lines.count <= 1024,
                  r.lines.allSatisfy(\.valid), r.side == BookSource.proofSide(r.part),
                  r.rect.allSatisfy({ (0...1).contains($0) }) else { throw BookFailure("复核分区坐标无效") }
            return r
        }
    }

    private static func proofSide(_ part: Int) -> Int { part == 0 ? 2048 : part <= 3 ? 3072 : 2688 }

    private static func proofRows(_ raw: [Line]) throws -> [ProofLine] {
        guard raw.count <= 1024 else { throw BookFailure("复核行数超出上限，请查看原页") }
        return try topDown(raw).map { item in
            guard let b = aligned(item.text,[item])?.boxes.first, let score = item.confidence else {
                throw BookFailure("原页识别行缺少坐标，请对照原版")
            }
            return ProofLine(text:item.text,box:b,confidence:Double(score))
        }
    }

    private static func proofObject<T: Encodable>(_ item: T) throws -> [String:Any] {
        let data = try JSONEncoder().encode(item)
        guard data.count <= 1024*1024, let value = try JSONSerialization.jsonObject(with:data) as? [String:Any]
        else { throw BookFailure("本页复核数据超限，请查看原页") }
        return value
    }

    // part 0 is the unchanged 2048 RGB whole page. Parts 1...3 divide the
    // original PDF into overlapping bands. A contested band may be reread
    // at a second independent scale in a fresh process (parts 4...6).
    func proof(page: Int, part: Int, allowOCR: (Int) -> Bool) throws -> [String:Any] {
        guard !lock.withLock({ cancelled }) else { throw CancellationError() }
        guard let pdf = document, let url = fileURL, (1...pdf.pageCount).contains(page),
              (0...6).contains(part), let source = pageWindow.page(in:pdf,url:url,index:page-1),
              let ref = source.pageRef, let geometry = PageGeometry(ref) else { throw BookFailure("复核原页读取失败") }
        let side = Self.proofSide(part)
        if part == 0 {
            let capture = ProofCapture()
            let output = try extract(source,force:false,deferOCR:false,fullOnly:true,proof:capture,allowOCR:allowOCR)
            let raw = try Self.proofRows(capture.raw)
            var record = try Self.proofObject(ProofRegion(page:page,part:0,side:side,rect:[0,0,1,1],lines:raw))
            var baseline = try Self.proofObject(output)
            let boxes = output.layout ?? []
            let labels = output.text.components(separatedBy:"\n")
            baseline["scores"] = boxes.enumerated().map { index, box -> Any in
                guard index < labels.count,
                      let row = raw.first(where:{ $0.box == box && $0.text == labels[index] }) else { return NSNull() }
                return row.confidence
            }
            capture.image["kind"] = Self.proofImageKind(output,page:page,evidence:capture.image)
            record["image"] = capture.image
            record["baseline"] = baseline
            record["parts"] = ["scan","mixed"].contains(output.pageType) ? 3 : 0
            return record
        }
        let scale = CGFloat(side)/max(geometry.size.width,geometry.size.height)
        let area = CGRect(x:0,y:0,width:(geometry.size.width*scale).rounded(),height:(geometry.size.height*scale).rounded())
        let i = CGFloat((part-1)%3), overlap: CGFloat = part <= 3 ? 0.042 : 0.048
        let top = max(0,(area.height*(i/3-overlap)).rounded(.down))
        let end = min(area.height,(area.height*((i+1)/3+overlap)).rounded(.up))
        let crop = CGRect(x:0,y:area.height-end,width:area.width,height:end-top)
        guard area.contains(crop), crop.width*crop.height <= 2048*2048 else { throw DeferredOCR() }
        try checkBudget(crop,gray:false,allowOCR)
        let region = CGRect(x:0,y:crop.minY/area.height,width:1,height:crop.height/area.height)
        let observations = try autoreleasepool { () throws -> [Line] in
            let image = autoreleasepool { () -> CGImage? in
                guard let ctx = Self.render(ref,geometry,area:area,crop:crop,gray:false) else { return nil }
                return Self.mappedPixels(ctx) ?? ctx.makeImage()
            }
            guard let image else { throw BookFailure("复核分区无法绘制，已保留原版") }
            return try recognize(image,in:region)
        }
        let r = ProofRegion(page:page,part:part,side:side,
                            rect:[0,Double(top/area.height),1,Double(region.height)],
                            lines:try Self.proofRows(observations))
        return try Self.proofObject(r)
    }

    private struct ProofDifference {
        let part, index: Int
        let line: ProofLine
        let kind: String
        var actionable: Bool { kind == "replace" || kind == "insert" }
    }

    private static let proofAgreement = 0.90

    // Allow one internal optical change only. Never infer spelling from
    // context, normalize spaces, renumber notes or rewrite punctuation.
    private static func singleGlyphChange(_ original: String, _ observed: String) -> Bool {
        let a = Array(original), b = Array(observed)
        guard min(a.count,b.count) >= 6, max(a.count,b.count) <= 200, abs(a.count-b.count) <= 1 else { return false }
        let left = zip(a,b).prefix(while: { $0 == $1 }).count
        let right = zip(a.dropFirst(left).reversed(),b.dropFirst(left).reversed()).prefix(while: { $0 == $1 }).count
        guard left >= 2, right >= 2, max(a.count,b.count)-left-right == 1 else { return false }
        // An isolated glyph present on the original must never disappear
        // merely because both crops missed it. Only consider a doubled glyph.
        if a.count > b.count && a[left] != a[left-1] && a[left] != a[left+1] { return false }
        for chars in [a,b] where chars.count > left+right {
            guard !chars[left].isNumber, String(chars[left]).range(of:#"^\p{Han}$"#,options:.regularExpression) != nil
            else { return false }
        }
        return true
    }

    private static func acceptedRows(_ row: [String:Any]) -> [ProofLine] {
        guard let text = row["text"] as? String, let boxes = row["layout"] as? [[Double]],
              let scores = row["scores"] as? [Any], scores.count == boxes.count, boxes.count <= 512 else { return [] }
        let texts = text.components(separatedBy:"\n")
        guard texts.count == boxes.count else { return [] }
        let lines = boxes.indices.map {
            ProofLine(text:texts[$0],box:boxes[$0],confidence:(scores[$0] as? NSNumber)?.doubleValue ?? 0)
        }
        guard lines.allSatisfy(\.valid), zip(lines,lines.dropFirst()).allSatisfy({ $1.y > $0.y }) else { return [] }
        return lines
    }

    private static func insertion(_ line: ProofLine, at i: Int, baseline: [ProofLine], in region: ProofRegion) -> Bool {
        guard i > 0, i < baseline.count, compact(line.text).count >= 5 else { return false }
        let above = baseline[i-1], below = baseline[i]
        let pitch = (below.y-above.y)/2
        guard (0.008...0.04).contains(pitch), abs(line.y-above.y-pitch) <= 0.24*pitch,
              line.h >= pitch*0.4, line.h <= pitch*1.55, abs(line.x-above.x) < 0.06,
              abs(below.x-above.x) < 0.06 else { return false }
        for anchor in [above,below] {
            let hits = region.lines.filter { anchor.close(to:$0) }
            guard hits.count == 1, let hit = hits.first, hit.confidence >= 0.45,
                  compact(hit.text) == compact(anchor.text) else { return false }
        }
        // A run of notes must still form a consecutive sequence. A plain
        // Arabic numeral cannot be silently substituted for a circled glyph.
        let markers = [above,line,below].map { circle(compact($0.text)) }
        if markers.contains(where:{ $0 != nil }) {
            guard let n = markers[0], markers[1] == n+1, markers[2] == n+2 else { return false }
        } else if line.text.first?.isNumber == true { return false }
        return true
    }

    private static func differences(_ region: ProofRegion, baseline: [ProofLine]) -> [ProofDifference] {
        var found = [ProofDifference]()
        for line in region.lines {
            // Each row has one owner, even when visible in adjacent crops.
            guard min(2,Int(line.y*3)) == region.part-1 else { continue }
            let eligible = line.confidence >= proofAgreement && line.w > 0.06 && line.h <= 0.065
                && !damaged(line.text) && !isFolio(line.text) && (2...200).contains(line.text.count)
            let matches = baseline.indices.filter { baseline[$0].close(to:line) }
            let index: Int, kind: String
            if matches.count == 1, let i = matches.first {
                index = i
                let orig = baseline[i]
                if compact(orig.text) == compact(line.text) { continue }
                kind = eligible && (0.45..<0.8).contains(orig.confidence) &&
                    singleGlyphChange(orig.text,line.text) ? "replace" : "conflict"
            } else {
                index = baseline.firstIndex { $0.y > line.y } ?? baseline.count
                kind = eligible && matches.isEmpty && insertion(line,at:index,baseline:baseline,in:region)
                    ? "insert" : "alignment"
            }
            found.append(ProofDifference(part:region.part,index:index,line:line,kind:kind))
        }
        return found
    }

    // Missing observations are evidence of uncertainty, never instructions
    // to delete a row. Equal dialogue at distinct positions is intentional.
    private static func proofWarnings(_ baseline: [ProofLine], regions: [ProofRegion]) -> [[String:Any]] {
        var issues = [[String:Any]]()
        let tiles = regions.filter { (1...3).contains($0.part) }
        for (i,row) in baseline.enumerated() {
            let hits = tiles.flatMap { tile in tile.lines.filter { row.close(to:$0) } }
            var kinds = [String]()
            if hits.isEmpty { kinds.append("missingCoverage") }
            if Set(hits.map { compact($0.text) }).count > 1 { kinds.append("seamConflict") }
            if i > 0 {
                let previous = baseline[i-1]
                if row.close(to:previous) && compact(row.text) == compact(previous.text) {
                    kinds.append("overlapDuplicate")
                }
                if let a = circle(compact(previous.text)), let b = circle(compact(row.text)),
                   abs(row.x-previous.x) < 0.04, b != a+1 { kinds.append("footnoteSequence") }
            }
            for kind in kinds {
                let sources = tiles.filter { tile in tile.lines.contains { row.close(to:$0) } }
                issues.append(["kind":kind,"line":i+1,"box":row.box,"parts":[0]+sources.map(\.part),
                               "scores":[row.confidence]+sources.map { tile in
                                   tile.lines.first(where:{ row.close(to:$0) })?.confidence ?? 0
                               }])
            }
        }
        return issues
    }

    // A weak crop can locate a missing row even if its transcription is
    // unusable. Collect another observation without making the row actionable.
    private static func needsGapEvidence(_ d: ProofDifference, baseline: [ProofLine]) -> Bool {
        let line = d.line
        guard d.kind == "alignment", (0.104...0.914).contains(line.y),
              line.w >= 0.035, line.h <= 0.065, !isFolio(line.text),
              (2...200).contains(compact(line.text).count),
              line.text.contains(where:\.isLetter) else { return false }
        // A line split or clipped horizontally still covers the same row.
        return !baseline.contains { abs($0.y-line.y) <= 0.55*max($0.h,line.h) }
    }

    // One additional read per affected band, at most three per scan.
    static func proofConfirmations(_ records: [[String:Any]]) -> [Int] {
        guard let first = records.first, let row = first["baseline"] as? [String:Any],
              (first["image"] as? [String:Any])?["kind"] as? String == "scan",
              row["pageType"] as? String == "scan" else { return [] }
        let baseline = acceptedRows(row)
        guard baseline.count >= 3 else { return [] }
        var parts = Set<Int>()
        for record in records.dropFirst() {
            guard let region = try? ProofRegion.read(record), (1...3).contains(region.part) else { continue }
            let needsConfirmation = differences(region,baseline:baseline).contains {
                $0.actionable || needsGapEvidence($0,baseline:baseline)
            }
            if needsConfirmation { parts.insert(region.part+3) }
        }
        return parts.sorted()
    }

    static func finishProof(_ records: [[String:Any]], prior: [String:Any]? = nil) throws -> [String:Any] {
        guard let first = records.first, let n = first["parts"] as? Int, n == 0 || n == 3,
              (1...7).contains(records.count), let base = first["baseline"] as? [String:Any],
              let original = base["text"] as? String, let image = first["image"] as? [String:Any],
              let kind = image["kind"] as? String else { throw BookFailure("复核缺少原始识别") }
        let regions = try records.map(ProofRegion.read)
        guard let type = base["pageType"] as? String, n == (["scan","mixed"].contains(type) ? 3 : 0),
              regions.map(\.part) == Array(0...n) + proofConfirmations(Array(records.prefix(n+1))),
              regions.allSatisfy({ $0.page == regions[0].page }) else { throw BookFailure("复核分区不完整，请重试") }
        var output = base
        let baseline = acceptedRows(base)
        var edits = [[String:Any]](), issues = [[String:Any]]()
        let work = type == "scan" && kind == "scan" && baseline.count >= 3
        let diff = work ? regions.filter { (1...3).contains($0.part) }.flatMap { differences($0,baseline:baseline) } : []
        let counts = Dictionary(grouping:diff,by:\.index)
        var revised = baseline
        for d in diff.sorted(by:{ $0.index > $1.index }) {
            var entry: [String:Any] = ["kind":d.kind,"line":d.index+1,"box":d.line.box,
                                       "parts":[d.part],"scores":[d.line.confidence],"candidate":d.line.text]
            let supporting = regions.first { $0.part == d.part+3 }
            let matches = supporting?.lines.filter { $0.close(to:d.line) } ?? []
            let conflict = regions.dropFirst().contains { region in
                region.lines.contains { d.line.close(to:$0) && compact($0.text) != compact(d.line.text) }
            }
            guard d.actionable, counts[d.index]?.count == 1, !conflict, let supporting,
                  matches.count == 1, let other = matches.first, other.confidence >= proofAgreement,
                  other.text == d.line.text,
                  d.kind != "insert" || insertion(other,at:d.index,baseline:baseline,in:supporting)
            else {
                if d.actionable { entry["kind"] = "unconfirmed" }
                issues.append(entry)
                continue
            }
            entry.removeValue(forKey:"candidate")
            entry["parts"] = [d.part,supporting.part]
            entry["scores"] = [d.line.confidence,other.confidence]
            entry["before"] = d.kind == "insert" ? "" : baseline[d.index].text
            entry["after"] = d.line.text
            let box = d.kind == "insert" ? d.line.box : baseline[d.index].box
            let next = ProofLine(text:d.line.text,box:box,confidence:min(d.line.confidence,other.confidence))
            if d.kind == "insert" { revised.insert(next,at:d.index) } else { revised[d.index] = next }
            edits.append(entry)
        }
        if !edits.isEmpty {
            output["text"] = revised.map(\.text).joined(separator:"\n")
            output["layout"] = revised.map(\.box)
            output["scores"] = revised.map(\.confidence)
            output["confidence"] = revised.map(\.confidence).min()
        }
        if work {
            issues.append(contentsOf:proofWarnings(baseline,regions:regions))
        } else if kind != "text" && kind != "blank" {
            let issue = kind == "scan" ? (baseline.isEmpty ? "layoutOrOrder" : "sparse") : kind
            issues.append(["kind":issue,"line":0,"box":[0,0,1,1],"parts":Array(0...n)])
        }
        // Keep all disagreements in the private audit, including weak
        // detections. Do not turn every low-scoring variant into a page alarm.
        if issues.contains(where:{ item in
            guard let scores = item["scores"] as? [Double], let score = scores.first else { return true }
            return score >= proofAgreement || item["kind"] as? String == "footnoteSequence"
        }) {
            output["review"] = true
            if (output["reason"] as? String ?? "").isEmpty { output["reason"] = "分区复核存在差异，请对照原页" }
        }
        var proof: [String:Any] = ["version":1,"page":regions[0].page,"baseline":base,"image":image,
                                  "scores":output.removeValue(forKey:"scores") ?? [],
                                  "regions":try regions.map { try proofObject($0) },
                                  "changes":Array(edits.reversed()),"issues":Array(issues.reversed())]
        if let text = prior?["text"] as? String { proof["priorMatches"] = text == original }
        output["proof"] = proof
        return output
    }
}

// A flat PDF page tree can make Core Graphics instantiate thousands of earlier
// page dictionaries to resolve a single late page. Give PDFKit a private view
// with the requested run first. Keep all original objects, offsets, parents,
// resources, page boxes and text streams intact. Never use this view for
// metadata, outlines, destinations, file export or the user's page numbers.
struct PDFPageWindow {
    private var view: PDFDocument?
    private(set) var offset = 0
    private var unsupported = false

    mutating func page(in original: PDFDocument, url: URL, index: Int) -> PDFPage? {
        let total = original.pageCount
        guard index >= 0, index < total else { return nil }
        if let view, index >= offset, index-offset < 24, let page=view.page(at:index-offset) {
            return page
        }
        view=nil
        offset=0
        if !unsupported && index >= 96 && total <= 32768 && !original.isEncrypted,
           Self.directLeaves(original,index:index,count:total),
           let mapped=Self.rebased(url, index:index, count:total),
           let doc=PDFDocument(data:mapped), doc.pageCount==total, !doc.isLocked,
           let page=doc.page(at:0), page.pageRef != nil {
            view=doc
            offset=index
            return page
        }
        if index>=96 {unsupported=true}
        return original.page(at:index)
    }

    // Resolve just the candidate leaf dictionaries through the original
    // catalog. The public page(at:) API would visit the entire prefix.
    private static func directLeaves(_ doc:PDFDocument,index:Int,count:Int) -> Bool {
        var root:CGPDFDictionaryRef?, kids:CGPDFArrayRef?
        guard let catalog=doc.documentRef?.catalog,
              CGPDFDictionaryGetDictionary(catalog,"Pages",&root),let root,
              CGPDFDictionaryGetArray(root,"Kids",&kids),let kids,
              CGPDFArrayGetCount(kids)==count else {return false}
        for n in index..<min(index+24,count) {
            var leaf:CGPDFDictionaryRef?, type:UnsafePointer<CChar>?
            guard CGPDFArrayGetDictionary(kids,n,&leaf),let leaf,
                  CGPDFDictionaryGetName(leaf,"Type",&type),let type,
                  strcmp(type,"Page")==0 else {return false}
        }
        return true
    }

    private static func rebased(_ url:URL, index:Int, count:Int) -> Data? {
        guard url.isFileURL, let file=try? FileHandle(forReadingFrom:url) else {return nil}
        defer {try? file.close()}
        guard let size=try? file.seekToEnd(), size>64, size<=256*1024*1024 else {return nil}
        let length=Int(size)
        // The descriptor is read-only. Only pages touched by the small index
        // rotation become private dirty memory. All content is demand-paged.
        guard let ptr=mmap(nil,length,PROT_READ|PROT_WRITE,MAP_PRIVATE,file.fileDescriptor,0),
              ptr != MAP_FAILED else {return nil}
        let bytes=UnsafeRawBufferPointer(start:ptr,count:length)
        var reader=FlatPageIndex(bytes:bytes)
        guard let span=try? reader.locate(index:index,count:count) else {
            munmap(ptr,length)
            return nil
        }
        // Rotate the original references and boundary whitespace verbatim.
        // No offset into the file moves, including the xref and stream bytes.
        let prefix=Array(bytes[span.start..<span.breakAt])
        let space=Array(bytes[span.breakAt..<span.pivot])
        let suffix=span.end-span.pivot
        let dest=ptr.advanced(by:span.start)
        memmove(dest,ptr.advanced(by:span.pivot),suffix)
        space.withUnsafeBytes { dest.advanced(by:suffix).copyMemory(from:$0.baseAddress!,byteCount:$0.count) }
        prefix.withUnsafeBytes { dest.advanced(by:suffix+space.count).copyMemory(from:$0.baseAddress!,byteCount:$0.count) }
        return Data(bytesNoCopy:ptr,count:length,deallocator:.unmap)
    }
}

// A deliberately narrow fast path. Only a single classic xref and plain
// Catalog / Pages dictionaries are accepted. Reject revisions, encryption,
// forms, streams as root objects, inherited attributes, indirect arrays and
// any syntax we cannot prove safe. PDFKit always handles the original on miss.
private struct FlatPageIndex {
    let bytes:UnsafeRawBufferPointer
    var pos=0
    enum Miss:Error {case unsupported}
    typealias Span=(start:Int,breakAt:Int,pivot:Int,end:Int)
    private mutating func whitespace() {
        while pos<bytes.count {
            switch bytes[pos] {case 9,10,12,13,32:pos+=1; default:return}
        }
    }
    private mutating func take(_ word:StaticString) -> Bool {
        whitespace()
        let n=word.utf8CodeUnitCount
        guard pos+n<=bytes.count, memcmp(bytes.baseAddress!.advanced(by:pos),word.utf8Start,n)==0 else {return false}
        pos+=n
        return true
    }
    private mutating func need(_ word:StaticString) throws {
        if !take(word) {throw Miss.unsupported}
    }
    private mutating func number() throws -> Int {
        whitespace()
        var value=0
        let start=pos
        while pos<bytes.count && (48...57).contains(bytes[pos]) {
            guard pos-start<10 else {throw Miss.unsupported}
            value=value*10+Int(bytes[pos]-48)
            pos+=1
        }
        guard pos>start else {throw Miss.unsupported}
        return value
    }
    private mutating func ref() throws -> Int {
        let id=try number()
        guard id>0, try number()==0 else {throw Miss.unsupported}
        try need("R")
        return id
    }
    private mutating func object(_ id:Int, table:Int, entries:Int, before:Int) throws {
        guard id>0, id<entries else {throw Miss.unsupported}
        pos=table+20*id
        let start=pos
        let offset=try number()
        guard offset>0, offset<before, pos==start+10 else {throw Miss.unsupported}
        try need("00000 n")
        pos=offset
        guard try number()==id,try number()==0 else {throw Miss.unsupported}
        try need("obj");try need("<<")
    }
    mutating func locate(index:Int,count:Int) throws -> Span {
        guard index>0, index<count, take("%PDF-") else {throw Miss.unsupported}
        // Locate the actual trailer via startxref, never a matching string
        // in a stream or a comment. No rewriting a signed/updated file.
        var tail=bytes.count-1
        while tail>max(0,bytes.count-128) && bytes[tail] != 115 {tail-=1}
        pos=tail
        try need("startxref")
        let xref=try number()
        try need("%%EOF");whitespace()
        guard pos==bytes.count, xref>0, xref<tail else {throw Miss.unsupported}
        pos=xref
        try need("xref")
        guard try number()==0 else {throw Miss.unsupported}
        let entries=try number()
        whitespace()
        let table=pos
        guard entries>count, entries<=(tail-table)/20 else {throw Miss.unsupported}
        pos=table+20*entries
        try need("trailer");try need("<<")
        var root=0,sized=false
        while !take(">>") {
            if root==0 && take("/Root") { root=try ref() }
            else if !sized && take("/Size") {guard try number()==entries else {throw Miss.unsupported};sized=true}
            else if take("/Info") {_=try ref()}
            else if take("/ID") {
                try need("[")
                for _ in 0..<2 {
                    try need("<")
                    let start=pos
                    while pos<tail && pos-start<128 {
                        let b=bytes[pos]
                        if !(48...57).contains(b) && !(65...70).contains(b) && !(97...102).contains(b) {break}
                        pos+=1
                    }
                    try need(">")
                }
                try need("]")
            } else {throw Miss.unsupported}
        }
        whitespace()
        guard pos==tail,sized else {throw Miss.unsupported}
        try object(root,table:table,entries:entries,before:xref)
        var catalog=false, tree=0
        while !take(">>") {
            if !catalog && take("/Type") {try need("/Catalog");catalog=true}
            else if tree==0 && take("/Pages") {tree=try ref()}
            else if take("/Outlines") {_=try ref()}
            else {throw Miss.unsupported}
        }
        try need("endobj")
        guard catalog else {throw Miss.unsupported}
        try object(tree,table:table,entries:entries,before:xref)
        var pages=false,counted=false,span:Span?
        while !take(">>") {
            if !pages && take("/Type") {try need("/Pages");pages=true}
            else if !counted && take("/Count") {guard try number()==count else {throw Miss.unsupported};counted=true}
            else if span==nil && take("/Kids") {
                try need("[");whitespace()
                let start=pos
                var boundary=0, pivot=0
                var seen=Set<Int>()
                for i in 0..<count {
                    let last=pos
                    whitespace()
                    guard i==0 || pos>last else {throw Miss.unsupported}
                    if i==index {boundary=last;pivot=pos}
                    let id=try ref()
                    guard id<entries, id != root, id != tree, seen.insert(id).inserted,
                          pos-start<=768*1024 else {throw Miss.unsupported}
                }
                span=(start,boundary,pivot,pos)
                try need("]")
            } else {throw Miss.unsupported}
        }
        try need("endobj")
        guard pages,counted,pos<=xref,let span else {throw Miss.unsupported}
        return span
    }
}
