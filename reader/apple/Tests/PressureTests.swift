import Foundation

// Simulated kernel readings and a monotonic clock. No real memory pressure,
// swap allocation or wall-clock sleeps are needed.
@main
struct PressureTests {
    static func sample(_ gate: inout PressureGate, _ now: TimeInterval, _ level: UInt32,
                       _ swap: UInt64?, _ expected: PressureGate.Mode, line: UInt = #line) {
        let actual = gate.observe(level: level, swapMiB: swap, now: now)
        precondition(actual == expected && gate.mode == expected,
                     "line \(line), t=\(now), level=\(level), swapMiB=\(String(describing: swap)), expected \(expected), returned \(actual), stored \(gate.mode)")
    }

    // The first valid warning sample starts the clock, not the first second.
    static func stable(_ gate: inout PressureGate, from start: TimeInterval, swap: UInt64) {
        for second in 0...15 {
            sample(&gate, start + Double(second), 2, swap, second < 15 ? .waiting : .slow)
        }
    }

    static func main() throws {
        let mib: UInt64 = 1_048_576
        if CommandLine.arguments.dropFirst().first=="--document-service" {
            // Real IPC with synthetic readings. No PDF, Vision or actual pressure.
            guard readLine()=="open" else {_exit(1)}
            FileHandle.standardOutput.write(Data("{\"pages\":827}\n".utf8))
            guard readLine()=="extract 8" else {_exit(1)}
            let budget=WorkerBudget(slow:true,swapMiB:490)
            _=budget.sample(page:8,level:2,footprint:12*mib,swapMiB:490)
            let sample=budget.sample(level:2,footprint:60*mib,swapMiB:522)
            FileHandle.standardOutput.write(Data("{\"partial\":".utf8))
            WorkerChannel.report(sample.reading)
            _exit(sample.stop!.rawValue)
        }
        do {
            let client=try DocumentClient(URL(fileURLWithPath:"/dev/null"))
            defer {client.close()}
            let metadata=try client.request("open")
            precondition(metadata["pages"] as? Int==827)
            do {
                _=try client.request("extract 8")
                preconditionFailure("partial page accepted")
            } catch LibraryProblem.observed(let cause,let reading) {
                precondition(cause == .swapGrowth && reading.pid==client.process.processIdentifier)
                precondition(reading.page==8 && reading.delta==Int64(48*mib) && reading.swap==522)
            }
            print("PASS partial output discarded, terminal swap sample delivered over the worker channel")
        }
        let normal = WorkerBudget(slow: false, swapMiB: nil)
        let slow = WorkerBudget(slow: true, swapMiB: 500)
        for reason in WorkerBudget.StopReason.allCases {
            guard case .protection(let reported)? = LibraryProblem.memoryProtection(exitStatus: reason.rawValue) else {
                preconditionFailure("worker stop lost its cause")
            }
            let error = LibraryProblem.protection(reported)
            precondition(reported == reason && error.isMemoryProtection)
            precondition(error.localizedDescription.contains("内存保护") &&
                         error.localizedDescription.contains(reason.explanation))
        }
        guard case .memory? = LibraryProblem.memoryProtection(exitStatus: 77) else {
            preconditionFailure("legacy status 77")
        }
        precondition(!LibraryProblem.damaged.isMemoryProtection)
        precondition(!LibraryProblem.timeout.isMemoryProtection && !LibraryProblem.interrupted(9).isMemoryProtection)
        let denied=LibraryProblem.admission("page=8 level=4")
        precondition(!denied.isMemoryProtection && denied.localizedDescription.hasPrefix("内存保护已暂停队列，"))
        let handoff=LibraryProblem.handoff(.critical,"page=8 hostPid=10 hostPhysMiB=53 level=4")
        precondition(handoff.isMemoryProtection && handoff.localizedDescription.contains("[shuyu:critical]") &&
                     handoff.localizedDescription.contains("stage=handoff page=8 hostPid=10"))
        precondition(LibraryProblem.memoryProtection(exitStatus: 1) == nil)
        precondition(normal.stopReason(level: 2, footprint: 30*mib) == .systemWarning)
        precondition(normal.stopReason(level: 1, footprint: 192*mib) == .footprint)
        precondition(slow.stopReason(level: 2, footprint: 0) == .telemetry)
        precondition(slow.stopReason(level: nil, footprint: 60*mib) == .telemetry)
        precondition(slow.stopReason(level: 4, footprint: 60*mib) == .critical)
        precondition(slow.swapStopReason(nil) == .telemetry)
        precondition(slow.swapStopReason(532) == .swapGrowth)
        print("PASS distinct process exits, legacy exit and memory message classification")

        let tracked = WorkerBudget(slow: true, swapMiB: 500)
        let start = tracked.sample(page: 8, level: 2, footprint: 12*mib, swapMiB: 490)
        precondition(start.stop == nil)
        let peak = tracked.sample(level: 2, footprint: 105*mib, swapMiB: 521)
        precondition(peak.stop == nil && peak.reading.delta == Int64(93*mib))
        let interruption = tracked.sample(level: 2, footprint: 96*mib, swapMiB: 522)
        precondition(interruption.stop == .swapGrowth && interruption.reading.low == 490)
        precondition(interruption.reading.page == 8 && interruption.reading.peak == 105*mib)
        let reason = LibraryProblem.observed(.swapGrowth, interruption.reading).localizedDescription
        for part in ["内存保护已暂停识别", "[shuyu:swapGrowth]", "page=8","pid=", "physMiB=96",
                     "peakMiB=105", "trendMiB=84", "level=2", "swapMiB=522", "lowMiB=490"] {
            precondition(reason.contains(part), "missing \(part) in \(reason)")
        }
        precondition(reason.count < 500)
        precondition(tracked.sample(level: 2, footprint: 192*mib, swapMiB: 540).stop == .footprint)
        precondition(tracked.sample(level: 4, footprint: 192*mib, swapMiB: 540).stop == .critical)
        let trend = WorkerBudget(slow: false, swapMiB: nil)
        _ = trend.sample(page: 12, level: 1, footprint: 30*mib, swapMiB: nil)
        let growth = trend.sample(level: 1, footprint: 92*mib, swapMiB: nil).reading
        precondition(trend.batchLimit(footprint: growth.used, delta: growth.delta) == 0)
        let fresh = trend.sample(page: 13, level: 1, footprint: 72*mib, swapMiB: nil).reading
        precondition(fresh.delta == 0 && fresh.page == 13 && fresh.peak == 92*mib)
        precondition(trend.batchLimit(footprint: fresh.used, delta: fresh.delta) == 24)
        let lower = trend.sample(level: 1, footprint: 60*mib, swapMiB: nil).reading
        precondition(lower.delta == -Int64(12*mib))
        precondition(trend.batchLimit(footprint: lower.used, delta: lower.delta) == 24)
        print("PASS per-page growth, high-water mark, structured reason, safety precedence and projected retirement")
        for (bytes, count) in [(0, 0), (1, 24), (80*mib-1, 24), (80*mib, 12),
                               (110*mib-1, 12), (110*mib, 6), (140*mib-1, 6),
                               (140*mib, 0), (192*mib, 0)] as [(UInt64, Int)] {
            precondition(normal.batchLimit(footprint: bytes) == count)
            precondition(slow.batchLimit(footprint: bytes) == min(12, count))
        }
        print("PASS 24/12/6 pages then recycle at 140 MiB, slow never exceeds 12")

        for budget in [normal, slow] {
            precondition(!budget.canContinue(level: 1, footprint: 0))
            precondition(budget.canContinue(level: 1, footprint: 192*mib-1))
            precondition(!budget.canContinue(level: 1, footprint: 192*mib))
            precondition(!budget.canContinue(level: nil, footprint: 40*mib))
            precondition(!budget.canContinue(level: 4, footprint: 40*mib))
            precondition(!budget.canContinue(level: 8, footprint: 40*mib))
        }
        precondition(!normal.canContinue(level: 2, footprint: 40*mib))
        precondition(slow.canContinue(level: 2, footprint: 40*mib))
        precondition(slow.swapStable(420))
        precondition(slow.swapStable(451))
        precondition(!slow.swapStable(452))
        precondition(!slow.swapStable(nil))
        precondition(!WorkerBudget(slow: true, swapMiB: nil).swapStable(30))
        print("PASS missing readings, 192 MiB stop, critical pressure, new warning and swap rise")

        let rgba = 2048*2048*4
        for budget in [normal, slow] {
            precondition(budget.allowsRaster(footprint: 72*mib, bytes: rgba))
            precondition(!budget.allowsRaster(footprint: 120*mib, bytes: rgba))
            precondition(!budget.allowsRaster(footprint: 140*mib, bytes: 4096))
            precondition(!budget.allowsRaster(footprint: 0, bytes: rgba))
            precondition(!budget.allowsRaster(footprint: 72*mib, bytes: Int.max))
            precondition(!budget.allowsRaster(footprint: 72*mib, bytes: -1))
            precondition(budget.allowsRaster(footprint: 120*mib, bytes: rgba, vision: false))
        }
        precondition(normal.allowsRaster(footprint: 106*mib, bytes: rgba))
        precondition(!slow.allowsRaster(footprint: 106*mib, bytes: rgba))
        let resumed=WorkerBudget(slow:false,swapMiB:400,conservative:true,page:8)
        precondition(resumed.batchLimit(footprint:12*mib)==12)
        precondition(!resumed.allowsRaster(footprint:106*mib,bytes:rgba))
        let warning=resumed.sample(level:2,footprint:12*mib,swapMiB:400)
        precondition(warning.stop == .systemWarning && warning.reading.page==8)
        print("PASS budget for raster, working copy and Vision checked before rendering")

        var gate = PressureGate()
        precondition(gate.mode == .normal)
        sample(&gate, 0, 1, nil, .normal)
        stable(&gate, from: 1, swap: 500)
        sample(&gate, 17, 2, 500, .slow)
        sample(&gate, 18, 1, 500, .normal)
        stable(&gate, from: 19, swap: 500)
        print("PASS 15 continuous seconds of warning before slow mode, normal clears history")

        // A drop establishes a new minimum. A 1 MiB last step can cross the
        // cumulative limit even while swap remains below its initial reading.
        sample(&gate, 35, 2, 400, .slow)
        sample(&gate, 36, 2, 431, .slow)
        sample(&gate,37,2,432,.waiting)
        precondition(gate.reason == .swapGrowth && gate.triggeringLow==400 && gate.minimum==432)
        for second in 38...52 {sample(&gate,Double(second),2,432,second<52 ? .waiting:.slow)}
        precondition(gate.reason==nil && gate.triggeringLow==nil && gate.minimum==432)
        stable(&gate, from: 53, swap: 600)
        print("PASS 31 MiB above the minimum allowed, 32 MiB and larger reset immediately")

        var warming = PressureGate()
        for second in 0..<15 {
            sample(&warming, Double(second), 2, 100, .waiting)
        }
        stable(&warming, from: 15, swap: 132)
        print("PASS jump on the warm-up boundary requires a fresh stability interval")

        sample(&warming, 33, 2, 132, .slow)
        stable(&warming, from: 36.25, swap: 132)
        print("PASS a three-second sample gap is valid, a longer gap resets slow mode")

        for second in 52...70 {
            sample(&warming, Double(second), 2, nil, .waiting)
            precondition(warming.reason == .telemetry && warming.minimum==nil)
        }
        stable(&warming, from: 71, swap: 0)
        print("PASS missing swap data suspends work, zero MiB is a valid reading")

        for second in 87...105 {
            sample(&warming, Double(second), 4, 0, .waiting)
            precondition(warming.reason == .critical)
        }
        sample(&warming, 106, 4, nil, .waiting)
        stable(&warming, from: 107, swap: 0)
        sample(&warming, 123, 4, 0, .waiting)
        sample(&warming, 124, 1, nil, .normal)
        print("PASS critical pressure always waits and never counts towards stable warning time")

        var failed = PressureGate()
        stable(&failed, from: 0, swap: 300)
        failed.requireFreshWindow(now: 16)
        precondition(failed.mode == .waiting)
        for second in 16...60 { sample(&failed, Double(second), 2, 300, .waiting) }
        sample(&failed, 61, 2, 300, .slow)
        failed.requireFreshWindow(now: 62)
        for second in 62...104 { sample(&failed, Double(second), 2, 300, .waiting) }
        // Crossing the swap limit, critical pressure, failed monitoring and
        // a gap each require another full 45 seconds of uninterrupted readings.
        for second in 105...148 { sample(&failed, Double(second), 2, 332, .waiting) }
        sample(&failed, 149, 4, nil, .waiting)
        for second in 150...193 { sample(&failed, Double(second), 2, 332, .waiting) }
        sample(&failed, 194, 2, nil, .waiting)
        for second in 195...238 { sample(&failed, Double(second), 2, 332, .waiting) }
        for second in 242...286 { sample(&failed, Double(second), 2, 332, .waiting) }
        sample(&failed, 287, 2, 332, .slow)
        failed.requireFreshWindow(now: 288)
        sample(&failed, 288, 1, nil, .normal)
        stable(&failed, from: 289, swap: 500)
        print("PASS 45 fresh seconds after a real stop, restarts on instability, green clears hold")
    }
}
