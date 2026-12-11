import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const isWindows = process.platform === 'win32'
export const isMac = process.platform === 'darwin'

export interface PlatformHost {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  homeDir: string
  existsSync: (p: string) => boolean
  readdirSync: (p: string) => string[]
  isExecutableSync: (p: string) => boolean
  execSyncText: (file: string, args: string[]) => string | null
}

function defaultHost(): PlatformHost {
  return {
    platform: process.platform,
    env: process.env,
    homeDir: os.homedir(),
    existsSync: (p) => fs.existsSync(p),
    readdirSync: (p) => {
      try {
        return fs.readdirSync(p)
      } catch {
        return []
      }
    },
    isExecutableSync: (p) => {
      try {
        fs.accessSync(p, fs.constants.X_OK)
        return true
      } catch {
        return false
      }
    },
    execSyncText: (file, args) => {
      try {
        const out = execFileSync(file, args, {
          encoding: 'utf8',
          timeout: 3000,
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true
        })
        return out.trim() || null
      } catch {
        return null
      }
    }
  }
}

function mergeHost(overrides?: Partial<PlatformHost>): PlatformHost {
  const base = defaultHost()
  return overrides ? { ...base, ...overrides } : base
}

function joinFor(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === 'win32' ? path.win32.join(...parts) : path.posix.join(...parts)
}

export function exeName(base: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? `${base}.exe` : base
}

export function gradlewName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'gradlew.bat' : 'gradlew'
}

export function defaultSdkCandidates(overrides?: Partial<PlatformHost>): string[] {
  const host = mergeHost(overrides)
  const home = host.homeDir
  if (host.platform === 'win32') {
    const localAppData = host.env.LOCALAPPDATA || joinFor('win32', home, 'AppData', 'Local')
    return [
      joinFor('win32', localAppData, 'Android', 'Sdk'),
      'E:\\Android\\Sdk',
      'D:\\Android\\Sdk',
      'C:\\Android\\Sdk'
    ]
  }
  if (host.platform === 'darwin') {
    return [joinFor('darwin', home, 'Library', 'Android', 'sdk')]
  }
  return [joinFor('linux', home, 'Android', 'Sdk')]
}

export function findAndroidCli(overrides?: Partial<PlatformHost>): string | null {
  const host = mergeHost(overrides)
  const home = host.homeDir
  const candidates =
    host.platform === 'win32'
      ? [
          joinFor('win32', home, 'AppData', 'AndroidCLI', 'android.exe'),
          joinFor(
            'win32',
            host.env.LOCALAPPDATA || joinFor('win32', home, 'AppData', 'Local'),
            'AndroidCLI',
            'android.exe'
          )
        ]
      : [
          joinFor(host.platform, home, '.android', 'cli', 'android'),
          '/opt/homebrew/bin/android',
          '/usr/local/bin/android'
        ]

  for (const candidate of candidates) {
    if (host.existsSync(candidate)) return candidate
  }

  const pathEnv = host.env.PATH || ''
  const sep = host.platform === 'win32' ? ';' : ':'
  const bin = exeName('android', host.platform)
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue
    const full = joinFor(host.platform, dir, bin)
    if (host.existsSync(full)) return full
  }
  return null
}

export function findOrcaCli(overrides?: Partial<PlatformHost>): string {
  const host = mergeHost(overrides)
  const fromEnv = host.env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv && host.existsSync(fromEnv)) return fromEnv

  const home = host.homeDir
  const candidates =
    host.platform === 'win32'
      ? [
          joinFor(
            'win32',
            host.env.LOCALAPPDATA || joinFor('win32', home, 'AppData', 'Local'),
            'Programs',
            'orca',
            'resources',
            'bin',
            'orca.exe'
          )
        ]
      : [
          '/Applications/Orca.app/Contents/Resources/bin/orca',
          joinFor(host.platform, home, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'),
          '/opt/homebrew/bin/orca',
          '/usr/local/bin/orca'
        ]

  for (const c of candidates) {
    if (host.existsSync(c)) return c
  }

  const pathEnv = host.env.PATH || ''
  const sep = host.platform === 'win32' ? ';' : ':'
  const bin = exeName('orca', host.platform)
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue
    const full = joinFor(host.platform, dir, bin)
    if (host.existsSync(full)) return full
  }
  return 'orca'
}

function isValidJavaHome(dir: string | null | undefined, host: PlatformHost): dir is string {
  if (!dir || !dir.trim()) return false
  const javaBin = joinFor(host.platform, dir.trim(), 'bin', exeName('java', host.platform))
  return host.existsSync(javaBin)
}

function collectMacAndroidStudioJbrs(host: PlatformHost): string[] {
  const candidates: string[] = []
  const appRoots = ['/Applications', joinFor('darwin', host.homeDir, 'Applications')]

  for (const root of appRoots) {
    candidates.push(
      joinFor('darwin', root, 'Android Studio.app', 'Contents', 'jbr', 'Contents', 'Home'),
      joinFor('darwin', root, 'Android Studio.app', 'Contents', 'jre', 'Contents', 'Home')
    )
    // Also discover Preview / Canary / versioned Android Studio installs (e.g. from JetBrains Toolbox)
    for (const entry of host.readdirSync(root)) {
      if (/^Android Studio.*\.app$/i.test(entry) && entry !== 'Android Studio.app') {
        candidates.push(
          joinFor('darwin', root, entry, 'Contents', 'jbr', 'Contents', 'Home'),
          joinFor('darwin', root, entry, 'Contents', 'jre', 'Contents', 'Home')
        )
      }
    }
  }

  // JetBrains Toolbox direct install directory (fallback when no ~/Applications shim exists)
  const toolboxDir = joinFor(
    'darwin',
    host.homeDir,
    'Library',
    'Application Support',
    'JetBrains',
    'Toolbox',
    'apps',
    'AndroidStudio'
  )
  for (const channel of host.readdirSync(toolboxDir)) {
    const channelDir = joinFor('darwin', toolboxDir, channel)
    for (const build of host.readdirSync(channelDir).sort().reverse()) {
      const buildDir = joinFor('darwin', channelDir, build)
      for (const app of host.readdirSync(buildDir)) {
        if (/\.app$/i.test(app)) {
          candidates.push(joinFor('darwin', buildDir, app, 'Contents', 'jbr', 'Contents', 'Home'))
        }
      }
    }
  }

  return candidates
}

function collectMacSystemJvms(host: PlatformHost): string[] {
  const candidates: string[] = []
  const jvmRoots = [
    joinFor('darwin', host.homeDir, 'Library', 'Java', 'JavaVirtualMachines'),
    '/Library/Java/JavaVirtualMachines'
  ]
  for (const root of jvmRoots) {
    // Reverse-sort so newer JDKs (e.g. temurin-21 / zulu-17) are preferred over older ones
    const entries = [...host.readdirSync(root)].sort().reverse()
    for (const entry of entries) {
      candidates.push(joinFor('darwin', root, entry, 'Contents', 'Home'))
    }
  }
  candidates.push(
    '/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home',
    '/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
    '/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home',
    '/usr/local/opt/openjdk/libexec/openjdk.jdk/Contents/Home',
    '/usr/local/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home',
    '/usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home',
    joinFor('darwin', host.homeDir, '.sdkman', 'candidates', 'java', 'current')
  )
  return candidates
}

export interface ResolvedJava {
  javaHome: string | null
  source: 'setting' | 'env' | 'android-studio' | 'system' | 'none'
}

export function resolveJavaHome(
  settingJavaHome?: string,
  overrides?: Partial<PlatformHost>
): ResolvedJava {
  const host = mergeHost(overrides)

  if (settingJavaHome && isValidJavaHome(settingJavaHome, host)) {
    return { javaHome: settingJavaHome.trim(), source: 'setting' }
  }
  if (isValidJavaHome(host.env.JAVA_HOME, host)) {
    return { javaHome: host.env.JAVA_HOME!.trim(), source: 'env' }
  }

  if (host.platform === 'darwin') {
    for (const candidate of collectMacAndroidStudioJbrs(host)) {
      if (isValidJavaHome(candidate, host)) {
        return { javaHome: candidate, source: 'android-studio' }
      }
    }
    const viaHelper = host.execSyncText('/usr/libexec/java_home', [])
    if (isValidJavaHome(viaHelper, host)) {
      return { javaHome: viaHelper.trim(), source: 'system' }
    }
    for (const candidate of collectMacSystemJvms(host)) {
      if (isValidJavaHome(candidate, host)) {
        return { javaHome: candidate, source: 'system' }
      }
    }
    return { javaHome: null, source: 'none' }
  }

  if (host.platform === 'win32') {
    const localAppData = host.env.LOCALAPPDATA || joinFor('win32', host.homeDir, 'AppData', 'Local')
    const programFiles = host.env.ProgramFiles || 'C:\\Program Files'
    const winCandidates = [
      joinFor('win32', programFiles, 'Android', 'Android Studio', 'jbr'),
      joinFor('win32', programFiles, 'Android', 'Android Studio', 'jre'),
      joinFor('win32', localAppData, 'Programs', 'Android Studio', 'jbr'),
      'D:\\Android\\Android Studio\\jbr'
    ]
    for (const candidate of winCandidates) {
      if (isValidJavaHome(candidate, host)) {
        return { javaHome: candidate, source: 'android-studio' }
      }
    }
    return { javaHome: null, source: 'none' }
  }

  const linuxCandidates = [
    '/opt/android-studio/jbr',
    joinFor('linux', host.homeDir, 'android-studio', 'jbr'),
    joinFor('linux', host.homeDir, '.sdkman', 'candidates', 'java', 'current'),
    '/usr/lib/jvm/default-java'
  ]
  for (const candidate of linuxCandidates) {
    if (isValidJavaHome(candidate, host)) {
      return {
        javaHome: candidate,
        source: candidate.includes('android-studio') ? 'android-studio' : 'system'
      }
    }
  }
  return { javaHome: null, source: 'none' }
}

export function buildGradleEnv(
  sdkDir: string | null,
  javaHome: string | null,
  overrides?: Partial<PlatformHost>
): NodeJS.ProcessEnv {
  const host = mergeHost(overrides)
  const env: NodeJS.ProcessEnv = { ...host.env }
  const sep = host.platform === 'win32' ? ';' : ':'
  const pathKey =
    host.platform === 'win32'
      ? Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH'
      : 'PATH'

  const prepend: string[] = []
  const append: string[] = []

  if (javaHome) {
    env.JAVA_HOME = javaHome
    prepend.push(joinFor(host.platform, javaHome, 'bin'))
  }
  if (sdkDir) {
    env.ANDROID_HOME = sdkDir
    env.ANDROID_SDK_ROOT = sdkDir
    prepend.push(joinFor(host.platform, sdkDir, 'platform-tools'))
  }
  if (host.platform === 'darwin') {
    append.push('/opt/homebrew/bin', '/usr/local/bin')
  }

  const existing = (env[pathKey] || '').split(sep).filter(Boolean)
  const merged: string[] = []
  for (const entry of [...prepend, ...existing, ...append]) {
    if (!merged.includes(entry)) merged.push(entry)
  }
  env[pathKey] = merged.join(sep)
  return env
}

export function buildGradleSpawnSpec(
  projectDir: string,
  args: string[],
  overrides?: Partial<PlatformHost>
): { file: string; args: string[]; detached: boolean } {
  const host = mergeHost(overrides)
  const wrapper = joinFor(host.platform, projectDir, gradlewName(host.platform))
  if (host.platform === 'win32') {
    return {
      file: 'cmd.exe',
      args: ['/d', '/s', '/c', wrapper, ...args],
      detached: false
    }
  }
  // On macOS/Linux, fall back to `/bin/sh` if `gradlew` lost its executable bit (e.g. committed on Windows).
  if (host.isExecutableSync(wrapper)) {
    return { file: wrapper, args, detached: true }
  }
  return { file: '/bin/sh', args: [wrapper, ...args], detached: true }
}

export function execFileText(
  file: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: options.cwd,
        env: options.env ?? process.env,
        timeout: options.timeoutMs ?? 15000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as NodeJS.ErrnoException & { code?: number | string }).code === 'number'
            ? ((error as unknown as { code: number }).code ?? 1)
            : error
              ? 1
              : 0
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode: code
        })
      }
    )
  })
}

export function spawnGradle(
  projectDir: string,
  args: string[],
  env: NodeJS.ProcessEnv
): ChildProcess {
  const spec = buildGradleSpawnSpec(projectDir, args)
  return spawn(spec.file, spec.args, {
    cwd: projectDir,
    env,
    detached: spec.detached,
    windowsHide: true
  })
}

export function killProcessTree(child: ChildProcess | null): Promise<void> {
  if (!child || !child.pid) return Promise.resolve()
  const pid = child.pid
  if (isWindows) {
    return new Promise((resolve) => {
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve())
    })
  }
  const sendSignal = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig)
    } catch {
      try {
        child.kill(sig)
      } catch {
        // ignore
      }
    }
  }
  sendSignal('SIGTERM')
  return new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    child.once('exit', done)
    const timer = setTimeout(() => {
      sendSignal('SIGKILL')
      done()
    }, 2000)
  })
}
