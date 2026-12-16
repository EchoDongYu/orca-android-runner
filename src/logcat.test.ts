import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { assert, test } from 'orca/testing'
import type { AndroidDevice, ResolvedSdk } from './android-sdk'
import {
  LogcatManager,
  sliceTailEntriesByByteBudget,
  splitEntriesByByteBudget
} from './logcat'
import {
  extractCrashBlocks,
  extractLatestCrashBlock,
  extractPackageName,
  parseLogcatLine,
  parsePsProcessMap,
  type LogcatEntry
} from './logcat-parser'

test('parses adb logcat -v threadtime lines and continuation stacktrace lines', () => {
  assert.equal(parseLogcatLine('--------- beginning of main', 1), null)
  assert.equal(parseLogcatLine('   ', 1), null)

  const info = parseLogcatLine('12-11 12:20:39.123  4210  4210 I MainActivity: App started cleanly', 1)
  assert.ok(info)
  assert.equal(info.timestamp, '12-11 12:20:39.123')
  assert.equal(info.pid, 4210)
  assert.equal(info.tid, 4210)
  assert.equal(info.level, 'I')
  assert.equal(info.tag, 'MainActivity')
  assert.equal(info.message, 'App started cleanly')
  assert.equal(info.isCrash, undefined)

  const crashHead = parseLogcatLine(
    '12-11 12:20:41.005  4210  4233 E AndroidRuntime: FATAL EXCEPTION: main',
    2,
    info
  )
  assert.ok(crashHead)
  assert.equal(crashHead.isCrash, true)

  const continuation = parseLogcatLine('\tat com.example.demo.MainActivity.onCreate(MainActivity.kt:42)', 3, crashHead)
  assert.ok(continuation)
  assert.equal(continuation.pid, 4210)
  assert.equal(continuation.tag, 'AndroidRuntime')
  assert.equal(continuation.isCrash, true)
})

test('extracts latest crash block scoped to the crashing PID', () => {
  const raw = [
    '12-11 12:20:39.100  4210  4210 D MainActivity: Clicked login',
    '12-11 12:20:40.001  4210  4210 E AndroidRuntime: FATAL EXCEPTION: main',
    '12-11 12:20:40.002  4210  4210 E AndroidRuntime: Process: com.example.demo, PID: 4210',
    '12-11 12:20:40.003  4210  4210 E AndroidRuntime: java.lang.IllegalStateException: Boom',
    '12-11 12:20:40.004  4210  4210 E AndroidRuntime: \tat com.example.demo.LoginVm.submit(LoginVm.kt:18)',
    '12-11 12:20:40.200  9999  9999 I ActivityManager: Process com.example.demo died'
  ]

  const entries: LogcatEntry[] = []
  let prev: LogcatEntry | null = null
  raw.forEach((line, idx) => {
    const parsed = parseLogcatLine(line, idx + 1, prev)
    if (parsed) {
      entries.push(parsed)
      prev = parsed
    }
  })

  const block = extractLatestCrashBlock(entries)
  assert.ok(block)
  assert.ok(block.includes('FATAL EXCEPTION: main'))
  assert.ok(block.includes('IllegalStateException: Boom'))
  assert.ok(block.includes('LoginVm.kt:18'))
  assert.equal(block.includes('ActivityManager'), false)

  // Verify multiple distinct crash blocks are indexed in order for Prev/Next navigation
  const multiRaw = [
    '12-11 12:20:40.001  4210  4210 E AndroidRuntime: FATAL EXCEPTION: main',
    '12-11 12:20:40.002  4210  4210 E AndroidRuntime: java.lang.NullPointerException: First',
    '12-11 12:21:00.001  5120  5120 E AndroidRuntime: FATAL EXCEPTION: worker',
    '12-11 12:21:00.002  5120  5120 E AndroidRuntime: java.lang.IllegalArgumentException: Second'
  ]
  const multiEntries: LogcatEntry[] = multiRaw
    .map((l, i) => parseLogcatLine(l, i + 1))
    .filter((e): e is LogcatEntry => e !== null)
  const blocks = extractCrashBlocks(multiEntries)
  assert.equal(blocks.length, 2)
  assert.ok(blocks[0].text.includes('First'))
  assert.ok(blocks[1].text.includes('Second'))

  // Regular caught error logs (even mentioning Exception) must NOT trigger Crash navigator
  const nonCrashRaw = [
    '12-11 14:07:05.961 10197 10197 E FirebaseMessaging: Topic sync failed: java.util.concurrent.ExecutionException: AUTHENTICATION_FAILED',
    '12-11 13:38:01.001  4210  4255 W System.err: java.net.SocketTimeoutException: failed to connect after 4000ms'
  ]
  const nonCrashEntries: LogcatEntry[] = nonCrashRaw
    .map((l, i) => parseLogcatLine(l, i + 1))
    .filter((e): e is LogcatEntry => e !== null)
  assert.equal(extractCrashBlocks(nonCrashEntries).length, 0)
})

test('parses ps process output and derives Android package names', () => {
  const modernPs = `
  PID NAME
    1 init
 4210 com.example.demo
 4288 com.example.demo:push
  812 surfaceflinger
`
  const map1 = parsePsProcessMap(modernPs)
  assert.equal(map1.get(4210), 'com.example.demo')
  assert.equal(map1.get(4288), 'com.example.demo:push')
  assert.equal(map1.get(812), 'surfaceflinger')

  assert.equal(extractPackageName('com.example.demo'), 'com.example.demo')
  assert.equal(extractPackageName('com.example.demo:push'), 'com.example.demo')
  assert.equal(extractPackageName('surfaceflinger'), '')

  const legacyPs = `
USER     PID   PPID  VSIZE  RSS     WCHAN    PC         NAME
u0_a123  5100  500   123456 78900 ffffffff 00000000 S com.example.legacy:remote
`
  const map2 = parsePsProcessMap(legacyPs)
  assert.equal(map2.get(5100), 'com.example.legacy:remote')
  assert.equal(extractPackageName(map2.get(5100)), 'com.example.legacy')
})

class FakeChildProcess extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  pid = 12345
  killed = false
  kill(): boolean {
    this.killed = true
    return true
  }
}

const FAKE_SDK: ResolvedSdk = {
  sdkDir: '/sdk',
  adbPath: '/sdk/platform-tools/adb',
  emulatorPath: null,
  androidCliPath: null,
  source: 'default'
}

function makeOnlineDevice(serial: string, name = serial): AndroidDevice {
  return {
    id: serial,
    serial,
    name,
    detail: 'Android 14 · API 34 · arm64-v8a',
    online: true,
    isEmulator: false,
    avdName: null,
    apiLevel: 34,
    abi: 'arm64-v8a'
  }
}

test('delayed close event from a superseded adb process does not disconnect the active stream', async () => {
  const spawned: Array<{ args: string[]; proc: FakeChildProcess }> = []
  let resolveKillA: (() => void) | null = null
  let blockNextKill = false

  const manager = new LogcatManager(
    () => {},
    () => {},
    {
      spawn: ((_cmd: string, args: readonly string[]) => {
        const proc = new FakeChildProcess()
        spawned.push({ args: [...args], proc })
        return proc as unknown as ChildProcess
      }) as typeof import('node:child_process').spawn,
      execFileText: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      killProcessTree: async () => {
        if (!blockNextKill) return
        blockNextKill = false
        await new Promise<void>((resolve) => {
          resolveKillA = resolve
        })
      }
    }
  )

  try {
    await manager.start(FAKE_SDK, makeOnlineDevice('DEV-A', 'Phone A'), 'com.example.demo')
    assert.equal(spawned.length, 1)
    assert.equal(manager.getStatus().state, 'streaming')
    const procA = spawned[0].proc

    // Start switching to DEV-B (pauses while killing procA) and fire a concurrent DEV-C switch
    blockNextKill = true
    const switchB = manager.start(FAKE_SDK, makeOnlineDevice('DEV-B', 'Phone B'), 'com.example.demo')
    const switchC = manager.start(FAKE_SDK, makeOnlineDevice('DEV-C', 'Phone C'), 'com.example.demo')

    // DEV-C completes immediately because activeProc was already cleared by switchB's stopProcessOnly
    await switchC
    assert.equal(manager.getStatus().state, 'streaming')
    assert.equal(manager.getStatus().deviceSerial, 'DEV-C')
    assert.equal(spawned.length, 2)

    // Now finish killing procA (unblocking stale switchB) and emit delayed 'close' from procA
    resolveKillA?.()
    await switchB
    procA.emit('close', 1)

    // Stale switchB must NOT spawn DEV-B, and procA's late 'close' must NOT clobber DEV-C!
    assert.equal(spawned.length, 2)
    assert.equal(manager.isActive(), true)
    assert.equal(manager.getStatus().state, 'streaming')
    assert.equal(manager.getStatus().deviceSerial, 'DEV-C')
    assert.equal(manager.getStatus().error, null)
  } finally {
    await manager.stop()
  }
})

test('retries without -T 250 when logcat exits immediately on unsupported ROMs and preserves real stderr', async () => {
  const spawned: Array<{ args: string[]; proc: FakeChildProcess }> = []

  const manager = new LogcatManager(
    () => {},
    () => {},
    {
      spawn: ((_cmd: string, args: readonly string[]) => {
        const proc = new FakeChildProcess()
        spawned.push({ args: [...args], proc })
        return proc as unknown as ChildProcess
      }) as typeof import('node:child_process').spawn,
      execFileText: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      killProcessTree: async () => {}
    }
  )

  try {
    await manager.start(FAKE_SDK, makeOnlineDevice('REAL-1', 'Xiaomi 14'), 'com.example.demo')
    assert.equal(spawned.length, 1)
    assert.deepEqual(spawned[0].args, ['-s', 'REAL-1', 'logcat', '-v', 'threadtime', '-T', '250'])

    // Simulate older/custom logcat rejecting `-T 250` immediately with no stdout
    spawned[0].proc.stderr.emit('data', Buffer.from('logcat: unrecognized option -- T\n'))
    spawned[0].proc.emit('close', 1)

    // Should automatically retry once without `-T 250`
    assert.equal(spawned.length, 2)
    assert.deepEqual(spawned[1].args, ['-s', 'REAL-1', 'logcat', '-v', 'threadtime'])
    assert.equal(manager.getStatus().state, 'streaming')

    // If the fallback stream later dies with a real adb error, preserve stderr instead of losing it
    spawned[1].proc.stderr.emit('data', Buffer.from("error: device 'REAL-1' not found\n"))
    spawned[1].proc.emit('close', 1)
    assert.equal(manager.getStatus().state, 'disconnected')
    assert.equal(manager.getStatus().error, "error: device 'REAL-1' not found")
  } finally {
    await manager.stop()
  }
})

test('splits large Logcat batches and snapshots under the IPC byte budget', () => {
  const entries: LogcatEntry[] = []
  for (let i = 1; i <= 50; i += 1) {
    entries.push({
      id: i,
      timestamp: '12-16 17:00:00.000',
      pid: 4210,
      tid: 4210,
      level: 'I',
      tag: 'HeavyTag',
      message: `line-${i}: ${'x'.repeat(1000)}`
    })
  }

  const chunks = splitEntriesByByteBudget(entries, 10_000)
  assert.ok(chunks.length > 5)
  assert.equal(
    chunks.reduce((sum, c) => sum + c.length, 0),
    entries.length
  )
  for (const chunk of chunks) {
    assert.ok(Buffer.byteLength(JSON.stringify(chunk), 'utf8') <= 10_000)
  }

  const tail = sliceTailEntriesByByteBudget(entries, 10_000)
  assert.ok(tail.length > 0 && tail.length < entries.length)
  assert.equal(tail[tail.length - 1].id, 50)
  assert.ok(Buffer.byteLength(JSON.stringify(tail), 'utf8') <= 10_000)
})
