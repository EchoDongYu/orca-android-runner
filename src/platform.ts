import { execFile, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const isWindows = process.platform === 'win32'
export const isMac = process.platform === 'darwin'

export function exeName(base: string): string {
  return isWindows ? `${base}.exe` : base
}

export function gradlewName(): string {
  return isWindows ? 'gradlew.bat' : 'gradlew'
}

export function defaultSdkCandidates(): string[] {
  const home = os.homedir()
  if (isWindows) {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    return [
      path.join(localAppData, 'Android', 'Sdk'),
      'E:\\Android\\Sdk',
      'D:\\Android\\Sdk',
      'C:\\Android\\Sdk'
    ]
  }
  if (isMac) {
    return [path.join(home, 'Library', 'Android', 'sdk')]
  }
  return [path.join(home, 'Android', 'Sdk')]
}

export function findAndroidCli(): string | null {
  const home = os.homedir()
  const candidates = isWindows
    ? [
        path.join(home, 'AppData', 'AndroidCLI', 'android.exe'),
        path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'AndroidCLI', 'android.exe')
      ]
    : [
        path.join(home, '.android', 'cli', 'android'),
        '/usr/local/bin/android',
        '/opt/homebrew/bin/android'
      ]

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }

  const pathEnv = process.env.PATH || ''
  const sep = isWindows ? ';' : ':'
  const bin = exeName('android')
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue
    const full = path.join(dir, bin)
    if (fs.existsSync(full)) return full
  }
  return null
}

export function findOrcaCli(): string {
  const fromEnv = process.env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv

  const home = os.homedir()
  const candidates = isWindows
    ? [
        path.join(
          process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'),
          'Programs',
          'orca',
          'resources',
          'bin',
          'orca.exe'
        )
      ]
    : ['/Applications/Orca.app/Contents/Resources/bin/orca', '/usr/local/bin/orca']

  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }

  const pathEnv = process.env.PATH || ''
  const sep = isWindows ? ';' : ':'
  const bin = exeName('orca')
  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue
    const full = path.join(dir, bin)
    if (fs.existsSync(full)) return full
  }
  return 'orca'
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
  const wrapper = path.join(projectDir, gradlewName())
  if (isWindows) {
    return spawn('cmd.exe', ['/d', '/s', '/c', wrapper, ...args], {
      cwd: projectDir,
      env,
      windowsHide: true
    })
  }
  return spawn(wrapper, args, {
    cwd: projectDir,
    env,
    detached: true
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
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      child.kill('SIGTERM')
    } catch {
      // ignore
    }
  }
  return Promise.resolve()
}
