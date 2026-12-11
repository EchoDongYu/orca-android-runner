export type LogcatLevel = 'V' | 'D' | 'I' | 'W' | 'E' | 'F' | 'S'

export interface LogcatEntry {
  id: number
  timestamp: string
  pid: number
  tid: number
  level: LogcatLevel
  tag: string
  message: string
  processName?: string
  packageName?: string
  isCrash?: boolean
}

export interface LogcatStatus {
  state: 'idle' | 'connecting' | 'streaming' | 'paused' | 'disconnected' | 'error'
  deviceSerial: string | null
  deviceName: string | null
  appId: string | null
  appPids: number[]
  knownAppPids: number[]
  error: string | null
  bufferedCount: number
}

export interface LogcatBatchPayload {
  entries: LogcatEntry[]
  status: LogcatStatus
}

const THREADTIME_RE =
  /^(\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3})\s+(\d+)\s+(\d+)\s+([VDIWEFS])\s+(.+?)\s*:\s?(.*)$/

const FATAL_CRASH_RE = /FATAL EXCEPTION:/

export function extractPackageName(processName: string | null | undefined): string {
  if (!processName) return ''
  const base = processName.trim().split(':')[0]
  return base.includes('.') ? base : ''
}

export function parsePsProcessMap(stdout: string): Map<number, string> {
  const map = new Map<number, string>()
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || /^PID\b|^USER\b/i.test(line)) continue
    const parts = line.split(/\s+/)
    if (parts.length === 2) {
      const pid = Number.parseInt(parts[0], 10)
      if (!Number.isNaN(pid) && pid > 0 && parts[1]) {
        map.set(pid, parts[1])
      }
    } else if (parts.length >= 9) {
      const pid = Number.parseInt(parts[1], 10)
      const name = parts[parts.length - 1]
      if (!Number.isNaN(pid) && pid > 0 && name) {
        map.set(pid, name)
      }
    }
  }
  return map
}

export function isCrashLine(level: LogcatLevel, tag: string, message: string): boolean {
  if (tag === 'AndroidRuntime' && (level === 'E' || level === 'F')) return true
  if (level === 'F') return true
  return level === 'E' && FATAL_CRASH_RE.test(message)
}

export function parseLogcatLine(
  rawLine: string,
  nextId: number,
  previous?: LogcatEntry | null
): LogcatEntry | null {
  const line = rawLine.replace(/\r$/, '')
  if (!line.trim()) return null
  if (line.startsWith('--------- ')) return null

  const match = THREADTIME_RE.exec(line)
  if (match) {
    const timestamp = match[1]
    const pid = Number.parseInt(match[2], 10)
    const tid = Number.parseInt(match[3], 10)
    const level = match[4] as LogcatLevel
    const tag = match[5].trim()
    const message = match[6]
    const crash = isCrashLine(level, tag, message)
    return {
      id: nextId,
      timestamp,
      pid: Number.isNaN(pid) ? 0 : pid,
      tid: Number.isNaN(tid) ? 0 : tid,
      level,
      tag,
      message,
      ...(crash ? { isCrash: true } : {})
    }
  }

  // Continuation line (e.g. unprefixed stacktrace line): inherit metadata from previous entry
  if (previous) {
    const crash = previous.isCrash || isCrashLine(previous.level, previous.tag, line)
    return {
      id: nextId,
      timestamp: previous.timestamp,
      pid: previous.pid,
      tid: previous.tid,
      level: previous.level,
      tag: previous.tag,
      message: line,
      ...(crash ? { isCrash: true } : {})
    }
  }

  return {
    id: nextId,
    timestamp: '',
    pid: 0,
    tid: 0,
    level: 'I',
    tag: 'logcat',
    message: line
  }
}

export interface CrashBlock {
  startId: number
  endId: number
  pid: number
  text: string
}

export function extractCrashBlocks(entries: readonly LogcatEntry[]): CrashBlock[] {
  const groups: Array<{ pid: number; lastIdx: number; items: LogcatEntry[] }> = []

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (!e.isCrash) continue

    const isNewHeader = FATAL_CRASH_RE.test(e.message)
    const lastGroup = groups[groups.length - 1]
    if (
      lastGroup &&
      !isNewHeader &&
      lastGroup.pid === e.pid &&
      i - lastGroup.lastIdx <= 3 &&
      lastGroup.items.length < 150
    ) {
      lastGroup.items.push(e)
      lastGroup.lastIdx = i
    } else {
      groups.push({ pid: e.pid, lastIdx: i, items: [e] })
    }
  }

  return groups.map((g) => ({
    startId: g.items[0].id,
    endId: g.items[g.items.length - 1].id,
    pid: g.pid,
    text: g.items
      .map((e) => `${e.timestamp ? `${e.timestamp} ` : ''}${e.level}/${e.tag}(${e.pid}): ${e.message}`)
      .join('\n')
  }))
}

export function extractLatestCrashBlock(entries: readonly LogcatEntry[]): string | null {
  const blocks = extractCrashBlocks(entries)
  return blocks.length > 0 ? blocks[blocks.length - 1].text : null
}
