import Foundation
import PDFKit
import ImageIO
import UniformTypeIdentifiers
import Darwin

// A long-standing warning can outlive the workload that caused it. Require
// consecutive samples before resuming at lower cost. A rising swap trend
// starts a new observation period, even if the kernel level did not change.
struct PressureGate {
    enum Mode { case normal, waiting, slow }
    private(set) var mode: Mode = .normal
    private(set) var level: UInt32 = 1
    private(set) var swap: UInt64?
    private(set) var reason: WorkerBudget.StopReason?
    private(set) var triggeringLow: UInt64?
    var minimum: UInt64? { since == nil ? nil : low }
    private var since: TimeInterval?
    private var previous: TimeInterval?
    private var low: UInt64 = 0
    private var stableSeconds: TimeInterval = 15

    // An actual worker stop invalidates any previously stable warning.
    // Admission polls alone must not keep restarting this clock.
    mutating func requireFreshWindow(now: TimeInterval) {
        mode = .waiting
        stableSeconds = 45
        since = nil
        previous = now
    }

    @discardableResult mutating func observe(level:UInt32, swapMiB:UInt64?, now:TimeInterval) -> Mode {
        self.level=level; swap=swapMiB
        if let previous, now < previous { since=nil }
        guard level == 2, let used=swapMiB else {
            since=nil; previous=nil
            mode = level == 1 ? .normal : .waiting
            reason = level == 1 ? nil : level == 4 ? .critical : .telemetry
            triggeringLow=nil
            if mode == .normal {stableSeconds=15}
            return mode
        }
        let rising=since != nil && used > low && used-low >= 32
        if since == nil || now - (previous ?? now) > 3 || rising {
            reason = rising ? .swapGrowth : .systemWarning
            triggeringLow = rising ? low:nil
            low=used; since=now
        }
        low=min(low,used); previous=now
        mode = now - (since ?? now) >= stableSeconds ? .slow : .waiting
        if mode == .slow {stableSeconds=15;reason=nil;triggeringLow=nil}
        return mode
    }
}

// A worker never leaves slow mode in the middle of its lifetime. The parent
// decides whether a new process may run after a warning has stabilized.
final class WorkerBudget: @unchecked Sendable {
    // Exit codes remain valid if a final sample cannot be delivered. A warning event can
    // arrive even if polling reports an unchanged, stable yellow level.
    enum StopReason: Int32, CaseIterable, Sendable {
        case footprint = 80
        case systemWarning = 81
        case warningEvent = 82
        case critical = 83
        case swapGrowth = 84
        case telemetry = 85
        case rasterBudget = 86

        var explanation: String {
            switch self {
            case .footprint: return "解析进程物理内存达到 192 MiB"
            case .systemWarning: return "系统内存压力转黄"
            case .warningEvent: return "收到系统内存警告"
            case .critical: return "系统内存压力严重"
            case .swapGrowth: return "交换空间用量从低点增加至少 32 MiB"
            case .telemetry: return "无法读取内存监测数据"
            case .rasterBudget: return "图像处理所需内存余量不足"
            }
        }
    }
    private static let mib: UInt64 = 1_048_576
    private static let stop = 192 * mib
    private let slow: Bool
    private let conservative: Bool
    private let lock = NSLock()
    private var low: UInt64?
    private var page = 0
    private var initial: UInt64?
    private var peak: UInt64 = 0

    // Only numeric metadata leaves the worker. The peak covers its lifetime,
    // the signed trend is relative to the start of this page (both in bytes).
    struct Reading: Codable, Sendable {
        let page: Int, pid: Int32, used: UInt64, peak: UInt64, delta: Int64
        let level: UInt32?, swap: UInt64?, low: UInt64?
        var fields: String {
            func mib(_ bytes:Int64)->String {
                String(format:"%.2f",locale:Locale(identifier:"en_US_POSIX"),Double(bytes)/1048576)
            }
            return "page=\(page) pid=\(pid) physMiB=\(mib(Int64(clamping:used))) peakMiB=\(mib(Int64(clamping:peak))) trendMiB=\(mib(delta)) level=\(level.map(String.init) ?? "?") swapMiB=\(swap.map(String.init) ?? "?") lowMiB=\(low.map(String.init) ?? "?")"
        }
    }

    init(slow: Bool, swapMiB: UInt64?, conservative:Bool=false, page:Int=0) {
        self.slow = slow
        self.conservative = slow || conservative
        self.low = swapMiB
        self.page = page
    }

    func canContinue(level: UInt32?, footprint: UInt64) -> Bool {
        stopReason(level: level, footprint: footprint) == nil
    }

    func stopReason(level: UInt32?, footprint: UInt64) -> StopReason? {
        if level == 4 {return .critical}
        if footprint >= Self.stop {return .footprint}
        guard footprint > 0, level == 1 || level == 2 else {return .telemetry}
        return !slow && level == 2 ? .systemWarning : nil
    }

    // The timer and the page thread can both sample between image passes.
    func swapStable(_ current: UInt64?) -> Bool {
        swapStopReason(current) == nil
    }

    func swapStopReason(_ current: UInt64?) -> StopReason? {
        lock.withLock { updateSwap(current) }
    }

    private func updateSwap(_ current: UInt64?) -> StopReason? {
        guard let current, let minimum = low else { return .telemetry }
        low = min(current, minimum)
        return current > minimum && current - minimum >= 32 ? .swapGrowth : nil
    }

    func sample(page next:Int? = nil, level:UInt32?, footprint:UInt64,
                swapMiB:UInt64?) -> (reading:Reading, stop:StopReason?) {
        lock.withLock {
            if let next {page=next; initial=footprint}
            peak=max(peak,footprint)
            let delta=Int64(clamping:footprint)-Int64(clamping:initial ?? footprint)
            let stop=stopReason(level:level,footprint:footprint) ?? (level==2 ? updateSwap(swapMiB) : nil)
            let reading=Reading(page:page,pid:ProcessInfo.processInfo.processIdentifier,
                                used:footprint,peak:peak,delta:delta,level:level,swap:swapMiB,low:low)
            return (reading,stop)
        }
    }

    // Avoid starting another page if one more increase of this size would
    // exceed the soft limit. The current page is still committed in full.
    func batchLimit(footprint: UInt64, delta: Int64 = 0) -> Int {
        if footprint == 0 || footprint >= 140 * Self.mib { return 0 }
        let projected=footprint+UInt64(clamping:delta)
        if projected >= 140 * Self.mib {return 0}
        if projected >= 110 * Self.mib { return 6 }
        if conservative || projected >= 80 * Self.mib { return 12 }
        return 24
    }

    func allowsRaster(footprint: UInt64, bytes: Int, vision: Bool = true) -> Bool {
        guard batchLimit(footprint: footprint) > 0, bytes > 0 else { return false }
        // Leave room for a second buffer plus recognition or JPEG encoding.
        // The watchdog remains active for framework allocations we cannot predict.
        let reserve = (vision ? (conservative ? 56 : 48) : 16) * Self.mib
        let remaining = Self.stop - footprint
        return remaining > reserve && UInt64(bytes) < (remaining - reserve) / 2
    }
}

enum SystemLoad {
    static func level() -> UInt32? {
        var value:UInt32=0, size=MemoryLayout<UInt32>.size
        return sysctlbyname("kern.memorystatus_vm_pressure_level",&value,&size,nil,0)==0 ? value : nil
    }
    static func swapMiB() -> UInt64? {
        var value=xsw_usage(), size=MemoryLayout<xsw_usage>.size
        guard sysctlbyname("vm.swapusage",&value,&size,nil,0)==0 else {return nil}
        return value.xsu_used / 1048576
    }
}

enum LibraryProblem: LocalizedError {
    case invalid, damaged, size, memory, timeout, unavailable, inconsistent
    case proofread
    case protection(WorkerBudget.StopReason)
    case observed(WorkerBudget.StopReason,WorkerBudget.Reading)
    case handoff(WorkerBudget.StopReason,String)
    case admission(String)
    case interrupted(Int32)
    var isMemoryProtection: Bool {
        switch self {
        case .protection, .observed, .handoff, .memory: return true
        default: return false
        }
    }
    static func memoryProtection(exitStatus: Int32) -> LibraryProblem? {
        if exitStatus == 77 {return .memory}
        return WorkerBudget.StopReason(rawValue:exitStatus).map { .protection($0) }
    }
    var errorDescription: String? {
        switch self {
        case .protection(let cause): return "内存保护已暂停识别，[shuyu:\(cause)] \(cause.explanation)，已保留断点。"
        case .observed(let cause,let reading): return "\(LibraryProblem.protection(cause).localizedDescription) \(reading.fields)"
        case .handoff(let cause,let host): return "\(LibraryProblem.protection(cause).localizedDescription) stage=handoff \(host)"
        case .admission(let details): return "内存保护已暂停队列，[shuyu:admission] 等待系统稳定后继续。\(details)"
        case .interrupted(let status): return "识别进程异常退出，已保留原书和断点。 [shuyu:interrupted] signal=\(status)"
        case .invalid: return "文件任务无效或已取消。"
        case .proofread: return "本页高清复核未完成，已保留原有文字与断点，请稍后重试。"
        case .damaged: return "PDF 无法打开，请检查原书是否损坏或加密。"
        case .size: return "文件为空或超过 256 MiB。"
        case .memory: return "内存保护已暂停识别，[shuyu:legacy] 已保留断点。"
        case .timeout: return "识别超时，已保留原书和断点。 [shuyu:timeout]"
        case .unavailable: return "原书不可用，请从备份恢复。"
        case .inconsistent: return "文件校验失败，未替换书库记录。"
        }
    }
}

// Duplex commands on stdin keep the emergency reading independent of stdout,
// which may already be partway through a large page when the timer fires.
// The exit code is authoritative. Never delay termination to deliver a report.
enum WorkerChannel {
    static func pair() throws -> (FileHandle,FileHandle) {
        var fds=[Int32](repeating:-1,count:2)
        guard socketpair(AF_UNIX,SOCK_STREAM,0,&fds)==0 else {throw LibraryProblem.invalid}
        let writer=FileHandle(fileDescriptor:fds[0],closeOnDealloc:true)
        let reader=FileHandle(fileDescriptor:fds[1],closeOnDealloc:true)
        var enabled:Int32=1
        guard fcntl(fds[0],F_SETFD,FD_CLOEXEC)==0, fcntl(fds[1],F_SETFD,FD_CLOEXEC)==0,
              setsockopt(fds[0],SOL_SOCKET,SO_NOSIGPIPE,&enabled,socklen_t(MemoryLayout.size(ofValue:enabled)))==0
        else {throw LibraryProblem.invalid}
        return (writer,reader)
    }
    static func report(_ reading:WorkerBudget.Reading, to fd:Int32=STDIN_FILENO) {
        guard let data=try? JSONEncoder().encode(reading) else {return}
        _=data.withUnsafeBytes {Darwin.send(fd,$0.baseAddress,$0.count,MSG_DONTWAIT)}
    }
    static func read(from handle:FileHandle, pid:Int32) -> WorkerBudget.Reading? {
        var bytes=[UInt8](repeating:0,count:1024)
        let count=Darwin.recv(handle.fileDescriptor,&bytes,bytes.count,MSG_DONTWAIT)
        guard count>0,let reading=try? JSONDecoder().decode(WorkerBudget.Reading.self,
                                                           from:Data(bytes.prefix(count))),
              reading.pid==pid else {return nil}
        return reading
    }
}

// A private subprocess reads one document and returns a single page at a time.
// No web content, network service, user preferences, or library database here.
enum DocumentService {
    static func footprint() -> UInt64 {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout.size(ofValue: info) / MemoryLayout<integer_t>.stride)
        let rc = withUnsafeMutablePointer(to: &info) { pointer in
            pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return rc == KERN_SUCCESS ? info.phys_footprint : 0
    }

    static func run(_ url: URL) -> Never {
        let q = DispatchQueue(label: "local.shuyu.memory", qos: .userInitiated)
        let watch = DispatchSource.makeTimerSource(queue: q)
        watch.schedule(deadline: .now(), repeating: .milliseconds(80))
        let env=ProcessInfo.processInfo.environment
        // A conservative retry on green does not authorize a new yellow
        // warning. Carry the host's low watermark across OCR process restarts.
        let slow = SystemLoad.level() == 2 && env["SHUYU_GATE"] != "normal"
        let firstPage=Int(env["SHUYU_PAGE"] ?? "") ?? 0
        let minimum=UInt64(env["SHUYU_LOW_MIB"] ?? "") ?? SystemLoad.swapMiB()
        let budget = WorkerBudget(slow:slow, swapMiB:minimum,
                                  conservative:env["SHUYU_SLOW"]=="1", page:firstPage)
        let stopping=NSLock()
        // Check synchronously as well as on the timer. The preview size is
        // already capped at 2048, so bounding its square is conservative.
        let check: @Sendable (Int?,Int,WorkerBudget.StopReason?) -> WorkerBudget.Reading = { page,previewSide,event in
            let sample=budget.sample(page:page,level:SystemLoad.level(),footprint:footprint(),swapMiB:SystemLoad.swapMiB())
            var stop=event == .critical ? event : sample.stop ?? event
            if stop == nil && previewSide != 0 &&
                !budget.allowsRaster(footprint:sample.reading.used, bytes:previewSide*previewSide*4, vision:false) {
                stop = .rasterBudget
            }
            if let reason=stop {
                // At most one report, including when a warning races the watchdog.
                stopping.lock()
                WorkerChannel.report(sample.reading)
                _exit(reason.rawValue)
            }
            return sample.reading
        }
        watch.setEventHandler { _ = check(nil,0,nil) }
        let pressure = DispatchSource.makeMemoryPressureSource(eventMask: [.warning,.critical], queue:q)
        pressure.setEventHandler {
            let reason: WorkerBudget.StopReason = pressure.data.contains(.critical) ? .critical : .warningEvent
            _ = check(nil,0,reason)
        }
        watch.resume()
        pressure.resume()
        DispatchQueue.global(qos:.utility).async {
            let source = BookSource(token: UUID(),separateFallback:true)
            var pdf: PDFDocument?
            var pageWindow=PDFPageWindow()
            var finishedProof=false
            while !finishedProof,let line=readLine() {
                autoreleasepool {
                    var budgetDeferred = false
                    do {
                        let args=line.split(separator:" ").map(String.init)
                        guard let op=args.first else { throw LibraryProblem.invalid }
                        let n=args.count > 1 ? Int(args[1]) ?? 0 : 0
                        _ = check(op=="open" ? firstPage:n,0,nil)
                        if op=="extract" || op=="manual" {
                            if pdf != nil { throw LibraryProblem.invalid }
                            let raw=try source.execute("extract",data:op=="manual" ? "force":args.contains("scanFull") ? "scanFull":"",page:n,
                                                       deferOCR:args.last=="deferOCR",reduced:op=="extract" && args.contains("reduced"),
                                                       allowOCR: { bytes in
                                if !budget.allowsRaster(footprint:check(nil,0,nil).used, bytes:bytes) {
                                    // A fresh full pass cannot fall back again.
                                    if op=="manual" || args.contains("reduced") { _=check(nil,0,.rasterBudget) }
                                    budgetDeferred = true
                                }
                                return !budgetDeferred
                            })
                            guard raw.utf8.count <= 8_400_000,
                                  var obj=try JSONSerialization.jsonObject(with:Data(raw.utf8)) as? [String:Any]
                            else { throw LibraryProblem.invalid }
                            let reading = check(nil,0,nil)
                            let scanned = obj["ocrPath"] != nil || obj["ocr"] as? Bool == true || obj["pageType"] as? String == "blank"
                            let count = scanned ? 1 : budget.batchLimit(footprint:reading.used, delta:reading.delta)
                            obj["pageOffset"] = source.pageOffset
                            obj["footprint"] = reading.used
                            obj["peakFootprint"] = reading.peak
                            obj["footprintDelta"] = reading.delta
                            obj["batchLimit"] = count
                            obj["recycle"] = scanned || count == 0
                            try encode(obj)
                        } else if op=="proofread" {
                            // One baseline or one region per process. Never send
                            // prior text to the child or retain raster caches for
                            // the next pass. Only completed observations leave it.
                            finishedProof=true
                            guard pdf==nil,n>0,args.count==3,let part=Int(args[2]),(0...6).contains(part)
                            else {throw LibraryProblem.invalid}
                            let record=try source.proof(page:n,part:part) { bytes in
                                let used=check(nil,0,nil).used
                                if !budget.allowsRaster(footprint:used,bytes:bytes) {
                                    _=check(nil,0,.rasterBudget)
                                }
                                return true
                            }
                            let reading=check(nil,0,nil)
                            let packet:[String:Any]=["proofPage":n,"proofPart":part,"proofRecord":record,
                                "pageOffset":source.pageOffset,"footprint":reading.used,
                                "peakFootprint":reading.peak,"footprintDelta":reading.delta]
                            let data=try JSONSerialization.data(withJSONObject:packet)
                            guard data.count<=2*1024*1024 else {throw LibraryProblem.proofread}
                            _=check(nil,0,nil)
                            send(String(decoding:data,as:UTF8.self))
                        } else if op=="repair" {
                            // Private stdin only. The payload never enters argv, logs or the web bridge.
                            guard pdf==nil, n>0, args.count==3, args[2].utf8.count <= 65536,
                                  let data=Data(base64Encoded:args[2]),
                                  let request=try JSONSerialization.jsonObject(with:data) as? [String:Any]
                            else {throw LibraryProblem.invalid}
                            var outcome=try source.repair(page:n,request:request) { bytes in
                                let sample=check(nil,0,nil)
                                if !budget.allowsRaster(footprint:sample.used,bytes:bytes) {
                                    _=check(nil,0,.rasterBudget)
                                }
                                return true
                            }
                            outcome["repairPeak"]=check(nil,0,nil).peak
                            try encode(outcome)
                        } else if op=="open" {
                            try encode(["pages":try source.openLocalFile(url)])
                        } else {
                            if pdf==nil {pdf=PDFDocument(url:url)}
                            guard let doc=pdf,!doc.isLocked,doc.pageCount>0 else {throw LibraryProblem.damaged}
                            if op=="info" {
                                let side = args.last=="small" ? 280 : 560
                                try encode(metadata(doc,coverSide:side) { _ = check(nil,side,nil) })
                            }
                            else {
                                guard (1...doc.pageCount).contains(n),let page=pageWindow.page(in:doc,url:url,index:n-1),let ref=page.pageRef else {throw LibraryProblem.invalid}
                                let box=page.bounds(for:.cropBox)
                                let rotated=page.rotation % 180 != 0
                                let width=rotated ? box.height:box.width, height=rotated ? box.width:box.height
                                if op=="render" {
                                    let side:Int
                                    if args.count==4 {
                                        guard let wanted=Double(args[2]),wanted.isFinite,wanted>0,
                                              let pixels=Double(args[3]),pixels.isFinite,pixels>0,
                                              width.isFinite,height.isFinite,width>0,height>0 else {throw LibraryProblem.invalid}
                                        let scale=min(wanted/width,sqrt(pixels/width/height))
                                        side=Int(min(2048,ceil(max(width,height)*scale)))
                                    } else {
                                        side=min(max(args.count>2 ? Int(args[2]) ?? 0 : 0,360),2048)
                                    }
                                    _ = check(nil,side,nil)
                                    guard let jpg=jpeg(ref,side:side) else {throw LibraryProblem.damaged}
                                    try encode(["image":jpg])
                                } else {
                                    let preview=BookSource.preview(page,ref:ref)
                                    var row:[String:Any]=["text":preview.text,"mixed":BookSource.hasImage(ref),
                                                         "w":width,"h":height]
                                    if let layout=preview.layout {row["layout"]=layout}
                                    try encode(row)
                                }
                            }
                        }
                    } catch let retry as BookSource.RetryScan {
                        do { try encode(["deferredOCR":true,"fullRetry":true,"bandCount":retry.count,
                                     "bandFallback":retry.reason,"tilePeak":check(nil,0,nil).peak]) }
                        catch { send("{\"failed\":true}") }
                    } catch is BookSource.DeferredOCR {
                        send(budgetDeferred ? "{\"deferredOCR\":true,\"budgetDeferred\":true}" : "{\"deferredOCR\":true}")
                    } catch { send(finishedProof ? "{\"proofFailed\":true}":"{\"failed\":true}") }
                }
            }
            source.close()
            exit(0)
        }
        withExtendedLifetime((watch,pressure)) {dispatchMain()}
    }
    static func send(_ text:String) {
        let limited = text.utf8.count > 8400000 ? "{\"failed\":true}" : text
        FileHandle.standardOutput.write(Data((limited+"\n").utf8))
    }
    static func encode(_ value:[String:Any]) throws {
        send(String(decoding:try JSONSerialization.data(withJSONObject:value),as:UTF8.self))
    }
    static func jpeg(_ ref: CGPDFPage,side:Int)->String? {
        guard let image=BookSource.image(ref,longSide:side) else {return nil}
        let out=NSMutableData()
        guard let target=CGImageDestinationCreateWithData(out,UTType.jpeg.identifier as CFString,1,nil) else {return nil}
        CGImageDestinationAddImage(target,image,[kCGImageDestinationLossyCompressionQuality:0.90] as CFDictionary)
        guard CGImageDestinationFinalize(target) else {return nil}
        return out.base64EncodedString()
    }
    static func metadata(_ doc:PDFDocument,coverSide:Int,beforeCover:()->Void)->[String:Any] {
        let attrs=doc.documentAttributes
        var toc=[[String:Any]](), visited=0
        func walk(_ node:PDFOutline,_ level:Int) {
            guard level<=30,visited<5000 else {return}
            for i in 0..<min(5000,node.numberOfChildren) {
                if visited>=5000 {return}
                visited+=1
                guard let child=node.child(at:i) else {continue}
                let dest=child.destination ?? (child.action as? PDFActionGoTo)?.destination
                if let page=dest?.page {
                    let index=doc.index(for:page)
                    if index != NSNotFound,index<doc.pageCount {
                        let label=String((child.label ?? "").prefix(240))
                        toc.append(["page":index+1,"depth":level,"title":label])
                    }
                }
                walk(child,level+1)
            }
        }
        if let root=doc.outlineRoot {walk(root,0)}
        // Outline traversal itself can warm a substantial PDFKit cache.
        let cover=doc.page(at:0)?.pageRef.flatMap { ref in
            beforeCover()
            return jpeg(ref,side:coverSide)
        } ?? ""
        return ["pages":doc.pageCount,"toc":toc,"cover":cover,
                "title":String((attrs?[PDFDocumentAttribute.titleAttribute] as? String ?? "").prefix(250)),
                "author":String((attrs?[PDFDocumentAttribute.authorAttribute] as? String ?? "").prefix(120))]
    }
}

// Owned by a serial queue. A blocked parser can only delay the background queue.
// Pipes transport framed JSON, never paths from JavaScript or an entire PDF.
final class DocumentClient: @unchecked Sendable {
    let process=Process(), input:FileHandle, output=Pipe()
    private let gate=NSLock()
    private let exited=DispatchGroup()
    private var timedOut=false
    init(_ file:URL, page:Int=0, pressure:PressureGate?=nil, slow:Bool=false) throws {
        guard let executable=Bundle.main.executableURL else {throw LibraryProblem.invalid}
        process.executableURL=executable
        process.arguments=["--document-service",file.path]
        var env=ProcessInfo.processInfo.environment
        env["SHUYU_PAGE"]=String(page)
        env["SHUYU_GATE"]=pressure.map {String(describing:$0.mode)}
        env["SHUYU_LOW_MIB"]=pressure?.minimum.map(String.init)
        env["SHUYU_SLOW"]=slow ? "1":"0"
        process.environment=env
        let (outbound,inbound)=try WorkerChannel.pair()
        input=outbound
        process.standardInput=inbound
        defer {try? inbound.close()}
        process.standardOutput=output
        process.standardError=FileHandle.nullDevice
        // Register before launch. Waiting via a task's run loop from the
        // serial queue can strand a completed page during rapid recycling.
        exited.enter()
        process.terminationHandler = { [exited] _ in exited.leave() }
        do {try process.run()}
        catch {process.terminationHandler=nil;exited.leave();throw error}
    }
    func close(){
        // EOF asks the helper to close PDFKit and exit. Never wait indefinitely
        // for Foundation to deliver an already exited child's notification.
        try? input.close()
        if exited.wait(timeout:.now()+1) == .timedOut && process.isRunning {
            process.terminate()
            if exited.wait(timeout:.now()+1) == .timedOut && process.isRunning {
                Darwin.kill(process.processIdentifier,SIGKILL)
                _ = exited.wait(timeout:.now()+0.5)
            }
        }
        try? output.fileHandleForReading.close()
    }
    func request(_ command:String) throws -> [String:Any] {
        let timeout=DispatchWorkItem { [weak self] in
            guard let self else{return}
            gate.withLock {self.timedOut=true}
            if process.isRunning {Darwin.kill(process.processIdentifier,SIGKILL)}
        }
        DispatchQueue.global().asyncAfter(deadline:.now()+90,execute:timeout)
        defer {timeout.cancel()}
        do {
            try input.write(contentsOf:Data((command+"\n").utf8))
            var data=Data()
            while data.count<8500000 {
                let bytes=autoreleasepool {output.fileHandleForReading.availableData}
                guard !bytes.isEmpty else {break}
                data.append(bytes)
                if data.last==10 {break}
            }
            if data.last==10, let row=try JSONSerialization.jsonObject(with:data) as? [String:Any],
               row["failed"]==nil {return row}
        } catch { /* Wait briefly for the exit reason after a broken pipe. */ }
        if gate.withLock({timedOut}) {throw LibraryProblem.timeout}
        if exited.wait(timeout:.now()+0.5) == .success {
            if process.terminationReason == .uncaughtSignal {throw LibraryProblem.interrupted(process.terminationStatus)}
            if let failure=LibraryProblem.memoryProtection(exitStatus:process.terminationStatus) {
                if case .protection(let cause)=failure,
                   let reading=WorkerChannel.read(from:input,pid:process.processIdentifier) {
                    throw LibraryProblem.observed(cause,reading)
                }
                throw failure
            }
        }
        throw LibraryProblem.damaged
    }
}
