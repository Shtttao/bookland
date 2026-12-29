import Foundation
import AppKit
import WebKit
import CryptoKit
import zlib

private let libraryLimit = 256 * 1024 * 1024
private func bookKey(_ id: String) throws -> String {
    guard id.utf8.count==64,id.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else {
        throw LibraryProblem.invalid
    }
    return id
}
private func privateRoot() throws -> URL {
    let fm=FileManager.default
    let base=try fm.url(for:.applicationSupportDirectory,in:.userDomainMask,appropriateFor:nil,create:true)
    let root=base.appendingPathComponent(Bundle.main.bundleIdentifier ?? "io.github.shtttao.bookland.fallback",isDirectory:true)
        .appendingPathComponent("Originals",isDirectory:true)
    try fm.createDirectory(at:root,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
    return root
}
private func original(_ key:String) throws -> URL {
    try privateRoot().appendingPathComponent(bookKey(key)+".pdf")
}

private final class Transfer {
    let url:URL
    let handle:FileHandle
    let destination: URL?
    var size=0
    var crc:UInt=0
    var hash=SHA256()
    var identity:String?
    init(destination:URL?=nil) throws {
        self.destination=destination
        let root=try destination?.deletingLastPathComponent() ?? privateRoot()
        url=root.appendingPathComponent(".shuyu-"+UUID().uuidString+".part")
        guard FileManager.default.createFile(atPath:url.path,contents:nil,attributes:[.posixPermissions:0o600]) else {throw LibraryProblem.unavailable}
        handle=try FileHandle(forWritingTo:url)
    }
    deinit {try? handle.close();try? FileManager.default.removeItem(at:url)}
    func append(_ data:Data) throws {
        guard !data.isEmpty,size+data.count<=libraryLimit else {throw LibraryProblem.size}
        try handle.write(contentsOf:data)
        size+=data.count
        hash.update(data:data)
        crc=data.withUnsafeBytes { crc32(crc,$0.bindMemory(to:UInt8.self).baseAddress,UInt32(data.count)) }
    }
    func finish() throws -> String {
        try handle.synchronize()
        try handle.close()
        guard size>0 else {throw LibraryProblem.size}
        let hex=hash.finalize().map {String(format:"%02x",$0)}.joined()
        identity=hex
        return hex
    }
    @discardableResult func copy(_ source:URL,expected:String?=nil) throws -> [String:Any] {
        let file=try FileHandle(forReadingFrom:source)
        defer {try? file.close()}
        var digest=SHA256(),sum:UInt=0
        let before=size
        while try autoreleasepool(invoking:{() throws -> Bool in
            guard let bytes=try file.read(upToCount:1024*1024),!bytes.isEmpty else {return false}
            if expected != nil {
                digest.update(data:bytes)
                sum=bytes.withUnsafeBytes {crc32(sum,$0.bindMemory(to:UInt8.self).baseAddress,UInt32(bytes.count))}
            }
            try append(bytes)
            return true
        }) {}
        if let expected, digest.finalize().map({String(format:"%02x",$0)}).joined() != expected {
            throw LibraryProblem.inconsistent
        }
        return ["crc":sum,"size":size-before]
    }
    func publish(_ dest:URL) throws {
        if FileManager.default.fileExists(atPath:dest.path) {
            _ = try FileManager.default.replaceItemAt(dest,withItemAt:url)
        } else {try FileManager.default.moveItem(at:url,to:dest)}
    }
}

private final class LibraryIO: @unchecked Sendable {
    // Accessed only from the file queue. A selection token is single-use.
    var selection=[String:URL]()
    var transfers=[String:Transfer]()
    func run(_ op:String,body:[String:Any],urls:[URL],destination:URL?,pressure:PressureGate?=nil) throws -> [String:Any] {
        let token=body["token"] as? String ?? ""
        let key=body["key"] as? String ?? ""
        switch op {
        case "select":
            selection.removeAll()
            return ["files":urls.map { url -> [String:Any] in
                let t=UUID().uuidString
                selection[t]=url
                return ["ticket":t,"name":url.lastPathComponent,"size":(try? url.resourceValues(forKeys:[.fileSizeKey]).fileSize) ?? 0]
            }]
        case "start","zipStart":
            guard UUID(uuidString:token) != nil,transfers[token]==nil, transfers.count<=1000 else {throw LibraryProblem.invalid}
            if op=="zipStart" && destination==nil {return ["cancel":true]}
            let transfer=try Transfer(destination:destination)
            if let ticket=body["ticket"] as? String {
                guard let url=selection.removeValue(forKey:ticket), url.pathExtension.lowercased()=="pdf" else {throw LibraryProblem.invalid}
                try transfer.copy(url)
            }
            transfers[token]=transfer
        case "append":
            guard let x=transfers[token],let raw=body["data"] as? String,raw.utf8.count<=524288,let data=Data(base64Encoded:raw) else {throw LibraryProblem.invalid}
            try x.append(data)
        case "finish":
            guard let x=transfers[token],x.destination==nil else {throw LibraryProblem.invalid}
            let retry = x.identity != nil
            let id = try x.identity ?? x.finish()
            if !key.isEmpty && key != id {throw LibraryProblem.inconsistent}
            let client=try DocumentClient(x.url,pressure:pressure)
            defer {client.close()}
            var row=try client.request(retry ? "info small" : "info")
            row["id"]=id;row["size"]=x.size;row["crc"]=x.crc
            return row
        case "commit":
            guard let x=transfers.removeValue(forKey:token),x.destination==nil,x.identity==key else {throw LibraryProblem.invalid}
            try x.publish(original(key))
        case "discard":transfers.removeValue(forKey:token)
        case "zipBook":
            guard let x=transfers[token],x.destination != nil else {throw LibraryProblem.invalid}
            return try x.copy(original(key),expected:key)
        case "zipFinish":
            guard let x=transfers.removeValue(forKey:token),let target=x.destination else {throw LibraryProblem.invalid}
            _=try x.finish()
            let check=try FileHandle(forReadingFrom:x.url)
            defer {try? check.close()}
            guard try check.read(upToCount:4)==Data([0x50,0x4b,3,4]) else {throw LibraryProblem.invalid}
            try x.publish(target)
        case "locate":
            // Older releases keep an intact IDB copy. Prefer a verified native
            // sidecar after its first import instead of reading the IDB blob again.
            let url=try original(key)
            guard let file=try? FileHandle(forReadingFrom:url) else {return [:]}
            defer {try? file.close()}
            var hash=SHA256(),crc:UInt=0,size=0
            while try autoreleasepool(invoking:{ () throws -> Bool in
                guard let bytes=try file.read(upToCount:1024*1024),!bytes.isEmpty else {return false}
                size+=bytes.count
                guard size<=libraryLimit else {throw LibraryProblem.size}
                hash.update(data:bytes)
                crc=bytes.withUnsafeBytes {crc32(crc,$0.bindMemory(to:UInt8.self).baseAddress,UInt32(bytes.count))}
                return true
            }) {}
            guard hash.finalize().map({String(format:"%02x",$0)}).joined()==key else {return [:]}
            return ["size":size,"crc":crc]
        case "read":
            guard let offset=body["offset"] as? Int,offset>=0,offset<libraryLimit else {throw LibraryProblem.invalid}
            let file=try FileHandle(forReadingFrom:original(key));defer {try? file.close()}
            try file.seek(toOffset:UInt64(offset))
            return ["data":(try file.read(upToCount:192*1024) ?? Data()).base64EncodedString()]
        case "remove":
            let url=try original(key)
            if FileManager.default.fileExists(atPath:url.path) {try FileManager.default.removeItem(at:url)}
        default:throw LibraryProblem.invalid
        }
        return [:]
    }
}

// No live OCR worker exists during admission or between two helpers. Label
// these readings as host usage so they cannot be mistaken for OCR peaks.
private func hostReport(level:UInt32?,swap:UInt64?,low:UInt64?) -> String {
    "hostPid=\(getpid()) hostPhysMiB=\(DocumentService.footprint()/1048576) level=\(level.map(String.init) ?? "?") swapMiB=\(swap.map(String.init) ?? "?") lowMiB=\(low.map(String.init) ?? "?")"
}

// After consecutive uncertain scans prefer the full RGB recognizer for
// a bounded interval. A text page, a new job or a successful strip resets it.
struct ScanHistory {
    private var failures=0
    private(set) var fullPages=0
    // Vision may return a different character in a perfectly aligned,
    // high-confidence strip. Keep the full-resolution baseline and its
    // exact offsets, even when both attempts agree.
    static func verify(_ strips:[String:Any], against full:inout [String:Any]) throws {
        guard let a=strips["text"] as? String, let b=full["text"] as? String,
              full["pageType"] as? String=="scan", full["recycle"] as? Bool==true,
              full["deferredOCR"]==nil else {throw LibraryProblem.damaged}
        full["tilePeak"]=strips["peakFootprint"]
        full["bandCount"]=strips["bandCount"]
        let match=a==b
        full["bandVerified"]=match
        if !match {
            full["bandFallback"]="conflict"
            full["review"]=true
            if (full["reason"] as? String ?? "").isEmpty {
                full["reason"]="分区和整页识别结果有差异，请核对原页"
            }
        }
    }
    mutating func record(scan:Bool, fallback:Bool) {
        if !scan { self=ScanHistory();return }
        if fullPages>0 {fullPages-=1;return}
        failures=fallback ? failures+1 : 0
        if failures>=2 {fullPages=12;failures=0}
    }
}
// A single in-flight original page. Only textual observations and normalized
// coordinates survive an interleaved preview. A reset discards the whole page.
private final class PageProof {
    static func valid(_ body:[String:Any]) -> Bool {
        guard let page=body["page"] as? Int,page>0 else {return false}
        guard let prior=body["text"],!(prior is NSNull) else {return true}
        return (prior as? String).map {$0.utf8.count<=256*1024} ?? false
    }
    let page:Int, prior:String?
    private var plan=[0],records=[[String:Any]]()
    private var confirmed=false
    private var peaks=[UInt64]()
    private var bytes=0
    init(page:Int,prior:String?) {self.page=page;self.prior=prior}
    var next:Int {plan[records.count]}

    func collect(_ packet:[String:Any]) throws -> [String:Any]? {
        let part=next
        guard packet["proofPage"] as? Int==page,packet["proofPart"] as? Int==part,
              let record=packet["proofRecord"] as? [String:Any],
              let peak=(packet["peakFootprint"] as? NSNumber)?.uint64Value,peak>0
        else {throw LibraryProblem.proofread}
        let size=try JSONSerialization.data(withJSONObject:record).count
        guard size<=2*1024*1024,bytes+size<=8_400_000 else {throw LibraryProblem.proofread}
        bytes+=size
        if part==0 {
            guard let count=record["parts"] as? Int,(0...3).contains(count) else {throw LibraryProblem.proofread}
            plan=Array(0...count)
        }
        records.append(record)
        peaks.append(peak)
        if records.count==plan.count && !confirmed {
            confirmed=true
            let extra=BookSource.proofConfirmations(records)
            guard extra.count<=3,Set(extra).count==extra.count,extra.allSatisfy({(4...6).contains($0)})
            else {throw LibraryProblem.proofread}
            plan.append(contentsOf:extra)
        }
        guard records.count==plan.count else {return nil}
        var row=try BookSource.finishProof(records,prior:prior.map {["text":$0]})
        guard row["text"] is String,row["proof"] is [String:Any] else {throw LibraryProblem.proofread}
        row["page"]=page
        row["proofParts"]=plan
        row["proofPeaks"]=peaks
        row["peakFootprint"]=peaks.max()
        for key in ["footprint","pageOffset","footprintDelta"] {row[key]=packet[key]}
        row["recycle"]=true;row["batchPage"]=1;row["batchLimit"]=1
        return row
    }
}

private final class BackgroundBook: @unchecked Sendable {
    var child:DocumentClient?
    var token=""
    var lastPage=0
    var interrupted=""
    var interruption=""
    private var batchLimit=24
    private var scans=ScanHistory()
    private var sourceKey=""
    private var pages=0
    private var proof:PageProof?
    func recycle(){
        child?.close();child=nil;lastPage=0;batchLimit=24
    }
    func reset(){recycle();token="";sourceKey="";pages=0;proof=nil;scans=ScanHistory()}
    func run(_ op:String,_ body:[String:Any],slow:Bool,pressure:PressureGate?=nil) throws -> [String:Any] {
        let page=body["page"] as? Int ?? 0
        if op=="manual" {
            guard let key=body["key"] as? String,page>0 else {throw LibraryProblem.invalid}
            recycle()
            let c=try DocumentClient(original(key),page:page,pressure:pressure,slow:slow);defer {c.close()}
            _=try c.request("open")
            let row=try c.request("manual \(page)")
            guard row["deferredOCR"] as? Bool != true else {throw LibraryProblem.protection(.rasterBudget)}
            return row
        }
        guard let ticket=body["token"] as? String,UUID(uuidString:ticket) != nil else {throw LibraryProblem.invalid}
        if op=="end" {if ticket==token {reset()};return [:]}
        guard let key=body["key"] as? String else {throw LibraryProblem.invalid}
        func open() throws -> [String:Any] {
            let c=try DocumentClient(original(key),page:page,pressure:pressure,slow:slow)
            child=c
            return try c.request("open")
        }
        func restartForOCR() throws -> DocumentClient {
            recycle()
            let level=SystemLoad.level()
            guard level==1 || (level==2 && (pressure?.mode == .slow || (pressure==nil && slow))) else {
                let host=hostReport(level:level,swap:SystemLoad.swapMiB(),low:pressure?.minimum)
                throw LibraryProblem.handoff(level==4 ? .critical : level==2 ? .systemWarning : .telemetry,
                                             "page=\(page) \(host)")
            }
            _=try open()
            guard let fresh=child else {throw LibraryProblem.invalid}
            return fresh
        }
        if op=="prepare" { reset();token=ticket;sourceKey=key;interrupted="" }
        if ticket==interrupted {throw LibraryProblem.admission("page=\(page) \(interruption)")}
        guard ticket==token,key==sourceKey else {throw LibraryProblem.invalid}
        do {
            if op=="proofread" {
                guard PageProof.valid(body),page<=pages else {throw LibraryProblem.invalid}
                let prior=body["text"] as? String
                let work=proof ?? PageProof(page:page,prior:prior)
                guard work.page==page,work.prior==prior else {throw LibraryProblem.invalid}
                proof=work
                // prepare's open document is reusable until the first page.
                // A text batch must retire before any full-precision raster.
                if lastPage>0 {recycle()}
                if child==nil { _=try open() }
                guard let c=child else {throw LibraryProblem.invalid}
                let data=try c.request("proofread \(page) \(work.next)")
                recycle()
                if data["deferredOCR"] as? Bool == true {throw LibraryProblem.protection(.rasterBudget)}
                let result=try work.collect(data)
                if slow {Thread.sleep(forTimeInterval:0.025)}
                guard let result else {return ["proofPending":true]}
                proof=nil
                return result
            }
            guard proof==nil else {throw LibraryProblem.invalid}
            if child==nil {
                let meta=try open()
                if op=="prepare" {
                    guard let count=meta["pages"] as? Int,count>0 else {throw LibraryProblem.damaged}
                    pages=count
                    return meta
                }
            }
            guard page>0,let c=child else {throw LibraryProblem.invalid}
            let preferFull=scans.fullPages>0
            var full=body["retryOCR"] as? Bool == true
            var previousPass=[String:Any]()
            func command()->String {"extract \(page)" + (full ? " reduced" : preferFull ? " scanFull" : "")}
            // A text batch can keep serving native pages, but must never
            // allocate Vision images after even one page of PDFKit caches.
            var handoff=lastPage>0
            var row=try c.request(command() + (handoff ? " deferOCR":""))
            while row["deferredOCR"] as? Bool == true {
                // At most one clean handoff and one full-resolution fallback.
                // A denied tile must never restart the same sequence of tiles.
                if !full && (row["budgetDeferred"] as? Bool == true || row["fullRetry"] as? Bool == true) {
                    previousPass=row
                    full=true
                }
                else if !handoff {throw LibraryProblem.protection(.rasterBudget)}
                handoff=false
                let fresh=try restartForOCR()
                row=try fresh.request(command())
            }
            if !previousPass.isEmpty {
                row["bandFallback"]=previousPass["bandFallback"] ?? "budget"
                row["bandCount"]=previousPass["bandCount"] ?? 0
                row["tilePeak"]=previousPass["tilePeak"]
            }
            if row["ocrPath"] as? String=="bands" {
                let helper=try restartForOCR()
                var verified=try helper.request("extract \(page) reduced")
                try ScanHistory.verify(row,against:&verified)
                row=verified
            }
            if let request=row["repair"] as? [String:Any] {
                // The only retry is a bounded crop in a fresh helper. Keep
                // the accepted lines unchanged if anchors do not corroborate.
                let encoded=try JSONSerialization.data(withJSONObject:request).base64EncodedString()
                if encoded.utf8.count<=65536 {
                    let helper=try restartForOCR()
                    var candidate=try helper.request("repair \(page) "+encoded)
                    if candidate["deferredOCR"] as? Bool == true {throw LibraryProblem.protection(.rasterBudget)}
                    row["repairPeak"]=candidate.removeValue(forKey:"repairPeak")
                    let ok=BookSource.applyRepair(candidate,to:&row)
                    row["repairAccepted"]=ok
                }
                row.removeValue(forKey:"repair")
            }
            let scan=row["pageType"] as? String == "scan"
            if preferFull && scan {row["bandFallback"]="recent"}
            scans.record(scan:scan, fallback:row["bandFallback"] != nil)
            lastPage+=1
            let footprint=(row["footprint"] as? NSNumber)?.uint64Value ?? 0
            batchLimit=min(batchLimit,slow ? 12:24,row["batchLimit"] as? Int ?? 0)
            row["batchPage"]=lastPage
            row["batchLimit"]=batchLimit
            if lastPage>=batchLimit || footprint==0 || row["recycle"] as? Bool == true {
                row["recycle"]=true
                recycle()
            }
            if slow {Thread.sleep(forTimeInterval:0.025)}
            return row
        } catch {reset();throw error}
    }
}
@MainActor final class LocalLibrary {
    private let io=LibraryIO(), book=BackgroundBook()
    private let processing=DispatchQueue(label:"local.shuyu.extract",qos:.utility,autoreleaseFrequency:.workItem)
    // Admission is on the main actor. All file, PDF and Vision work and
    // helper teardown share ONE serial executor. No waiting on the UI queue.
    private struct Request {
        let op:String, body:[String:Any], selection:[URL], target:URL?
        let reply:ReaderHost.Reply
        let enqueued=ProcessInfo.processInfo.systemUptime
        var background:Bool {op=="prepare" || op=="extract" || op=="proofread"}
        var interactive:Bool {op=="text" || op=="render" || op=="manual"}
    }
    private var pending=[Request]()
    private var running=false
    private var activeProofToken:String?
    private var resume:DispatchWorkItem?
    private var reserveUntil:TimeInterval=0
    private var releasing=false
    private var pressure:DispatchSourceMemoryPressure?
    private var sampling:DispatchSourceTimer?
    private var gate=PressureGate()
    private func pressureDetails() -> String {
        let cause=gate.reason ?? .systemWarning
        let host=hostReport(level:gate.level,swap:gate.swap,low:gate.triggeringLow ?? gate.minimum)
        return "\(cause.explanation) cause=\(cause) \(host)"
    }
    private func admission(_ body:[String:Any])->String {
        LibraryProblem.admission("page=\(body["page"] as? Int ?? 0) \(pressureDetails())").localizedDescription
    }
    private func pressureStatus(_ body:[String:Any])->[String:Any] {
        let busy=memoryBusy()
        return ["busy":busy,"mode":String(describing:gate.mode),"detail":busy ? admission(body):""]
    }
    // A dispatch source reports changes. A new process can start in the
    // middle of an existing warning, before any event reaches its queue.
    private func memoryBusy(signal:UInt32?=nil) -> Bool {
        let measured=SystemLoad.level() ?? 0
        let level:UInt32 = signal==4 ? 4 : signal==2 && measured==1 ? 2 : measured
        let previous=gate.mode
        gate.observe(level:level,swapMiB:SystemLoad.swapMiB(),
                     now:ProcessInfo.processInfo.systemUptime)
        if level == 2 && sampling == nil {
            let timer=DispatchSource.makeTimerSource(queue:.main)
            timer.schedule(deadline:.now()+1,repeating:1)
            timer.setEventHandler { [weak self] in _ = self?.memoryBusy() }
            sampling=timer;timer.resume()
        } else if level != 2 {
            sampling?.cancel();sampling=nil
        }
        if gate.mode == .waiting && previous != .waiting {
            let details=pressureDetails()
            processing.async { [book] in
                if !book.token.isEmpty {book.interrupted=book.token;book.interruption=details}
                book.reset()
            }
        }
        return gate.mode == .waiting
    }
    func reset() {
        sampling?.cancel();sampling=nil
        resume?.cancel();resume=nil;reserveUntil=0
        activeProofToken=nil
        let stale=pending;pending.removeAll()
        for r in stale {r.reply("",LibraryProblem.invalid.localizedDescription)}
        processing.async { [book,io] in book.reset();io.selection.removeAll();io.transfers.removeAll() }
    }
    func receive(_ body:[String:Any],from view:WKWebView,reply:@escaping ReaderHost.Reply) {
        guard let op=body["op"] as? String else {return reply("","缺少操作")}
        if pressure==nil {
            let source=DispatchSource.makeMemoryPressureSource(eventMask:[.normal,.warning,.critical],queue:.main)
            source.setEventHandler { [weak self] in
                guard let self,let event=self.pressure?.data else {return}
                _=self.memoryBusy(signal:event.contains(.critical) ? 4 : (event.contains(.warning) ? 2 : 1))
            }
            pressure=source;source.resume()
        }
        if op=="pressure" {
            guard let data=try? JSONSerialization.data(withJSONObject:pressureStatus(body)) else {
                return reply("{\"busy\":true}","")
            }
            return reply(String(decoding:data,as:UTF8.self),"")
        }
        if op=="select" || op=="zipStart" {
            guard let window=view.window else {return reply("","窗口不可用")}
            Task {
                var selected=[URL](),destination:URL?
                if op=="select" {
                    let panel=ReaderHost.makeOpenPanel(multiple:true)
                    if await panel.beginSheetModal(for:window) == .OK { selected=panel.urls }
                } else {
                    destination=await chooseZipDestination(ReaderHost.zipFilename(body["name"] as? String ?? "书屿.zip"),in:window)
                }
                dispatch(op,body,selected,destination,reply)
            }
        } else {dispatch(op,body,[],nil,reply)}
    }
    private func dispatch(_ op:String,_ body:[String:Any],_ selection:[URL],_ target:URL?,_ reply:@escaping ReaderHost.Reply) {
        if op=="reading" {
            reserveReader()
            return reply("{}","")
        }
        let request=Request(op:op,body:body,selection:selection,target:target,reply:reply)
        if op=="proofread" {
            guard activeProofToken==nil,!pending.contains(where:{$0.op=="proofread"}),
                  let token=body["token"] as? String,UUID(uuidString:token) != nil,PageProof.valid(body)
            else {return reply("",LibraryProblem.invalid.localizedDescription)}
        }
        if op=="end",let token=body["token"] as? String {
            // An abort while a page is waiting for a quiet interval must
            // release both promises. Never interrupt a different book.
            if activeProofToken==token {activeProofToken=nil}
            let cancelled=pending.filter {$0.background && $0.body["token"] as? String == token}
            pending.removeAll {$0.background && $0.body["token"] as? String == token}
            for r in cancelled {r.reply("",LibraryProblem.invalid.localizedDescription)}
        }
        let cleanup=op=="end" || op=="discard"
        guard pending.count+(activeProofToken == nil ? 0:1) < (cleanup ? 16 : request.interactive ? 14 : 12) else {
            return reply("","文件任务较多，请稍后重试。")
        }
        if request.interactive {reserveReader()}
        pending.append(request)
        advance()
    }
    private func reserveReader() {
        reserveUntil=ProcessInfo.processInfo.systemUptime+0.35
        guard !releasing else {return}
        releasing=true
        processing.async { [book] in
            book.recycle()
            DispatchQueue.main.async {self.releasing=false}
        }
    }
    private func advance(){
        guard !running,!pending.isEmpty else {return}
        // Cleanup and interactive work never wait on a quiet interval. A
        // background wait is renewed via JS, without consuming a retry.
        let index=pending.firstIndex {$0.interactive} ?? pending.firstIndex {!$0.background} ?? 0
        let next=pending[index], now=ProcessInfo.processInfo.systemUptime
        if next.background && now<reserveUntil && now-next.enqueued<15 {
            if resume==nil {
                let item=DispatchWorkItem { [weak self] in self?.resume=nil;self?.advance() }
                resume=item
                DispatchQueue.main.asyncAfter(deadline:.now()+(reserveUntil-now),execute:item)
            }
            return
        }
        pending.remove(at:index)
        if next.background && now-next.enqueued>=15 {
            next.reply("{\"yielded\":true}","");return advance()
        }
        if next.background || next.interactive || next.op=="finish" {
            let waiting=memoryBusy()
            if waiting && (!next.interactive || next.op=="manual" || gate.level != 2) {
                next.reply("",admission(next.body));return advance()
            }
        }
        let op=next.op, body=next.body, selection=next.selection, target=next.target
        let window=gate
        let slow=window.mode == .slow || body["slow"] as? Bool == true
        if op=="proofread" {activeProofToken=body["token"] as? String}
        // nil is strictly internal. Re-enter normal priority and pressure
        // admission between regions without resolving the page promise.
        let reply:@MainActor (String?,String)->Void={ [self] result,error in
            running=false
            let cancelled=op=="proofread" && activeProofToken==nil
            if op=="proofread" {activeProofToken=nil}
            if cancelled {next.reply("",LibraryProblem.invalid.localizedDescription)}
            else if let result {next.reply(result,error)}
            else {pending.insert(next,at:0)}
            advance()
        }
        running=true
        processing.async(qos:next.interactive ? .userInitiated:.utility) { [book,io] in
            do {
                let row:[String:Any]
                if next.background || op=="manual" || op=="end" {row=try book.run(op,body,slow:slow,pressure:window)}
                else if op=="text" || op=="render" {
                    book.recycle()
                    guard let key=body["key"] as? String,let n=body["page"] as? Int else {throw LibraryProblem.invalid}
                    let command:String
                    if op=="render",let width=body["width"] as? NSNumber,let pixels=body["maxPixels"] as? NSNumber {
                        command="render \(n) \(width.doubleValue) \(pixels.doubleValue)"
                    } else {
                        command="\(op) \(n) \(body["side"] as? Int ?? 0)"
                    }
                    let c=try DocumentClient(original(key),page:n)
                    defer {c.close()}
                    row=try c.request(command)
                } else {
                    if ["start","zipStart","zipBook","finish","locate"].contains(op) {book.recycle()}
                    row=try io.run(op,body:body,urls:selection,destination:target,pressure:window)
                }
                if op=="proofread",row["proofPending"] as? Bool==true {
                    DispatchQueue.main.async {reply(nil,"")}
                    return
                }
                let data=try JSONSerialization.data(withJSONObject:row)
                if op=="proofread" && data.count>8_400_000 {throw LibraryProblem.proofread}
                let json=String(decoding:data,as:UTF8.self)
                DispatchQueue.main.async {reply(json,"")}
            } catch {
                let problem=error as? LibraryProblem
                let message=problem?.localizedDescription ?? "本机文件处理失败，请检查可用空间或原书。"
                DispatchQueue.main.async {
                    // An actual worker interruption invalidates earlier yellow
                    // samples. Plain admission waits never extend the hold.
                    if problem?.isMemoryProtection==true {
                        self.gate.requireFreshWindow(now: ProcessInfo.processInfo.systemUptime)
                        _=self.memoryBusy()
                    }
                    reply("",message)
                }
            }
        }
    }
}
