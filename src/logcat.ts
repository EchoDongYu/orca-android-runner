import { spawn, type ChildProcess } from 'node:child_process'
import type { AndroidDevice, ResolvedSdk } from './android-sdk'
import {
  extractLatestCrashBlock,
  extractPackageName,
  isCrashLine,
  parseLogcatLine,
  parsePsProcessMap,
  type LogcatBatchPayload,
  type LogcatEntry,
  type LogcatLevel,
  type LogcatStatus
} from './logcat-parser'
import { execFileText, isWindows, killProcessTree } from './platform'

export { extractLatestCrashBlock, isCrashLine, parseLogcatLine }
export type { LogcatBatchPayload, LogcatEntry, LogcatLevel, LogcatStatus }

const MAX_BUFFER_ENTRIES = 3000
const MAX_KNOWN_PIDS = 12
const FLUSH_INTERVAL_MS = 150
const PID_POLL_INTERVAL_MS = 2000
const TAIL_FALLBACK_WINDOW_MS = 3000
export const MAX_BATCH_BYTES = 128 * 1024
export const MAX_SNAPSHOT_BYTES = 200 * 1024
const MAX_SINGLE_MESSAGE_CHARS = 32_768

export interface LogcatManagerDeps {
  spawn: typeof spawn
  execFileText: typeof execFileText
  killProcessTree: typeof killProcessTree
  now: () => number
}

interface ActiveLogcatProcess {
  child: ChildProcess
  runId: number
  serial: string
  stopped: boolean
  lastStderr: string
  receivedStdout: boolean
  startedAt: number
  usedTailFlag: boolean
}

function estimateEntryBytes(entry: LogcatEntry): number {
  return Buffer.byteLength(JSON.stringify(entry), 'utf8') + 2
}

/**
 * Split a batch of Logcat entries into chunks whose serialized JSON stays under `maxBytes`
 * so `orca.panels.post('logcat.batch', ...)` never gets dropped for exceeding host IPC limits.
 */
export function splitEntriesByByteBudget(
  entries: readonly LogcatEntry[],
  maxBytes: number = MAX_BATCH_BYTES
): LogcatEntry[][] {
  if (entries.length === 0) return []
  const chunks: LogcatEntry[][] = []
  let current: LogcatEntry[] = []
  let currentBytes = 64

  for (const entry of entries) {
    const entryBytes = estimateEntryBytes(entry)
    if (current.length > 0 && currentBytes + entryBytes > maxBytes) {
      chunks.push(current)
      current = []
      currentBytes = 64
    }
    current.push(entry)
    currentBytes += entryBytes
  }
  if (current.length > 0) {
    chunks.push(current)
  }
  return chunks
}

/**
 * Return the most recent tail of `entries` whose serialized JSON fits within `maxBytes`.
 */
export function sliceTailEntriesByByteBudget(
  entries: readonly LogcatEntry[],
  maxBytes: number = MAX_SNAPSHOT_BYTES
): LogcatEntry[] {
  if (entries.length === 0) return []
  const selected: LogcatEntry[] = []
  let totalBytes = 64

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]
    const entryBytes = estimateEntryBytes(entry)
    if (selected.length > 0 && totalBytes + entryBytes > maxBytes) {
      break
    }
    selected.push(entry)
    totalBytes += entryBytes
  }
  selected.reverse()
  return selected
}

export class LogcatManager {
  private activeProc: ActiveLogcatProcess | null = null
  private runId = 0
  private sdk: ResolvedSdk | null = null
  private buffer: LogcatEntry[] = []
  private pendingBatch: LogcatEntry[] = []
  private nextId = 1
  private lastParsed: LogcatEntry | null = null
  private stdoutRemainder = ''
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private pidTimer: ReturnType<typeof setInterval> | null = null
  private activePidRefreshes = 0
  private paused = false
  private knownPidOrder: number[] = []
  private pidProcessNames = new Map<number, string>()

  private status: LogcatStatus = {
    state: 'idle',
    deviceSerial: null,
    deviceName: null,
    appId: null,
    appPids: [],
    knownAppPids: [],
    error: null,
    bufferedCount: 0
  }

  private onBatch: (payload: LogcatBatchPayload) => void
  private onStatus: (status: LogcatStatus) => void
  private deps: LogcatManagerDeps

  constructor(
    onBatch: (payload: LogcatBatchPayload) => void,
    onStatus: (status: LogcatStatus) => void,
    deps?: Partial<LogcatManagerDeps>
  ) {
    this.onBatch = onBatch
    this.onStatus = onStatus
    this.deps = {
      spawn: deps?.spawn ?? spawn,
      execFileText: deps?.execFileText ?? execFileText,
      killProcessTree: deps?.killProcessTree ?? killProcessTree,
      now: deps?.now ?? (() => Date.now())
    }
  }

  getStatus(): LogcatStatus {
    return {
      ...this.status,
      appPids: [...this.status.appPids],
      knownAppPids: [...this.status.knownAppPids],
      bufferedCount: this.buffer.length
    }
  }

  getEntries(): LogcatEntry[] {
    return [...this.buffer]
  }

  getRecentEntries(maxBytes: number = MAX_SNAPSHOT_BYTES): LogcatEntry[] {
    return sliceTailEntriesByByteBudget(this.buffer, maxBytes)
  }

  isActive(): boolean {
    return this.activeProc !== null && !this.activeProc.stopped
  }

  async start(sdk: ResolvedSdk, device: AndroidDevice | null, appId: string | null): Promise<LogcatStatus> {
    this.sdk = sdk
    const targetSerial = device?.online ? device.serial : null
    const targetName = device?.name ?? targetSerial

    if (!sdk.adbPath) {
      const myRunId = ++this.runId
      await this.stopProcessOnly()
      if (myRunId !== this.runId) return this.getStatus()
      this.updateStatus({
        state: 'error',
        deviceSerial: null,
        deviceName: null,
        appId,
        appPids: [],
        knownAppPids: [],
        error: 'ADB not found in Android SDK.'
      })
      return this.getStatus()
    }

    if (!targetSerial) {
      const myRunId = ++this.runId
      await this.stopProcessOnly()
      if (myRunId !== this.runId) return this.getStatus()
      this.updateStatus({
        state: 'disconnected',
        deviceSerial: null,
        deviceName: targetName,
        appId,
        appPids: [],
        knownAppPids: [],
        error: 'No online Android device selected. Connect a device or boot an AVD.'
      })
      return this.getStatus()
    }

    const deviceChanged = this.status.deviceSerial !== targetSerial
    const appChanged = this.status.appId !== appId

    // If already streaming the same online device, just refresh appId & PIDs without restarting adb
    if (this.activeProc && !this.activeProc.stopped && !deviceChanged) {
      if (appChanged) {
        this.knownPidOrder = []
      }
      this.status = {
        ...this.status,
        deviceName: targetName,
        appId,
        knownAppPids: [...this.knownPidOrder]
      }
      this.emitStatus()
      void this.refreshAppPids(this.activeProc.runId)
      return this.getStatus()
    }

    const myRunId = ++this.runId
    await this.stopProcessOnly()
    if (myRunId !== this.runId) {
      return this.getStatus()
    }

    if (deviceChanged) {
      this.buffer = []
      this.pendingBatch = []
      this.lastParsed = null
      this.knownPidOrder = []
      this.pidProcessNames.clear()
    } else if (appChanged) {
      this.knownPidOrder = []
    }

    this.paused = false
    this.stdoutRemainder = ''

    this.updateStatus({
      state: 'connecting',
      deviceSerial: targetSerial,
      deviceName: targetName,
      appId,
      appPids: [],
      knownAppPids: [...this.knownPidOrder],
      error: null
    })

    this.spawnLogcatProcess(sdk.adbPath, targetSerial, myRunId, true)
    this.startPidPolling()
    void this.refreshAppPids(myRunId)

    return this.getStatus()
  }

  private spawnLogcatProcess(
    adbPath: string,
    targetSerial: string,
    myRunId: number,
    useTailFlag: boolean
  ): void {
    if (myRunId !== this.runId) return

    const args = useTailFlag
      ? ['-s', targetSerial, 'logcat', '-v', 'threadtime', '-T', '250']
      : ['-s', targetSerial, 'logcat', '-v', 'threadtime']

    const child = this.deps.spawn(adbPath, args, {
      detached: !isWindows,
      windowsHide: true
    })

    const handle: ActiveLogcatProcess = {
      child,
      runId: myRunId,
      serial: targetSerial,
      stopped: false,
      lastStderr: '',
      receivedStdout: false,
      startedAt: this.deps.now(),
      usedTailFlag: useTailFlag
    }
    this.activeProc = handle

    this.updateStatus({
      state: this.paused ? 'paused' : 'streaming',
      error: null
    })

    child.stdout?.on('data', (chunk: Buffer) => {
      if (handle.stopped || this.activeProc !== handle || handle.runId !== this.runId) return
      handle.receivedStdout = true
      this.handleChunk(chunk.toString('utf8'))
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (handle.stopped || this.activeProc !== handle || handle.runId !== this.runId) return
      const msg = chunk
        .toString('utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .join(' ')
      if (msg) {
        handle.lastStderr = msg.length > 240 ? `${msg.slice(0, 240)}...` : msg
      }
    })

    child.on('error', (err) => {
      if (handle.stopped || this.activeProc !== handle || handle.runId !== this.runId) return
      this.activeProc = null
      this.stopPidPolling()
      this.updateStatus({
        state: 'error',
        error: err.message
      })
    })

    child.on('close', (code) => {
      if (handle.stopped || this.activeProc !== handle || handle.runId !== this.runId) return
      this.activeProc = null

      const elapsed = this.deps.now() - handle.startedAt
      const isDeviceUnavailableError = /not found|offline|unauthorized|no devices/i.test(handle.lastStderr)
      if (
        handle.usedTailFlag &&
        !handle.receivedStdout &&
        !isDeviceUnavailableError &&
        code !== 0 &&
        elapsed < TAIL_FALLBACK_WINDOW_MS &&
        this.sdk?.adbPath
      ) {
        // Some older or vendor-customized Android ROMs reject `logcat -T <count>`; retry once without `-T`.
        this.stdoutRemainder = ''
        this.spawnLogcatProcess(this.sdk.adbPath, handle.serial, myRunId, false)
        return
      }

      this.stopPidPolling()
      const detail = handle.lastStderr
        ? handle.lastStderr
        : code && code !== 0
          ? `adb logcat exited (code ${code})`
          : 'Device disconnected'
      this.updateStatus({
        state: 'disconnected',
        error: detail
      })
    })
  }

  async setTargetApp(appId: string | null): Promise<void> {
    if (this.status.appId !== appId) {
      this.status = { ...this.status, appId }
      this.knownPidOrder = []
    }
    await this.refreshAppPids(this.runId)
    this.emitStatus()
  }

  async refreshAppPids(expectedRunId?: number): Promise<void> {
    const runIdAtStart = expectedRunId ?? this.runId
    const adbPath = this.sdk?.adbPath
    const serial = this.status.deviceSerial
    const appId = this.status.appId
    if (!adbPath || !serial) {
      if (runIdAtStart === this.runId) {
        this.status = { ...this.status, appPids: [], knownAppPids: [...this.knownPidOrder] }
      }
      return
    }

    if (this.activePidRefreshes > 0 && expectedRunId === undefined) {
      return
    }

    this.activePidRefreshes += 1
    try {
      // Fetch full PID -> process name map (supports both modern `ps -A -o PID,NAME` and legacy `ps`)
      let psRes = await this.deps.execFileText(adbPath, ['-s', serial, 'shell', 'ps', '-A', '-o', 'PID,NAME'], {
        timeoutMs: 3000
      })
      if (runIdAtStart !== this.runId || this.status.deviceSerial !== serial) return

      let parsedMap = psRes.exitCode === 0 ? parsePsProcessMap(psRes.stdout) : new Map<number, string>()
      if (parsedMap.size === 0) {
        psRes = await this.deps.execFileText(adbPath, ['-s', serial, 'shell', 'ps'], { timeoutMs: 3000 })
        if (runIdAtStart !== this.runId || this.status.deviceSerial !== serial) return
        parsedMap = psRes.exitCode === 0 ? parsePsProcessMap(psRes.stdout) : new Map<number, string>()
      }
      for (const [pid, name] of parsedMap) {
        this.pidProcessNames.set(pid, name)
      }

      if (!appId) {
        this.status = { ...this.status, appPids: [], knownAppPids: [...this.knownPidOrder] }
        return
      }

      const pidSet = new Set<number>()
      for (const [pid, name] of parsedMap) {
        if (name === appId || name.startsWith(`${appId}:`)) {
          pidSet.add(pid)
        }
      }

      // Fallback to `pidof` if `ps` did not return any matching PIDs
      if (pidSet.size === 0) {
        const res = await this.deps.execFileText(adbPath, ['-s', serial, 'shell', 'pidof', appId], { timeoutMs: 3000 })
        if (runIdAtStart !== this.runId || this.status.deviceSerial !== serial) return
        if (res.exitCode === 0) {
          for (const tok of res.stdout.trim().split(/\s+/)) {
            const n = Number.parseInt(tok, 10)
            if (!Number.isNaN(n) && n > 0) {
              pidSet.add(n)
              if (!this.pidProcessNames.has(n)) {
                this.pidProcessNames.set(n, appId)
              }
            }
          }
        }
      }

      if (runIdAtStart !== this.runId || this.status.deviceSerial !== serial || this.status.appId !== appId) {
        return
      }

      const pids = Array.from(pidSet).sort((a, b) => a - b)

      let changed =
        pids.length !== this.status.appPids.length ||
        pids.some((p, idx) => this.status.appPids[idx] !== p)

      for (const p of pids) {
        if (!this.knownPidOrder.includes(p)) {
          this.knownPidOrder.push(p)
          if (this.knownPidOrder.length > MAX_KNOWN_PIDS) {
            this.knownPidOrder = this.knownPidOrder.slice(this.knownPidOrder.length - MAX_KNOWN_PIDS)
          }
          changed = true
        }
      }

      // Backfill process/package metadata onto any buffered entries whose PID is now known
      for (const entry of this.buffer) {
        if (!entry.processName && entry.pid > 0) {
          const proc = this.pidProcessNames.get(entry.pid)
          if (proc) {
            entry.processName = proc
            const pkg = extractPackageName(proc)
            if (pkg) entry.packageName = pkg
          }
        }
      }

      this.status = {
        ...this.status,
        appPids: pids,
        knownAppPids: [...this.knownPidOrder]
      }
      if (changed) {
        this.emitStatus()
      }
    } finally {
      this.activePidRefreshes = Math.max(0, this.activePidRefreshes - 1)
    }
  }

  setPaused(paused: boolean): LogcatStatus {
    this.paused = paused
    if (this.activeProc && !this.activeProc.stopped) {
      this.updateStatus({ state: paused ? 'paused' : 'streaming' })
    }
    return this.getStatus()
  }

  async clear(clearDeviceBuffer = false): Promise<LogcatStatus> {
    this.buffer = []
    this.pendingBatch = []
    this.lastParsed = null
    // Keep only currently live PIDs after clear
    this.knownPidOrder = [...this.status.appPids]
    this.status = {
      ...this.status,
      knownAppPids: [...this.knownPidOrder],
      bufferedCount: 0
    }

    if (clearDeviceBuffer && this.sdk?.adbPath && this.status.deviceSerial) {
      await this.deps.execFileText(this.sdk.adbPath, ['-s', this.status.deviceSerial, 'logcat', '-c'], {
        timeoutMs: 4000
      })
    }

    this.emitStatus()
    return this.getStatus()
  }

  async stop(): Promise<LogcatStatus> {
    this.runId += 1
    await this.stopProcessOnly()
    this.updateStatus({ state: 'idle', error: null })
    return this.getStatus()
  }

  private async stopProcessOnly(): Promise<void> {
    this.stopPidPolling()
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    this.pendingBatch = []
    if (this.activeProc) {
      const proc = this.activeProc
      proc.stopped = true
      this.activeProc = null
      await this.deps.killProcessTree(proc.child)
    }
  }

  private startPidPolling(): void {
    this.stopPidPolling()
    this.pidTimer = setInterval(() => {
      if (!this.activeProc || this.activeProc.stopped || this.paused) return
      void this.refreshAppPids()
    }, PID_POLL_INTERVAL_MS)
  }

  private stopPidPolling(): void {
    if (this.pidTimer) {
      clearInterval(this.pidTimer)
      this.pidTimer = null
    }
  }

  private handleChunk(text: string): void {
    if (this.paused) return
    const combined = this.stdoutRemainder + text
    const lines = combined.split('\n')
    this.stdoutRemainder = lines.pop() ?? ''

    for (const raw of lines) {
      const entry = parseLogcatLine(raw, this.nextId, this.lastParsed)
      if (!entry) continue
      if (entry.message.length > MAX_SINGLE_MESSAGE_CHARS) {
        entry.message = `${entry.message.slice(0, MAX_SINGLE_MESSAGE_CHARS)}… [truncated]`
      }
      if (entry.pid > 0) {
        const proc =
          this.pidProcessNames.get(entry.pid) ??
          (this.status.appId && this.knownPidOrder.includes(entry.pid) ? this.status.appId : undefined)
        if (proc) {
          entry.processName = proc
          const pkg = extractPackageName(proc)
          if (pkg) entry.packageName = pkg
        }
      }
      this.nextId += 1
      this.lastParsed = entry
      this.buffer.push(entry)
      if (this.buffer.length > MAX_BUFFER_ENTRIES) {
        this.buffer.splice(0, this.buffer.length - MAX_BUFFER_ENTRIES)
      }
      this.pendingBatch.push(entry)
    }

    if (this.pendingBatch.length > 0 && !this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null
        if (this.pendingBatch.length === 0) return
        const entries = this.pendingBatch
        this.pendingBatch = []
        const status = this.getStatus()
        for (const chunk of splitEntriesByByteBudget(entries, MAX_BATCH_BYTES)) {
          this.onBatch({ entries: chunk, status })
        }
      }, FLUSH_INTERVAL_MS)
    }
  }

  private updateStatus(patch: Partial<LogcatStatus>): void {
    this.status = {
      ...this.status,
      ...patch,
      bufferedCount: this.buffer.length
    }
    this.emitStatus()
  }

  private emitStatus(): void {
    this.onStatus(this.getStatus())
  }
}
