import { assert, test } from 'orca/testing'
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
