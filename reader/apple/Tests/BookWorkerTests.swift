import AppKit
import PDFKit

extension BookSource {
    static func verifyScanRepair() throws {
        func note(_ text: String, _ i: Int, _ score: Float = 1) -> Line {
            Line(text:text,box:CGRect(x:0.09,y:0.28-CGFloat(i)*0.016,width:0.60,height:0.015),
                 confidence:score)
        }
        let rows = Array("①②③④⑤⑥⑦").enumerated().map { i,marker in
            note("\(marker)保持  每行的文字与顺序",i,i == 3 ? 0.25 : 1)
        }
        var baseline = merge(rows,embedded:[],native:"",nativeLines:[])
        baseline.pageType = "scan"
        baseline.repair = missingLine(baseline,observations:rows)
        let request = baseline.repair!
        let encoded = try JSONEncoder().encode(baseline)
        let original = try JSONSerialization.jsonObject(with:encoded) as! [String:Any]
        precondition(request.index == 3 && request.marker == 0x2463)
        let recovered = note(rows[3].text,3)
        let candidate = confirmed([rows[4],recovered,rows[2]],request:request)
        var repaired = original
        precondition(applyRepair(candidate,to:&repaired))
        precondition(repaired["text"] as? String == rows.map(\.text).joined(separator:"\n"))
        precondition(repaired["review"] as? Bool == true && repaired["repair"] == nil)
        var layout = repaired["layout"] as! [[Double]]
        layout.remove(at:request.index)
        precondition(layout == baseline.layout!)
        precondition(!applyRepair(candidate,to:&repaired))
        for invalid in [
            [rows[2],rows[3],rows[4]], // weak
            [rows[2],note("⑤不能跳号补入正文",3),rows[4]],
            [rows[2],note("4不能更换编号格式",3),rows[4]],
            [rows[2],note("④不能凭空增加数字123",3),rows[4]],
            [rows[2],recovered,rows[5]], // mismatched anchor
            [rows[2],recovered,rows[4],recovered], // crowded gap
            [rows[2],note(rows[3].text,4),rows[4]]
        ] {
            let result = confirmed(invalid,request:request)
            var unchanged = original
            precondition(result.isEmpty && !applyRepair(result,to:&unchanged))
            precondition(unchanged["text"] as? String == baseline.text && unchanged["repair"] == nil)
        }
        let fair=note(rows[3].text,3,0.5)
        let triple=[rows[2],fair,rows[4]]
        precondition(confirmed(triple,request:request).isEmpty)
        precondition(confirmed(triple,request:request,second:[note(rows[3].text+"一",3,0.5)]).isEmpty)
        precondition(confirmed(triple,request:request,second:[fair,fair]).isEmpty)
        var both=original
        precondition(applyRepair(confirmed(triple,request:request,second:[fair]),to:&both))
        precondition((both["text"] as? String)==repaired["text"] as? String)
        var mixed = baseline
        mixed.pageType = "mixed"
        precondition(missingLine(mixed,observations:rows) == nil)
        precondition(missingLine(baseline,observations:rows + [rows[3]]) == nil)
        var shifted = original
        shifted["text"] = baseline.text.replacingOccurrences(of:"③",with:"⑧")
        precondition(!applyRepair(candidate,to:&shifted))
        let repeatRows = (0..<7).map { note("反复的对白必须保留", $0, $0 == 3 ? 0.25 : 1) }
        var prose = merge(repeatRows,embedded:[],native:"",nativeLines:[])
        prose.pageType = "scan"
        let repeatRequest = missingLine(prose,observations:repeatRows)!
        precondition(!confirmed([repeatRows[2],note(repeatRows[3].text,3),repeatRows[4]],request:repeatRequest).isEmpty)
        print("PASS precise single scan insertion, unchanged anchors, confidence, numbering and private request removal")
    }

    static func verifyScanBands() throws {
        let preview = CGContext(data:nil,width:344,height:512,bitsPerComponent:8,bytesPerRow:344,
                                space:CGColorSpaceCreateDeviceGray(),bitmapInfo:CGImageAlphaInfo.none.rawValue)!
        let small = CGRect(x:0,y:0,width:344,height:512), area = CGRect(x:0,y:0,width:1376,height:2048)
        preview.setFillColor(gray:1,alpha:1)
        preview.fill(small)
        preview.setFillColor(gray:0,alpha:1)
        preview.fill(CGRect(x:0,y:0,width:2,height:512)) // dark scanner edge
        preview.fill(CGRect(x:163,y:30,width:7,height:5)) // folio
        for n in 0..<30 { preview.fill(CGRect(x:30,y:462-n*14,width:270,height:8)) }
        preview.fill(CGRect(x:327,y:462,width:1,height:1)) // isolated scan speck
        precondition(inkRows(preview,crop:small,area:small) == nil)
        let rows = inkRows(preview,crop:small,area:small,scan:true)!
        let strips = scanStrips(rows,area:area)!
        precondition(rows.count == 31 && strips.count == 3)
        precondition(strips.reduce(CGRect.null) { $0.union($1) } == area)
        var joined = [Line]()
        for crop in strips {
            precondition(crop == crop.integral && crop.width == area.width && crop.height <= area.height * 0.5)
            let region = CGRect(x:0,y:crop.minY/area.height,width:1,height:crop.height/area.height)
            let expected = rows.filter { region.contains($0) }
            var tile = expected.map { Line(text:$0.midY < 0.1 ? "12" : "重复的对白",box:$0,confidence:1) }
            if !joined.isEmpty {
                precondition(tile.first?.box == joined.last?.box)
                var conflict = tile
                conflict[0] = Line(text:"接缝冲突",box:tile[0].box,confidence:1)
                precondition(joinScan(joined,conflict,expected:expected) == nil)
                precondition(joinScan(joined,Array(tile.dropFirst()),expected:expected) == nil)
            }
            let next = joinScan(joined,tile,expected:expected)!
            tile[1].confidence = 0.6
            precondition(joinScan(joined,tile,expected:expected) == nil)
            joined = next
        }
        precondition(joined.map(\.box) == rows && joined.last?.text == "12")
        precondition(scanStrips(Array(rows.prefix(5)),area:area) == nil)
        // A rejected first strip must yield before Vision and before any
        // page is committed. A fresh full-page retry still budgets 2048 RGB.
        let bytes = NSMutableData()
        var box = small
        let pdf = CGContext(consumer:CGDataConsumer(data:bytes)!,mediaBox:&box,nil)!
        pdf.beginPDFPage(nil)
        pdf.draw(preview.makeImage()!,in:small)
        pdf.endPDFPage()
        pdf.closePDF()
        let original = PDFDocument(data:bytes as Data)!
        let source = BookSource(token:UUID())
        defer { source.close() }
        for direct in [false,true] {
            var allocations = [Int]()
            do {
                _ = try source.extract(original.page(at:0),force:false,deferOCR:false,fullOnly:direct) { size in
                    allocations.append(size)
                    return size == 344 * 512
                }
                preconditionFailure("unexpected recognition despite denied RGB budget")
            } catch is DeferredOCR {}
            if direct { precondition(allocations == [1376*2048*4]) }
            else {
                precondition(allocations.count == 2 && allocations[0] == 344 * 512)
                precondition(allocations[1] <= 1376 * 1024 * 4)
            }
        }
        preview.fill(CGRect(x:172,y:30,width:20,height:432))
        precondition(inkRows(preview,crop:small,area:small,scan:true) == nil)
        print("PASS overlapping scan strips cover every line, repeated dialogue, short folio and conflict fallback")
    }

    static func verifyMappedRaster() {
        let ctx = CGContext(data:nil,width:719,height:816,bitsPerComponent:8,bytesPerRow:719*4,
                            space:CGColorSpaceCreateDeviceRGB(),bitmapInfo:CGImageAlphaInfo.noneSkipLast.rawValue)!
        for n in 0..<816 {
            ctx.setFillColor(red:CGFloat(n%256)/255,green:CGFloat(n%37)/36,blue:0.61,alpha:1)
            ctx.fill(CGRect(x:0,y:n,width:719,height:1))
        }
        let old = ctx.makeImage()!, mapped = mappedPixels(ctx)!
        ctx.clear(CGRect(x:0,y:0,width:719,height:816))
        precondition(mapped.width==old.width && mapped.height==old.height && mapped.bytesPerRow==old.bytesPerRow)
        precondition(mapped.bitmapInfo==old.bitmapInfo && mapped.colorSpace==old.colorSpace)
        precondition(mapped.shouldInterpolate==old.shouldInterpolate && mapped.renderingIntent==old.renderingIntent)
        precondition(CFEqual(old.dataProvider!.data!,mapped.dataProvider!.data!))
        print("PASS exact file-backed RGBX pixels, color, stride, lifetime and rendering flags")
    }

    static func verifyTileObservations() {
        let a = Line(text:"同一句话",box:CGRect(x:0.13,y:0.62,width:0.65,height:0.04),confidence:0.9)
        let b = Line(text:a.text,box:a.box.offsetBy(dx:0.002,dy:-0.002),confidence:0.98)
        let repeatLine = Line(text:a.text,box:a.box.offsetBy(dx:0,dy:-0.10),confidence:1)
        let conflict = Line(text:"同一向话",box:b.box,confidence:1)
        let weak = Line(text:a.text,box:b.box,confidence:0.6)
        let vertical = Line(text:a.text,box:CGRect(x:0.13,y:0.1,width:0.03,height:0.4),confidence:1)
        let union = reconcile([a], [b,repeatLine])
        precondition(union?.count == 2 && union?.first?.confidence == b.confidence)
        precondition(reconcile([a], [conflict]) == nil)
        precondition(reconcile([a], [weak]) == nil && reconcile([], [vertical]) == nil)
        print("PASS overlap removes a physical duplicate only, preserving repeated dialogue and rejecting conflict")
    }

    static func verifyOCRMerge() {
        let title = Line(text:"序",box:CGRect(x:0.1,y:0.85,width:0.1,height:0.06),confidence:0.5)
        let weak = Line(text:"模糊候选",box:CGRect(x:0.2,y:0.15,width:0.03,height:0.18),confidence:0.3)
        let original = Line(text:"原本的正文",box:CGRect(x:0.1,y:0.5,width:0.7,height:0.05))
        let image = merge([weak],embedded:[],native:"",nativeLines:[])
        let vertical = Line(text:"卷首题字",box:CGRect(x:0.1,y:0.1,width:0.03,height:0.22),confidence:1)
        let normal = Line(text:"正文可信",box:original.box,confidence:1)
        precondition(artworkCandidate([vertical,weak]) && artworkCandidate([]))
        precondition(!artworkCandidate([normal]) && !artworkCandidate(Array(repeating:vertical,count:10)))
        let supplement = merge([weak],embedded:[original],native:original.text,nativeLines:[original])
        let unknown = merge([weak],embedded:[],native:original.text,nativeLines:[])
        let valid = merge([title,weak],embedded:[],native:"",nativeLines:[])
        let check = merge([title],embedded:[],native:"",nativeLines:[])
        precondition(check.text == title.text && !check.review)
        guard image.text.isEmpty && image.review && supplement.text==original.text && supplement.review &&
              unknown.text==original.text && valid.text==title.text && valid.layout?.count==1 && valid.review else {
            print("FAIL weak image candidates must stay out of prose without deleting the original layer or a short title")
            exit(1)
        }
        print("PASS weak OCR withheld, selectable text and credible short title retained")
        let label = Line(text:"ABC",box:CGRect(x:0.36,y:0.4,width:0.04,height:0.02),confidence:0.5)
        let sure = Line(text:"图注",box:label.box,confidence:1)
        let uncertain = merge([label,weak],embedded:[original],native:original.text,nativeLines:[original])
        let caption = merge([sure,weak],embedded:[original],native:original.text,nativeLines:[original])
        let corroborated = merge([label,title,weak],embedded:[original],native:original.text,nativeLines:[original])
        guard uncertain.text==original.text && uncertain.review && caption.text.contains(sure.text) &&
              corroborated.text.contains(label.text) && corroborated.text.contains(title.text) else {
            print("FAIL dubious isolated overlay on intact text, or credible caption lost")
            exit(1)
        }
        print("PASS isolated marginal-confidence overlay withheld, clear caption and multi-line additions retained")
    }
}

@main @MainActor
struct BookWorkerTests {
    static let worker = BookWorker()
    static var token = UUID().uuidString
    static let chunk = 384 * 1024

    static func send(_ op: String, data: String = "", page: Int = 0, token supplied: String? = nil,
                     expectError: Bool = false) async -> [String: Any] {
        let body: [String: Any] = ["op": op, "token": supplied ?? token, "data": data, "page": page]
        return await withCheckedContinuation { c in
            worker.receive(body, id: UUID().uuidString) { json, error in
                precondition(error.isEmpty != expectError, "\(op) \(error)")
                if expectError {
                    precondition(json.isEmpty)
                    c.resume(returning: [:])
                } else {
                    let parsed = try! JSONSerialization.jsonObject(with: Data(json.utf8)) as! [String: Any]
                    c.resume(returning: parsed)
                }
            }
        }
    }

    static func upload(_ name: String, pages: Int) async throws {
        let data = try Data(contentsOf: URL(fileURLWithPath: "../tests/\(name).pdf"))
        await upload(data, pages: pages)
    }

    static func upload(_ data: Data, pages: Int) async {
        token = UUID().uuidString
        _ = await send("open")
        for i in stride(from: 0, to: data.count, by: chunk) {
            _ = await send("append", data: data[i..<min(i + chunk, data.count)].base64EncodedString())
        }
        let parsed = await send("ready")
        precondition(parsed["pages"] as? Int == pages)
    }

    // The only selectable text is above and/or below the scanned body.
    static func mixedPage(_ headers: [String] = ["Library"], footer: String? = nil) -> Data {
        let scan = CGPDFDocument(URL(fileURLWithPath: "../tests/scan.pdf") as CFURL)!.page(at: 1)!
        let bytes = NSMutableData()
        var box = scan.getBoxRect(.mediaBox)
        let context = CGContext(consumer: CGDataConsumer(data: bytes)!, mediaBox:&box, nil)!
        context.beginPDFPage(nil)
        context.drawPDFPage(scan)
        func draw(_ text: String, _ y: CGFloat) {
            let title = NSAttributedString(string: text, attributes:[.font:NSFont.systemFont(ofSize:8)])
            context.textPosition = CGPoint(x: 16, y: y)
            CTLineDraw(CTLineCreateWithAttributedString(title), context)
        }
        for (index, header) in headers.enumerated() {
            draw(header, box.maxY - 10 - CGFloat(index) * 11)
        }
        if let footer { draw(footer, 22) }
        context.endPDFPage()
        context.closePDF()
        let data = bytes as Data
        let layer = PDFDocument(data:data)?.page(at: 0)?.string ?? ""
        precondition(layer.filter { !$0.isWhitespace } == (headers.joined() + (footer ?? "")))
        return data
    }

    static func columns(raster: Bool, partialLayer: Bool = false) -> Data {
        let bytes = NSMutableData()
        var box = CGRect(x: 0, y: 0, width: 460, height: 360)
        let pdf = CGContext(consumer: CGDataConsumer(data: bytes)!, mediaBox:&box, nil)!
        pdf.beginPDFPage(nil)
        let ctx = raster ? CGContext(data: nil, width: 920, height: 720, bitsPerComponent: 8,
                                     bytesPerRow: 920 * 4, space: CGColorSpaceCreateDeviceRGB(),
                                     bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)! : pdf
        if raster {
            ctx.scaleBy(x: 2, y: 2)
            ctx.setFillColor(gray: 1, alpha: 1)
            ctx.fill(box)
            ctx.setFillColor(gray: 0, alpha: 1)
        }
        func draw(_ text: String, _ x: CGFloat, _ y: CGFloat, on target: CGContext? = nil) {
            let destination = target ?? ctx
            destination.textPosition = CGPoint(x:x, y:y)
            let label = NSAttributedString(string:text, attributes:[.font:NSFont.systemFont(ofSize:18)])
            CTLineDraw(CTLineCreateWithAttributedString(label), destination)
        }
        draw("INTRODUCTION TO READING", 80, 312)
        // Deliberately interleave the two columns in the source.
        for (i, pair) in [("APPLE", "ORANGE"), ("PEACH", "CHERRY"), ("LEMON", "BANANA")].enumerated() {
            let y = 250 - 55 * CGFloat(i)
            draw(pair.1,264,y)
            draw(partialLayer && i == 2 ? "APPLE" : pair.0,30,y)
        }
        if raster { pdf.draw(ctx.makeImage()!, in: box) }
        // Only one of the two repeated lines has a text layer. Geometry
        // must remove the overlap but keep the later repetition.
        if partialLayer {
            pdf.setTextDrawingMode(.invisible)
            draw("APPLE",30,250,on:pdf)
            draw("CHERRY",264,195,on:pdf)
        }
        pdf.endPDFPage()
        pdf.closePDF()
        return bytes as Data
    }

    static func pageNumberOnly(blank: Bool = false) -> Data {
        let bytes = NSMutableData()
        var box = CGRect(x: 0, y: 0, width: 520, height: 720)
        let context = CGContext(consumer: CGDataConsumer(data: bytes)!, mediaBox:&box, nil)!
        context.beginPDFPage(nil)
        let number = NSAttributedString(string:"12345", attributes:[.font:NSFont.systemFont(ofSize:22)])
        context.textPosition = CGPoint(x: 228, y: 28)
        if !blank { CTLineDraw(CTLineCreateWithAttributedString(number), context) }
        context.endPDFPage()
        context.closePDF()
        return bytes as Data
    }

    static func scanBands() -> Data {
        let bytes = NSMutableData()
        var box = CGRect(x:0,y:0,width:400,height:600)
        let pdf = CGContext(consumer:CGDataConsumer(data:bytes)!,mediaBox:&box,nil)!
        pdf.beginPDFPage(nil)
        let bitmap = CGContext(data:nil,width:1200,height:1800,bitsPerComponent:8,bytesPerRow:4800,
                               space:CGColorSpaceCreateDeviceRGB(),bitmapInfo:CGImageAlphaInfo.noneSkipLast.rawValue)!
        bitmap.scaleBy(x:3,y:3)
        bitmap.setFillColor(gray:1,alpha:1)
        bitmap.fill(box)
        bitmap.setFillColor(gray:0,alpha:1)
        for (index, text) in ["欢迎来到本地图书馆", "本书阅读体验测试", "欢迎来到本地图书馆"].enumerated() {
            bitmap.textPosition = CGPoint(x:56,y:410-index*120)
            let attributed = NSAttributedString(string:text,attributes:[.font:NSFont.systemFont(ofSize:20)])
            CTLineDraw(CTLineCreateWithAttributedString(attributed),bitmap)
        }
        pdf.draw(bitmap.makeImage()!,in:box)
        pdf.textPosition = CGPoint(x:56,y:526)
        let title = NSAttributedString(string:"CHAPTER ONE",attributes:[.font:NSFont.systemFont(ofSize:20)])
        CTLineDraw(CTLineCreateWithAttributedString(title),pdf)
        pdf.endPDFPage()
        pdf.closePDF()
        return bytes as Data
    }

    static func checkOCRBudget() async throws {
        let data = scanBands()
        try await Task.detached {
            let source = BookSource(token:UUID())
            defer { source.close() }
            _ = try source.execute("open",data:"",page:0)
            _ = try source.execute("append",data:data.base64EncodedString(),page:0)
            _ = try source.execute("ready",data:"",page:0)
            var sizes = [Int]()
            for reduced in [false,true] {
                sizes.removeAll()
                do {
                    _ = try source.execute("extract",data:"",page:1,reduced:reduced) { bytes in
                        sizes.append(bytes)
                        return bytes <= 512*512
                    }
                    preconditionFailure("a denied color bitmap must defer the whole page")
                } catch is BookSource.DeferredOCR {}
                if reduced {
                    precondition(sizes == [1365*2048*4], "retry must budget the full RGB bitmap")
                } else {
                    precondition(sizes.first == 341*512 && sizes.last! < 1365*2048*4)
                }
            }
            let json = try source.execute("extract",data:"",page:1)
            let row = try JSONSerialization.jsonObject(with:Data(json.utf8)) as! [String:Any]
            let text = (row["text"] as! String).uppercased().filter { !$0.isWhitespace }
            precondition(text == "CHAPTERONE欢迎来到本地图书馆本书阅读体验测试欢迎来到本地图书馆",text)
            let boxes = row["layout"] as! [[Double]]
            precondition(boxes.count == 4 && boxes[1][1] < 0.4 && boxes[3][1] > 0.6)
            precondition(row["ocrPath"] as? String == "local","expected high confidence isolated rows to use tiles")
            precondition(row["pageType"] as? String == "mixed")
            print("PASS grayscale preview, budget deferral, RGB retry, original header and full-page coordinates")
        }.value
    }

    static func checkLayout(_ row:[String:Any], columns:Bool = false) {
        let lines=(row["text"] as! String).split(separator:"\n").filter { !$0.allSatisfy(\.isWhitespace) }
        guard let layout=row["layout"] as? [[Double]], layout.count==lines.count,
              layout.allSatisfy({ box in
                  box.count==4 && box.allSatisfy { (0...1).contains($0) } && box[2]>0 && box[3]>0
                  && box[0]+box[2]<=1.000001 && box[1]+box[3]<=1.000001
              }) else {
            print("FAIL \(lines.count) nonblank lines need matching normalized boxes")
            exit(1)
        }
        if columns {
            guard layout.count==7, layout[0][1]<layout[1][1], layout[1][1]<layout[2][1],
                  layout[2][1]<layout[3][1], layout[3][0]<layout[4][0], layout[4][1]<layout[3][1] else {
                print("FAIL coordinates must follow the final two-column reading order")
                exit(1)
            }
        }
    }

    // Hand-write the page tree rather than relying on a system PDF writer
    // to choose a particular xref format or a flat /Kids array.
    static func flatPDF(extraCatalog: Bool) -> Data {
        let count = 180
        let kids = (3..<(3 + count)).map { "\($0) 0 R" }.joined(separator: " ")
        let extra = extraCatalog ? " /PageLayout /SinglePage" : ""
        var bytes = Data("%PDF-1.4\n".utf8)
        var offsets = [Int]()
        func object(_ value: String) {
            offsets.append(bytes.count)
            bytes.append(contentsOf: "\(offsets.count) 0 obj\n\(value)\nendobj\n".utf8)
        }
        object("<< /Type /Catalog /Pages 2 0 R\(extra) >>")
        object("<< /Type /Pages /Kids [\(kids)] /Count \(count) >>")
        let font = 3 + 2 * count
        for i in 0..<count {
            object("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 480 640] " +
                   "/CropBox [\(10 + i % 9) 15 460 620] /Rotate \(90 * (i % 4)) " +
                   "/Resources << /Font << /F1 \(font) 0 R >> >> " +
                   "/Contents \(3 + count + i) 0 R >>")
        }
        for i in 0..<count {
            let payload = "BT /F1 16 Tf 65 540 Td (Page\(i)) Tj ET"
            object("<< /Length \(payload.utf8.count) >>\nstream\n\(payload)\nendstream")
        }
        object("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
        let xref = bytes.count, size = offsets.count + 1
        bytes.append(contentsOf: "xref\n0 \(size)\n0000000000 65535 f \n".utf8)
        for pos in offsets {
            let entry = String(format: "%010d 00000 n \n", Int32(pos))
            precondition(entry.utf8.count == 20)
            bytes.append(contentsOf: entry.utf8)
        }
        bytes.append(contentsOf: "trailer\n<< /Root 1 0 R /Size \(size) >>\nstartxref\n\(xref)\n%%EOF\n".utf8)
        return bytes
    }

    static func checkPageWindow(extraCatalog: Bool) throws {
        let bytes = flatPDF(extraCatalog: extraCatalog)
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".pdf")
        try bytes.write(to: url, options: .withoutOverwriting)
        defer { try? FileManager.default.removeItem(at: url) }
        guard let original = PDFDocument(url: url), original.pageCount == 180 else {
            preconditionFailure("invalid classic-xref fixture")
        }
        var window = PDFPageWindow()
        let requests = [(0,0),(9,0),(10,0),(95,0),(96,96),(97,96),(98,96),(99,96),
                        (100,96),(119,96),(120,120),(143,120),(156,156),(179,156),
                        (105,105),(128,105),(179,179),(96,96),(4,0)]
        for (index,start) in requests {
            guard let actual = window.page(in: original, url: url, index: index),
                  let reference = original.page(at: index) else {
                preconditionFailure("missing page \(index)")
            }
            let expectedOffset = extraCatalog ? 0 : start
            precondition(window.offset == expectedOffset,
                         "page \(index) expected window \(expectedOffset), got \(window.offset)")
            precondition(actual.string == reference.string &&
                         actual.string?.filter({ !$0.isWhitespace }) == "Page\(index)",
                         "wrong text for page \(index)")
            precondition(actual.rotation == reference.rotation && actual.rotation == 90 * (index % 4))
            for box in [PDFDisplayBox.mediaBox, .cropBox] {
                precondition(actual.bounds(for: box) == reference.bounds(for: box),
                             "box mismatch at page \(index)")
            }
        }
        let after = try Data(contentsOf: url)
        precondition(after == bytes && original.pageCount == 180, "original PDF changed")
    }

    static func main() async throws {
        BookSource.verifyMappedRaster()
        try BookSource.verifyScanBands()
        try BookSource.verifyScanRepair()
        BookSource.verifyOCRMerge()
        BookSource.verifyTileObservations()
        try checkPageWindow(extraCatalog: false)
        try checkPageWindow(extraCatalog: true)
        print("PASS classic xref page windows, backward seeks, rotation, crop, catalog fallback and unchanged file")
        if CommandLine.arguments.contains("--page-window") { return }
        try await checkOCRBudget()
        if CommandLine.arguments.contains("--ocr-regression") { return }
        await upload(pageNumberOnly(blank:true),pages:1)
        let blank = await send("extract",page:1)
        precondition(blank["pageType"] as? String == "blank")
        _ = await send("close")
        guard blank["kind"] as? String == "blank", blank["text"] as? String == "", blank["ocr"] as? Bool == false, blank["review"] as? Bool == true,
              (blank["reason"] as? String)?.contains("空白")==true else {
            print("FAIL a pure white page must skip Vision and keep the original available")
            exit(1)
        }
        print("PASS pure white page skipped OCR with a review notice")
        _ = await send("open", token:"/private/tmp/ignored", expectError:true)
        _ = await send("extract", page:1, expectError:true)
        _ = await send("open")
        _ = await send("append", data:"not base64", expectError:true)
        _ = await send("append", data:Data(count:chunk+1).base64EncodedString(), expectError:true)
        _ = await send("ready", expectError:true)
        _ = await send("close")
        print("PASS invalid task, phase, data and size rejected")

        try await upload("fixture", pages:7)
        _ = await send("extract",page:4,token:UUID().uuidString,expectError:true)
        _ = await send("extract",page:0,expectError:true)
        _ = await send("extract",page:8,expectError:true)
        _ = await send("append",data:"SGVsbG8=",expectError:true)
        let fixture = PDFDocument(url:URL(fileURLWithPath:"../tests/fixture.pdf"))!
        for n in 1...7 {
            let result = await send("extract", page:n)
            let text = result["text"] as! String
            precondition(!text.isEmpty)
            let original = fixture.page(at:n - 1)!.string!
            precondition(text.filter { !$0.isWhitespace }.count == original.filter { !$0.isWhitespace }.count,
                         "文字层字数改变，第 \(n) 页")
            if n == 4 {
                precondition(result["ocr"] as? Bool == false)
                precondition(text.contains("ZIP") && text.contains("原书"))
            }
        }
        for i in 8...51 {
            let page = ((i-1) % 7) + 1
            let result = await send("extract", page:page)
            let expected = fixture.page(at:page-1)!.string!.filter{ !$0.isWhitespace }
            precondition((result["text"] as! String).filter{ !$0.isWhitespace } == expected)
        }
        print("PASS legacy upload rereads identical text across both document recycling boundaries")
        _ = await send("close")
        _ = await send("close")
        _ = await send("extract",page:1,expectError:true)
        print("PASS seven-page PDF read in utility queue, invalid page/token rejected, close invalidates job")

        try await upload("scan",pages:1)
        let scan = await send("extract",page:1)
        let result = (scan["text"] as! String).filter { !$0.isWhitespace }
        precondition(scan["ocr"] as? Bool == true && result.contains("图书馆") && result.contains("2026"))
        checkLayout(scan)
        print("PASS Vision recognized scan without WebView canvas")

        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            worker.receive(["op":"extract","token":token,"page":1],id:UUID().uuidString) { json, error in
                precondition(json.isEmpty && !error.isEmpty)
                c.resume()
            }
            worker.stop()
        }
        try await upload("scan",pages:1)
        _ = await send("close")
        print("PASS cancellation discards late results and allows restart")

        await upload(mixedPage(), pages:1)
        let mixed = await send("extract", page:1)
        precondition(mixed["ocr"] as? Bool == true && (mixed["text"] as! String).contains("2026"))
        _ = await send("close")
        print("PASS recognized scan even though the page also has a selectable header")

        for count in [59, 60, 66, 264] {
            let headers = (0..<(count + 65) / 66).map { i in
                String(String(repeating: "abcdefg", count: 10).prefix(min(66,count - 66*i)))
            }
            let footer = count == 264 ? "ENDNOTES" : nil
            await upload(mixedPage(headers, footer:footer), pages:1)
            let row = await send("extract", page:1)
            let text = (row["text"] as! String).filter { !$0.isWhitespace }
            precondition(row["ocr"] as? Bool == true && text.contains("图书馆") && text.contains("2026"),
                         "扫描正文未识别，文字层长度 \(count) → \(text)")
            precondition(text.hasPrefix(headers.joined()) && text.hasSuffix(footer ?? ""), "文字层丢失或顺序错乱 \(text)")
            precondition(text.components(separatedBy: "abcdefg").count == headers.joined().components(separatedBy:"abcdefg").count)
            precondition(row["review"] is Bool && row["reason"] is String && row["confidence"] is NSNumber)
            _ = await send("close")
            print("PASS retained \(count) header letters and recovered the scanned body, no duplicate header")
        }
        for raster in [false,true] {
            await upload(columns(raster:raster), pages:1)
            let row = await send("extract",page:1)
            precondition(row["pageType"] as? String == (raster ? "scan" : "text"))
            let text = (row["text"] as! String).uppercased().filter { !$0.isWhitespace }
            precondition(row["ocr"] as? Bool == raster && text.contains("APPLEPEACHLEMONORANGECHERRYBANANA"),
                         "双栏顺序错误 \(text)")
            precondition(text.hasPrefix("INTRODUCTION"))
            checkLayout(row,columns:true)
            _ = await send("close")
            print("PASS read left column before right, raster=\(raster)")
        }
        let partial = columns(raster:true,partialLayer:true)
        let layer = PDFDocument(data:partial)!.page(at:0)!.string!
        precondition(layer.contains("APPLE") && layer.contains("CHERRY") && !layer.contains("ORANGE"))
        await upload(partial,pages:1)
        let recovered = await send("extract",page:1)
        _ = await send("close")
        let merged = (recovered["text"] as! String).uppercased().filter { !$0.isWhitespace }
        precondition(merged.hasSuffix("APPLEPEACHAPPLEORANGECHERRYBANANA"), "重叠或重复正文错误 \(merged)")
        precondition(merged.components(separatedBy:"APPLE").count == 3)
        checkLayout(recovered,columns:true)
        print("PASS partial text layer, kept repeated content at a different position")
        try await Task.detached {
            let source = BookSource(token:UUID())
            defer { source.close() }
            let url = URL(fileURLWithPath:"../tests/fixture.pdf")
            let pages = try source.openLocalFile(url)
            precondition(pages == 7)
            let json = try source.execute("extract",data:"",page:4)
            precondition(json.contains("原书"))
            precondition((try? source.openLocalFile(url)) == nil)
            let ref = CGPDFDocument(url as CFURL)!.page(at:1)!
            for cap in [128,2048,9999] {
                let image = BookSource.image(ref,longSide:cap)!
                precondition(max(image.width, image.height) == min(cap, 2048))
            }
            precondition(BookSource.image(ref,longSide:0) == nil)
            let remote = BookSource(token:UUID())
            precondition((try? remote.openLocalFile(URL(string:"https://example.invalid/x.pdf")!)) == nil)
        }.value
        print("PASS file-backed worker, URL validation and bounded thumbnail rendering")

        await upload(pageNumberOnly(), pages:1)
        let folio = await send("extract", page:1)
        _ = await send("close")
        guard folio["text"] as? String == "" else {
            print("FAIL 页码经 Vision 识别后再次成为正文", folio["text"] as? String ?? "无结果")
            exit(1)
        }
        precondition(folio["review"] as? Bool == true && !(folio["reason"] as! String).isEmpty)
        precondition(folio["layout"]==nil)
        print("PASS 不把孤立页码当作扫描正文")
    }
}
