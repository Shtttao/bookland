
import PDFKit
import ImageIO

// The test calls LocalLibrary.dispatch directly. No windows, UI or user data.
@MainActor enum ReaderHost {
    typealias Reply = @MainActor (String,String) -> Void
    static func makeOpenPanel(multiple:Bool) -> NSOpenPanel { fatalError() }
    static func zipFilename(_ input:String) -> String { fatalError() }
}
@MainActor func chooseZipDestination(_ name:String,in window:NSWindow) async -> URL? { fatalError() }

extension LocalLibrary {
    fileprivate var waiting:Int { pending.count }
    fileprivate var busy:Bool { memoryBusy() }
    fileprivate var status:[String:Any] { pressureStatus(["page":8]) }
    fileprivate func queueTest(_ op:String,_ body:[String:Any],_ selection:[URL],_ target:URL?,_ reply:@escaping ReaderHost.Reply){
        dispatch(op,body,selection,target,reply)
    }
    fileprivate func call(_ op:String, _ body:[String:Any], selection:[URL]=[]) async -> [String:Any] {
        await withCheckedContinuation { continuation in
            dispatch(op,body,selection,nil) { json,error in
                guard error.isEmpty, let row = try? JSONSerialization.jsonObject(with:Data(json.utf8)) as? [String:Any] else {
                    print("FAIL",op,error)
                    exit(1)
                }
                continuation.resume(returning:row)
            }
        }
    }
}

@main @MainActor struct NativeLibraryTests {
    static let library = LocalLibrary()

    nonisolated static func check(_ condition:Bool, _ message:String) {
        guard condition else { print("FAIL",message); exit(1) }
    }

    static func jpegSize(_ encoded:Any?) -> [Int] {
        guard let raw = encoded as? String, let data = Data(base64Encoded:raw),
              let src = CGImageSourceCreateWithData(data as CFData,nil),
              let props = CGImageSourceCopyPropertiesAtIndex(src,0,nil) as? [CFString:Any],
              let width = props[kCGImagePropertyPixelWidth] as? Int,
              let height = props[kCGImagePropertyPixelHeight] as? Int else { return [] }
        return [width,height]
    }

    static func render(_ key:String, _ args:[String:Any], want:[Int]) async {
        let body = args.merging(["key":key,"page":1]) { a,_ in a }
        let size = jpegSize(await library.call("render",body)["image"])
        check(size == want,"render \(args) returned \(size), expected \(want)")
    }

    nonisolated static func mixedBook() throws {
        let url = try original(String(repeating:"b",count:64))
        var box = CGRect(x:0,y:0,width:540,height:720)
        let pdf = CGContext(url as CFURL,mediaBox:&box,nil)!
        let scan = CGPDFDocument(URL(fileURLWithPath:"../tests/scan.pdf") as CFURL)!
        for n in 1...15 {
            pdf.beginPDFPage(nil)
            if n==13 {
                let page = scan.page(at:1)!
                pdf.concatenate(page.getDrawingTransform(.mediaBox,rect:box,rotate:0,preserveAspectRatio:true))
                pdf.drawPDFPage(page)
            } else if n==15 {
                for n in 1...3 {
                    for (name,x) in [("Right",320),("Left",40)] {
                        let line = NSAttributedString(string:"\(name)\(n)",attributes:[.font:NSFont.systemFont(ofSize:16)])
                        pdf.textPosition=CGPoint(x:x,y:560-40*n)
                        CTLineDraw(CTLineCreateWithAttributedString(line),pdf)
                    }
                }
            } else {
                let line = NSAttributedString(string:"Native page \(n)",attributes:[.font:NSFont.systemFont(ofSize:16)])
                pdf.textPosition=CGPoint(x:40,y:500)
                CTLineDraw(CTLineCreateWithAttributedString(line),pdf)
                if n==14 {
                    let lower = NSAttributedString(string:"Next indented line",attributes:[.font:NSFont.systemFont(ofSize:16)])
                    pdf.textPosition=CGPoint(x:80,y:420)
                    CTLineDraw(CTLineCreateWithAttributedString(lower),pdf)
                }
            }
            pdf.endPDFPage()
        }
        pdf.closePDF()
        func preview(_ number:Int) throws -> [String:Any] {
            let client = try DocumentClient(url)
            defer { client.close() }
            return try client.request("text \(number) 0")
        }
        let image = try preview(13)
        check(image["mixed"] as? Bool == true && image["text"] as? String == "" && image["layout"] == nil,
              "image-only preview must leave OCR to the reader")
        let before = try preview(14)
        let boxes = before["layout"] as? [[Double]] ?? []
        check(boxes.count==2 && boxes[1][0]>boxes[0][0] && boxes[1][1]>boxes[0][1] &&
              before["mixed"] as? Bool == false && before["w"] as? Int == 540 && before["h"] as? Int == 720,
              "single-page preview needs line coordinates, dimensions and mixed flag")
        let columns = try preview(15)
        check(columns["text"] as? String=="Left1\nLeft2\nLeft3\nRight1\nRight2\nRight3" &&
              (columns["layout"] as? [[Double]])?.count==6,"preview preserves two-column reading order")
        print("PASS single-page preview layout, column order and scan without OCR")
        let book = BackgroundBook()
        defer { book.reset() }
        var body:[String:Any] = ["key":String(repeating:"b",count:64),"token":UUID().uuidString]
        _ = try book.run("prepare",body,slow:false)
        let old = book.child!.process
        for n in 1...12 {
            body["page"]=n
            let row = try book.run("extract",body,slow:false)
            let limit=row["batchLimit"] as? Int ?? -1
            let retired=row["recycle"] as? Bool == true
            check(row["text"] as? String=="Native page \(n)" && row["batchPage"] as? Int==n,
                  "text batch \(n)")
            let end=row["footprint"] as? Int ?? 0
            check(row["pageType"] as? String=="text" && end>0 && (row["peakFootprint"] as? Int ?? 0)>=end &&
                  row["footprintDelta"] as? Int != nil,"text type, current, peak and signed trend")
            // Even with a normal-mode parent, a helper started under a
            // warning applies its own stricter 12-page limit.
            check([12,24].contains(limit) && retired==(n==limit) && old.isRunning == !retired,
                  "worker lifetime at page \(n), limit \(limit)")
            let box = (row["layout"] as? [[Double]])?.first ?? []
            check(box.count==4 && (0.06...0.09).contains(box[0]) && (0.25...0.32).contains(box[1]),
                  "normalized upper-left coordinates for native text")
        }
        body["page"]=13
        let scanRow:[String:Any]
        do {
            scanRow = try book.run("extract",body,slow:false)
        } catch let problem as LibraryProblem where problem.isMemoryProtection {
            guard SystemLoad.level()==2 && !old.isRunning else { throw LibraryProblem.memory }
            // Running under a real warning: opening a normal OCR process must
            // stop at the checkpoint. Resume only after a stable warning.
            var gate = PressureGate()
            for _ in 0..<30 {
                let mode = gate.observe(level:SystemLoad.level() ?? 4,swapMiB:SystemLoad.swapMiB(),
                                        now:ProcessInfo.processInfo.systemUptime)
                if mode != .waiting { break }
                Thread.sleep(forTimeInterval:1)
            }
            guard gate.mode != .waiting else { throw LibraryProblem.memory }
            _ = try book.run("prepare",body,slow:true)
            scanRow = try book.run("extract",body,slow:true)
            print("PASS warning interrupted normal OCR handoff and resumed at the pending page")
        }
        check(!old.isRunning,"Vision reused the previous 12 pages of PDFKit caches")
        check(scanRow["pageType"] as? String=="scan" && scanRow["batchPage"] as? Int==1 &&
              scanRow["batchLimit"] as? Int==1 && scanRow["recycle"] as? Bool==true && book.child==nil,
              "scan must retire immediately even below the soft footprint threshold")
        check(scanRow["ocr"] as? Bool == true && (scanRow["text"] as? String)?.contains("2026") == true,
              "OCR output after recycling \(scanRow["reason"] as? String ?? "no result")")
        let scanLines = (scanRow["text"] as! String).split(separator:"\n")
        check((scanRow["layout"] as? [[Double]])?.count==scanLines.count,"one box per Vision line")
        body["page"]=14
        let next = try book.run("extract",body,slow:false)
        check(next["text"] as? String=="Native page 14\nNext indented line","preserve line breaks and spaces")
        let lines = next["layout"] as? [[Double]] ?? []
        // JSONSerialization and JSONEncoder may differ at the last binary digit.
        check(lines.count==boxes.count && zip(lines.joined(),boxes.joined()).allSatisfy { abs($0-$1)<1e-10 },
              "preview matches native coordinates")
        check(before["text"] as? String==next["text"] as? String,"preview matches native text")
        check(lines.count==2 && lines[0][0]<lines[1][0] && lines[0][1]<lines[1][1],"indented line after scan")
        book.reset()
        body["page"]=13
        body["retryOCR"]=true
        _ = try book.run("prepare",body,slow:true)
        let retry = try book.run("extract",body,slow:true)
        check(retry["ocrPath"] as? String == "full" && retry["text"] as? String==scanRow["text"] as? String &&
              (retry["text"] as? String)?.contains("2026") == true, "retry must preserve full-resolution text")
        check((retry["footprint"] as? Int ?? 0)>0 && (retry["batchLimit"] as? Int)==1 &&
              retry["recycle"] as? Bool==true && book.child==nil,"full pass retires immediately")
        body["page"]=14
        let normal = try book.run("extract",body,slow:true)
        check(normal["review"] as? Bool != true, "native-only text must not be marked as reduced OCR")
        let first=book.child?.process
        body["page"]=13
        body["retryOCR"]=false
        let firstScan=try book.run("extract",body,slow:true)
        check(first?.isRunning==false && firstScan["batchPage"] as? Int==1 && book.child==nil &&
              firstScan["text"] as? String==scanRow["text"] as? String,"single text page before Vision")
        book.reset()
        _ = try book.run("prepare",body,slow:true)
        for n in 1...6 {body["page"]=n; _ = try book.run("extract",body,slow:true)}
        let oldSlow=book.child?.process
        body["page"]=13
        body["retryOCR"]=false
        let handoff=try book.run("extract",body,slow:true)
        check(oldSlow?.isRunning == false && handoff["batchPage"] as? Int == 1 &&
              handoff["text"] as? String == scanRow["text"] as? String, "slow handoff before scan")
        print("PASS full-precision retry, slow-mode handoff at 6 pages")
        print("PASS OCR after a text batch uses a fresh worker, returns the scan and preserves the next page")
    }

    static func main() async {
        signal(SIGPIPE,SIG_IGN)
        if CommandLine.arguments.count==3 && CommandLine.arguments[1]=="--document-service" {
            DocumentService.run(URL(fileURLWithPath:CommandLine.arguments[2]))
        }
        for pair in [("绝对","绝对"),("纯对","绝对"),("我一一个人","我一个人"),("重复\n重复","重复\n重复")] {
            var page:[String:Any]=["pageType":"scan","text":pair.1,"recycle":true,"review":false]
            try! ScanHistory.verify(["text":pair.0,"bandCount":3],against:&page)
            precondition(page["text"] as? String==pair.1)
            precondition((page["review"] as? Bool)==(pair.0 != pair.1))
            precondition((page["bandVerified"] as? Bool)==(pair.0 == pair.1))
        }
        var history=ScanHistory()
        history.record(scan:true,fallback:true)
        precondition(history.fullPages==0)
        history.record(scan:true,fallback:true)
        for remaining in (1...12).reversed() {
            precondition(history.fullPages==remaining)
            history.record(scan:true,fallback:true)
        }
        precondition(history.fullPages==0)
        history.record(scan:true,fallback:true)
        history.record(scan:true,fallback:true)
        history.record(scan:false,fallback:false)
        precondition(history.fullPages==0)
        do { try await run() }
        catch { print("FAIL",error); exit(1) }
    }

    static func run() async throws {
        let status=library.status
        let busy=status["busy"] as? Bool == true
        check((status["mode"] as? String=="waiting")==busy,"admission reports the effective gate")
        let detail=status["detail"] as? String ?? ""
        check(busy ? detail.contains("[shuyu:admission]") && detail.contains("page=8") &&
              detail.contains("hostPhysMiB=") && detail.contains("level=") : detail.isEmpty,"pressure diagnostics")
        let fixture = URL(fileURLWithPath:"../tests/fixture.pdf")
        let doc = PDFDocument(url:fixture)!
        let page = doc.page(at:0)!
        page.setBounds(CGRect(x:10,y:15,width:240,height:400),for:.cropBox)
        page.rotation = 90
        let url = Bundle.main.executableURL!.deletingLastPathComponent().appendingPathComponent("rotated.pdf")
        check(doc.write(to:url),"write rotated test document")
        let selection = await library.call("select",[:],selection:[url])
        let file = (selection["files"] as! [[String:Any]])[0]
        let token = UUID().uuidString
        _ = await library.call("start",["token":token,"ticket":file["ticket"]!])
        for _ in 0..<60 {
            if !library.busy {break}
            try await Task.sleep(nanoseconds:1_000_000_000)
        }
        let info = await library.call("finish",["token":token])
        let key = info["id"] as! String
        check(info["pages"] as? Int == 7 && jpegSize(info["cover"]) == [560,336],"import metadata and rotated cover")
        let retry = await library.call("finish",["token":token,"key":key])
        check(retry["id"] as? String == key && jpegSize(retry["cover"]) == [280,168],"metadata retry reuses the same transfer with a smaller cover")
        _ = await library.call("commit",["token":token,"key":key])
        let text = await library.call("text",["key":key,"page":1])
        check(text["w"] as? Int == 400 && text["h"] as? Int == 240,"rotated crop dimensions")
        print("PASS native import, title page and crop dimensions")
        await render(key,["side":500],want:[500,300])
        await render(key,["width":600.5,"maxPixels":1_000_000],want:[601,361])
        await render(key,["width":3000,"maxPixels":153_600],want:[506,304])
        await render(key,["width":3000,"maxPixels":9_000_000],want:[2048,1229])
        print("PASS single-request render accounts for rotation, crop, fractional width and both caps")
        let task=UUID().uuidString
        let work:[String:Any]=["token":task,"key":key]
        _=await library.call("prepare",work)
        _=await library.call("reading",[:])
        var events=[String]()
        let turn=ProcessInfo.processInfo.systemUptime
        let extraction=work.merging(["page":1]) {a,_ in a}
        library.queueTest("extract",extraction,[],nil){json,error in
            check(error.isEmpty && json.contains("batchPage"),"resumed extraction")
            events.append("extract")
        }
        await render(key,["side":500],want:[500,300])
        events.append("render")
        for _ in 0..<150 where events.count<2 {try await Task.sleep(nanoseconds:20_000_000)}
        check(events==["render","extract"] && ProcessInfo.processInfo.systemUptime-turn>=0.34,"foreground priority / automatic resume")
        _=await library.call("reading",[:])
        var cancelled=false
        library.queueTest("extract",extraction,[],nil){_,error in cancelled = !error.isEmpty}
        _=await library.call("end",work)
        check(cancelled && library.waiting==0,"cancel releases pending page")
        _=await library.call("reading",[:])
        var rejected=0
        for _ in 0..<20 {
            library.queueTest("prepare",work,[],nil){_,error in if !error.isEmpty {rejected+=1}}
        }
        check(rejected==8 && library.waiting==12,"bounded backlog")
        _=await library.call("end",work)
        check(rejected==20 && library.waiting==0,"end is not blocked by saturated backlog")
        print("PASS foreground priority, bounded queue, resume and cancellation")
        try await Task.detached { try mixedBook() }.value
    }
}
