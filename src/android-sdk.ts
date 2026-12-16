import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { defaultSdkCandidates, exeName, execFileText, findAndroidCli, findOrcaCli, isWindows, killProcessTree } from './platform'
import { readLocalPropertiesSdkDir, type AndroidVariant } from './android-project'

export interface ResolvedSdk {
  sdkDir: string | null
  adbPath: string | null
  emulatorPath: string | null
  androidCliPath: string | null
  source: 'setting' | 'local.properties' | 'env' | 'default' | 'none'
}

export interface AndroidDevice {
  /** Unique selector id: online device serial, or `avd:<avdName>` for offline AVDs */
  id: string
  serial: string | null
  name: string
  detail: string
  online: boolean
  isEmulator: boolean
  avdName: string | null
  apiLevel: number | null
  abi: string | null
}

export interface BuiltApkInfo {
  apkPath: string
  applicationId: string | null
}

function hasAdbIn(sdkDir: string): boolean {
  return fs.existsSync(path.join(sdkDir, 'platform-tools', exeName('adb')))
}

export function resolveSdk(projectDir: string | null, settingSdkPath?: string): ResolvedSdk {
  const androidCliPath = findAndroidCli()
  const candidates: Array<{ dir: string; source: ResolvedSdk['source'] }> = []

  if (settingSdkPath && settingSdkPath.trim()) {
    candidates.push({ dir: settingSdkPath.trim(), source: 'setting' })
  }
  if (projectDir) {
    const lp = readLocalPropertiesSdkDir(projectDir)
    if (lp) candidates.push({ dir: lp, source: 'local.properties' })
  }
  if (process.env.ANDROID_HOME) {
    candidates.push({ dir: process.env.ANDROID_HOME, source: 'env' })
  }
  if (process.env.ANDROID_SDK_ROOT) {
    candidates.push({ dir: process.env.ANDROID_SDK_ROOT, source: 'env' })
  }
  for (const d of defaultSdkCandidates()) {
    candidates.push({ dir: d, source: 'default' })
  }

  for (const c of candidates) {
    if (hasAdbIn(c.dir)) {
      const adbPath = path.join(c.dir, 'platform-tools', exeName('adb'))
      const emu = path.join(c.dir, 'emulator', exeName('emulator'))
      return {
        sdkDir: c.dir,
        adbPath,
        emulatorPath: fs.existsSync(emu) ? emu : null,
        androidCliPath,
        source: c.source
      }
    }
  }

  return {
    sdkDir: null,
    adbPath: null,
    emulatorPath: null,
    androidCliPath,
    source: 'none'
  }
}

export interface OnlineAdbDevicesResult {
  ok: boolean
  devices: AndroidDevice[]
  error?: string
}

export async function listOnlineAdbDevices(sdk: ResolvedSdk): Promise<OnlineAdbDevicesResult> {
  if (!sdk.adbPath) {
    return { ok: false, devices: [], error: 'ADB not found in Android SDK.' }
  }

  const { stdout, stderr, exitCode } = await execFileText(sdk.adbPath, ['devices', '-l'], { timeoutMs: 8000 })
  if (exitCode !== 0) {
    return {
      ok: false,
      devices: [],
      error: stderr.trim() || `adb devices exited with code ${exitCode}`
    }
  }

  const onlineRows: Array<{ serial: string; rawModel: string; isEmulator: boolean }> = []
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('*') || line.startsWith('List of devices')) continue
    const parts = line.split(/\s+/)
    if (parts.length < 2) continue
    const serial = parts[0]
    const state = parts[1]
    if (state !== 'device') continue

    const isEmulator = serial.startsWith('emulator-')
    const modelMatch = line.match(/model:([^\s]+)/)
    const rawModel = modelMatch ? modelMatch[1].replace(/_/g, ' ') : serial
    onlineRows.push({ serial, rawModel, isEmulator })
  }

  const adbPath = sdk.adbPath
  const devices = await Promise.all(
    onlineRows.map(async ({ serial, rawModel, isEmulator }): Promise<AndroidDevice> => {
      const [releaseRes, sdkRes, abiRes, avdRes] = await Promise.all([
        execFileText(adbPath, ['-s', serial, 'shell', 'getprop', 'ro.build.version.release'], { timeoutMs: 2500 }),
        execFileText(adbPath, ['-s', serial, 'shell', 'getprop', 'ro.build.version.sdk'], { timeoutMs: 2500 }),
        execFileText(adbPath, ['-s', serial, 'shell', 'getprop', 'ro.product.cpu.abi'], { timeoutMs: 2500 }),
        isEmulator
          ? execFileText(adbPath, ['-s', serial, 'emu', 'avd', 'name'], { timeoutMs: 2500 })
          : Promise.resolve({ stdout: '', stderr: '', exitCode: 1 })
      ])

      const androidVer = releaseRes.stdout.trim()
      const apiLevel = parseInt(sdkRes.stdout.trim(), 10)
      const abi = abiRes.stdout.trim() || null
      const avdName =
        isEmulator && avdRes.exitCode === 0
          ? avdRes.stdout
              .split(/\r?\n/)
              .map((s) => s.trim())
              .find((s) => s && s !== 'OK') ?? null
          : null

      const displayName = avdName ? `${avdName} (${serial})` : rawModel
      const detailParts: string[] = []
      if (androidVer) detailParts.push(`Android ${androidVer}`)
      if (!Number.isNaN(apiLevel)) detailParts.push(`API ${apiLevel}`)
      if (abi) detailParts.push(abi)

      return {
        id: serial,
        serial,
        name: displayName,
        detail: detailParts.join(' · ') || serial,
        online: true,
        isEmulator,
        avdName,
        apiLevel: Number.isNaN(apiLevel) ? null : apiLevel,
        abi
      }
    })
  )

  return { ok: true, devices }
}

export async function listAndroidDevices(
  sdk: ResolvedSdk,
  options: { includeOfflineAvds?: boolean } = {}
): Promise<AndroidDevice[]> {
  const onlineRes = await listOnlineAdbDevices(sdk)
  const devices: AndroidDevice[] = [...onlineRes.devices]
  const runningAvds = new Set<string>()
  for (const d of devices) {
    if (d.avdName) runningAvds.add(d.avdName)
  }

  if (options.includeOfflineAvds === false) {
    return devices
  }

  // List offline AVDs via `emulator -list-avds` or `android emulator list`
  let avdNames: string[] = []
  if (sdk.emulatorPath) {
    const { stdout, exitCode } = await execFileText(sdk.emulatorPath, ['-list-avds'], { timeoutMs: 6000 })
    if (exitCode === 0) {
      avdNames = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith('INFO') && !s.startsWith('WARNING'))
    }
  } else if (sdk.androidCliPath) {
    const { stdout, exitCode } = await execFileText(sdk.androidCliPath, ['emulator', 'list'], { timeoutMs: 6000 })
    if (exitCode === 0) {
      avdNames = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
    }
  }

  for (const avd of avdNames) {
    if (runningAvds.has(avd)) continue
    devices.push({
      id: `avd:${avd}`,
      serial: null,
      name: avd,
      detail: 'AVD (offline · auto-boot on Run)',
      online: false,
      isEmulator: true,
      avdName: avd,
      apiLevel: null,
      abi: null
    })
  }

  return devices
}

export async function attachOrcaEmulator(
  deviceTarget: string,
  workspacePath: string | null,
  onLog?: (line: string) => void
): Promise<{ ok: boolean; message: string; code?: string }> {
  const orcaCli = findOrcaCli()
  const worktreeSelector = workspacePath ? `path:${workspacePath}` : 'active'
  onLog?.(`[Emulator] Attaching "${deviceTarget}" to Orca Mobile Emulator (${worktreeSelector})...`)
  const res = await execFileText(
    orcaCli,
    ['emulator', 'attach', deviceTarget, '--worktree', worktreeSelector, '--focus', '--json'],
    { cwd: workspacePath ?? undefined, timeoutMs: 90_000 }
  )
  try {
    const parsed = JSON.parse(res.stdout.trim()) as {
      ok?: boolean
      error?: { code?: string; message?: string }
    }
    if (parsed.ok) {
      return { ok: true, message: `Attached ${deviceTarget} in Orca Mobile Emulator.` }
    }
    const errMsg = parsed.error?.message || parsed.error?.code || 'Failed to attach emulator.'
    return { ok: false, message: errMsg, code: parsed.error?.code }
  } catch {
    if (res.exitCode === 0) {
      return { ok: true, message: `Attached ${deviceTarget} in Orca Mobile Emulator.` }
    }
    return {
      ok: false,
      message: (res.stderr || res.stdout || `orca emulator attach exited with code ${res.exitCode}`).trim()
    }
  }
}

export async function bootAvdAndWait(
  sdk: ResolvedSdk,
  avdName: string,
  workspacePath: string | null,
  onLog: (line: string) => void,
  signal: AbortSignal,
  preferOrcaAttach = true
): Promise<AndroidDevice> {
  if (!sdk.adbPath) {
    throw new Error('ADB not found in resolved Android SDK.')
  }

  let bootedViaOrca = false
  if (preferOrcaAttach) {
    const attached = await attachOrcaEmulator(avdName, workspacePath, onLog)
    if (attached.ok) {
      bootedViaOrca = true
      onLog(`[AVD] Attached "${avdName}" via Orca Mobile Emulator.`)
    } else {
      onLog(`[AVD] Orca Mobile Emulator attach skipped (${attached.message}), falling back to SDK emulator...`)
    }
  }

  if (!bootedViaOrca) {
    if (!sdk.emulatorPath) {
      throw new Error('Android emulator executable not found in SDK.')
    }
    onLog(`[AVD] Starting emulator "${avdName}"...`)
    // Avoid `detached: true` on Windows because libuv maps it to CREATE_NEW_CONSOLE, which flashes a console window.
    const child = spawn(sdk.emulatorPath, ['-avd', avdName, '-no-snapshot-save'], {
      detached: !isWindows,
      stdio: 'ignore',
      windowsHide: true
    })
    child.unref()
  }

  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    if (signal.aborted) throw new Error('Cancelled while waiting for emulator to boot.')
    const list = await listAndroidDevices(sdk)
    const booted = list.find((d) => d.online && d.avdName === avdName)
    if (booted && booted.serial) {
      const prop = await execFileText(
        sdk.adbPath,
        ['-s', booted.serial, 'shell', 'getprop', 'sys.boot_completed'],
        { timeoutMs: 4000 }
      )
      if (prop.stdout.trim() === '1') {
        onLog(`[AVD] "${avdName}" booted as ${booted.serial} (${booted.detail}).`)
        return booted
      }
    }
    await new Promise((r) => setTimeout(r, 2000))
  }

  throw new Error(`Timed out waiting for AVD "${avdName}" to boot.`)
}

export interface LocateApkOptions {
  /** True when Gradle was invoked with `-Pandroid.injected.invoked.from.ide=true` (AGP writes to `build/intermediates/apk/`). */
  preferIdeIntermediate?: boolean
  /** Optional target device ABI (e.g. `arm64-v8a`) to match ABI-split outputs in `output-metadata.json`. */
  targetAbi?: string | null
}

function readApkFromDir(
  apkDir: string,
  targetAbi?: string | null
): (BuiltApkInfo & { mtimeMs: number }) | null {
  const metadataPath = path.join(apkDir, 'output-metadata.json')

  if (fs.existsSync(metadataPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as {
        applicationId?: string
        elements?: Array<{
          outputFile?: string
          filters?: Array<{ filterType?: string; value?: string }>
        }>
      }
      const elements = meta.elements ?? []
      let chosen = elements[0]
      if (elements.length > 1 && targetAbi) {
        chosen =
          elements.find((el) =>
            el.filters?.some((f) => f.filterType === 'ABI' && f.value === targetAbi)
          ) ??
          elements.find((el) => !el.filters || el.filters.length === 0) ??
          elements[0]
      }
      const outputFile = chosen?.outputFile
      if (outputFile) {
        const full = path.join(apkDir, outputFile)
        if (fs.existsSync(full)) {
          return {
            apkPath: full,
            applicationId: meta.applicationId ?? null,
            mtimeMs: fs.statSync(full).mtimeMs
          }
        }
      }
    } catch {
      // fall through to directory scan
    }
  }

  if (fs.existsSync(apkDir)) {
    const apks = fs
      .readdirSync(apkDir)
      .filter((f) => f.endsWith('.apk'))
      .map((f) => {
        const full = path.join(apkDir, f)
        return { full, mtimeMs: fs.statSync(full).mtimeMs }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    if (apks.length > 0) {
      return { apkPath: apks[0].full, applicationId: null, mtimeMs: apks[0].mtimeMs }
    }
  }

  return null
}

export function locateBuiltApk(
  projectDir: string,
  moduleDirName: string,
  variant: AndroidVariant,
  options: LocateApkOptions = {}
): BuiltApkInfo | null {
  const subdirParts = variant.apkSubdir.split('/')
  const intermediatesDir = path.join(projectDir, moduleDirName, 'build', 'intermediates', 'apk', ...subdirParts)
  const outputsDir = path.join(projectDir, moduleDirName, 'build', 'outputs', 'apk', ...subdirParts)

  // AGP 8+ writes IDE-injected builds (`-Pandroid.injected.invoked.from.ide=true`) to
  // `build/intermediates/apk/<variant>` instead of `build/outputs/apk/<variant>`.
  const orderedDirs = options.preferIdeIntermediate
    ? [intermediatesDir, outputsDir]
    : [outputsDir, intermediatesDir]

  const candidates = orderedDirs
    .map((dir, idx) => {
      const hit = readApkFromDir(dir, options.targetAbi)
      return hit ? { ...hit, priority: idx } : null
    })
    .filter((x): x is BuiltApkInfo & { mtimeMs: number; priority: number } => x !== null)

  if (candidates.length === 0) return null

  // Pick the most recently built APK (breaking ties by preferred directory order)
  candidates.sort((a, b) => {
    if (Math.abs(b.mtimeMs - a.mtimeMs) > 500) return b.mtimeMs - a.mtimeMs
    return a.priority - b.priority
  })

  return {
    apkPath: candidates[0].apkPath,
    applicationId: candidates[0].applicationId
  }
}

function runProcessWithLogs(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  onLog: (line: string) => void,
  signal: AbortSignal,
  registerChild?: (child: ChildProcess | null) => void
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, detached: !isWindows, windowsHide: true })
    registerChild?.(child)

    const onAbort = () => {
      void killProcessTree(child)
    }
    signal.addEventListener('abort', onAbort, { once: true })

    const emitLines = (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split(/\r?\n/)) {
        if (line.trim()) onLog(line)
      }
    }
    child.stdout?.on('data', emitLines)
    child.stderr?.on('data', emitLines)

    child.on('error', (err) => {
      signal.removeEventListener('abort', onAbort)
      registerChild?.(null)
      reject(err)
    })
    child.on('close', (code) => {
      signal.removeEventListener('abort', onAbort)
      registerChild?.(null)
      resolve(code ?? 1)
    })
  })
}

export async function installApk(
  sdk: ResolvedSdk,
  serial: string,
  apkPath: string,
  preferDeltaInstall: boolean,
  onLog: (line: string) => void,
  signal: AbortSignal,
  registerChild?: (child: ChildProcess | null) => void
): Promise<'delta' | 'adb'> {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (sdk.sdkDir) {
    env.ANDROID_HOME = sdk.sdkDir
    env.ANDROID_SDK_ROOT = sdk.sdkDir
  }

  if (preferDeltaInstall && sdk.androidCliPath) {
    onLog(`[Install] Delta installing via Android CLI -> ${serial}`)
    try {
      const cliArgs = [
        ...(sdk.sdkDir ? ['--sdk', sdk.sdkDir] : []),
        'install',
        '--use-delta-install',
        '--device',
        serial,
        apkPath
      ]
      const code = await runProcessWithLogs(
        sdk.androidCliPath,
        cliArgs,
        env,
        onLog,
        signal,
        registerChild
      )
      if (signal.aborted) throw new Error('Install cancelled.')
      if (code === 0) return 'delta'
      onLog(`[Install] Delta install exited (${code}), falling back to adb install -r -t...`)
    } catch (err) {
      if (signal.aborted) throw err
      onLog(`[Install] Delta install failed (${err instanceof Error ? err.message : String(err)}), falling back to adb...`)
    }
  }

  if (!sdk.adbPath) {
    throw new Error('ADB not found; cannot install APK.')
  }
  onLog(`[Install] Installing via adb -s ${serial} install -r -t`)
  const code = await runProcessWithLogs(
    sdk.adbPath,
    ['-s', serial, 'install', '-r', '-t', apkPath],
    env,
    onLog,
    signal,
    registerChild
  )
  if (signal.aborted) throw new Error('Install cancelled.')
  if (code !== 0) {
    throw new Error(`adb install failed with exit code ${code}`)
  }
  return 'adb'
}

export async function launchApp(
  sdk: ResolvedSdk,
  serial: string,
  appId: string,
  launcherActivity: string | null,
  onLog: (line: string) => void
): Promise<void> {
  if (!sdk.adbPath) throw new Error('ADB not found; cannot launch app.')
  if (!appId) throw new Error('Could not determine applicationId to launch.')

  await execFileText(sdk.adbPath, ['-s', serial, 'shell', 'am', 'force-stop', appId], { timeoutMs: 5000 })

  if (launcherActivity) {
    const component = `${appId}/${launcherActivity}`
    onLog(`[Launch] am start -n ${component}`)
    const res = await execFileText(
      sdk.adbPath,
      [
        '-s',
        serial,
        'shell',
        'am',
        'start',
        '-n',
        component,
        '-a',
        'android.intent.action.MAIN',
        '-c',
        'android.intent.category.LAUNCHER'
      ],
      { timeoutMs: 8000 }
    )
    if (res.exitCode === 0 && !/Error type|Exception/i.test(res.stdout + res.stderr)) {
      if (res.stdout.trim()) onLog(res.stdout.trim())
      return
    }
    onLog(`[Launch] am start failed, falling back to monkey launcher...`)
  }

  onLog(`[Launch] monkey -p ${appId} -c android.intent.category.LAUNCHER 1`)
  const monkey = await execFileText(
    sdk.adbPath,
    ['-s', serial, 'shell', 'monkey', '-p', appId, '-c', 'android.intent.category.LAUNCHER', '1'],
    { timeoutMs: 8000 }
  )
  if (monkey.exitCode !== 0) {
    throw new Error(`Failed to launch ${appId}: ${monkey.stderr || monkey.stdout}`)
  }
}

export async function stopApp(sdk: ResolvedSdk, serial: string, appId: string): Promise<void> {
  if (!sdk.adbPath || !appId) return
  await execFileText(sdk.adbPath, ['-s', serial, 'shell', 'am', 'force-stop', appId], { timeoutMs: 5000 })
}

export function launchDeviceMirror(sdk: ResolvedSdk, serial: string): boolean {
  if (!sdk.androidCliPath) return false
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (sdk.sdkDir) {
    env.ANDROID_HOME = sdk.sdkDir
    env.ANDROID_SDK_ROOT = sdk.sdkDir
  }
  const args = sdk.sdkDir
    ? ['--sdk', sdk.sdkDir, 'device', 'hub', '--device', serial]
    : ['device', 'hub', '--device', serial]
  const child = spawn(sdk.androidCliPath, args, {
    env,
    detached: !isWindows,
    stdio: 'ignore',
    windowsHide: true
  })
  child.unref()
  return true
}
