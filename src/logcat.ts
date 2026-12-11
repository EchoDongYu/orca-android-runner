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

export class LogcatManager {
  private child: ChildProcess | null = null
  private sdk: ResolvedSdk | null = null
  private buffer: LogcatEntry[] = []
  private pendingBatch: LogcatEntry[] = []
  private nextId = 1
  private lastParsed: LogcatEntry | null = null
  private stdoutRemainder = ''
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private pidTimer: ReturnType<typeof setInterval> | null = null
  private paused = false
  private stopping = false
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

  constructor(
    onBatch: (payload: LogcatBatchPayload) => void,
    onStatus: (status: LogcatStatus) => void
  ) {
    this.onBatch = onBatch
    this.onStatus = onStatus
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

  isActive(): boolean {
    return this.child !== null
  }

  async start(sdk: ResolvedSdk, device: AndroidDevice | null, appId: string | null): Promise<LogcatStatus> {
    this.sdk = sdk
    const targetSerial = device?.online ? device.serial : null
    const targetName = device?.name ?? targetSerial

    if (!sdk.adbPath) {
      await this.stopProcessOnly()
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
      await this.stopProcessOnly()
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

    if (deviceChanged) {
      this.buffer = []
      this.pendingBatch = []
      this.lastParsed = null
      this.knownPidOrder = []
      this.pidProcessNames.clear()
    } else if (appChanged) {
      this.knownPidOrder = []
    }

    // If already streaming the same online device, just refresh appId & PIDs without restarting adb
    if (this.child && !deviceChanged) {
      this.status = {
        ...this.status,
        deviceName: targetName,
        appId,
        knownAppPids: [...this.knownPidOrder]
      }
      await this.refreshAppPids()
      this.emitStatus()
      return this.getStatus()
    }

    await this.stopProcessOnly()
    this.paused = false
    this.stopping = false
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

    await this.refreshAppPids()

    const child = spawn(sdk.adbPath, ['-s', targetSerial, 'logcat', '-v', 'threadtime', '-T', '250'], {
      detached: !isWindows,
      windowsHide: true
    })
    this.child = child

    this.updateStatus({
      state: 'streaming',
      error: null
    })

    child.stdout?.on('data', (chunk: Buffer) => {
      this.handleChunk(chunk.toString('utf8'))
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      const msg = chunk.toString('utf8').trim()
      if (msg && !this.stopping) {
        this.status = { ...this.status, error: msg }
      }
    })

    child.on('error', (err) => {
      if (this.child === child) this.child = null
      this.stopPidPolling()
      if (!this.stopping) {
        this.updateStatus({
          state: 'error',
          error: err.message
        })
      }
    })

    child.on('close', (code) => {
      if (this.child === child) this.child = null
      this.stopPidPolling()
      if (!this.stopping) {
        this.updateStatus({
          state: 'disconnected',
          error: code && code !== 0 ? `adb logcat exited (code ${code})` : 'Device disconnected'
        })
      }
    })

    this.startPidPolling()
    return this.getStatus()
  }

  async setTargetApp(appId: string | null): Promise<void> {
    if (this.status.appId !== appId) {
      this.status = { ...this.status, appId }
      this.knownPidOrder = []
    }
    await this.refreshAppPids()
    this.emitStatus()
  }

  async refreshAppPids(): Promise<void> {
    const adbPath = this.sdk?.adbPath
    const serial = this.status.deviceSerial
    const appId = this.status.appId
    if (!adbPath || !serial) {
      this.status = { ...this.status, appPids: [], knownAppPids: [...this.knownPidOrder] }
      return
    }

    // Fetch full PID -> process name map (supports both modern `ps -A -o PID,NAME` and legacy `ps`)
    let psRes = await execFileText(adbPath, ['-s', serial, 'shell', 'ps', '-A', '-o', 'PID,NAME'], {
      timeoutMs: 3000
    })
    let parsedMap = psRes.exitCode === 0 ? parsePsProcessMap(psRes.stdout) : new Map<number, string>()
    if (parsedMap.size === 0) {
      psRes = await execFileText(adbPath, ['-s', serial, 'shell', 'ps'], { timeoutMs: 3000 })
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
      const res = await execFileText(adbPath, ['-s', serial, 'shell', 'pidof', appId], { timeoutMs: 3000 })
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
  }

  setPaused(paused: boolean): LogcatStatus {
    this.paused = paused
    if (this.child) {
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
      await execFileText(this.sdk.adbPath, ['-s', this.status.deviceSerial, 'logcat', '-c'], {
        timeoutMs: 4000
      })
    }

    this.emitStatus()
    return this.getStatus()
  }

  async stop(): Promise<LogcatStatus> {
    await this.stopProcessOnly()
    this.updateStatus({ state: 'idle', error: null })
    return this.getStatus()
  }

  private async stopProcessOnly(): Promise<void> {
    this.stopping = true
    this.stopPidPolling()
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    this.pendingBatch = []
    if (this.child) {
      const proc = this.child
      this.child = null
      await killProcessTree(proc)
    }
  }

  private startPidPolling(): void {
    this.stopPidPolling()
    this.pidTimer = setInterval(() => {
      if (!this.child || this.paused) return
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
        this.onBatch({ entries, status: this.getStatus() })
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
