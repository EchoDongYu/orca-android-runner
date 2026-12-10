import type { ChildProcess } from 'node:child_process'
import path from 'node:path'
import type { AndroidModule, AndroidVariant } from './android-project'
import {
  attachOrcaEmulator,
  bootAvdAndWait,
  installApk,
  launchApp,
  locateBuiltApk,
  stopApp,
  type AndroidDevice,
  type ResolvedSdk
} from './android-sdk'
import { killProcessTree, spawnGradle } from './platform'

export type RunPhase =
  | 'idle'
  | 'booting'
  | 'building'
  | 'installing'
  | 'launching'
  | 'assembling'
  | 'cleaning'
  | 'running'
  | 'failed'
  | 'cancelled'

export interface RunStatusSnapshot {
  phase: RunPhase
  message: string
  startedAt: number | null
  finishedAt: number | null
  durationMs: number | null
  installMethod: 'delta' | 'adb' | null
  activeDeviceSerial: string | null
  activeAppId: string | null
  errorSummary: string | null
  logs: string[]
}

export interface RunOptions {
  projectDir: string
  module: AndroidModule
  variant: AndroidVariant
  device: AndroidDevice
  sdk: ResolvedSdk
  preferDeltaInstall: boolean
  injectDeviceAbi: boolean
  autoAttachEmulator: boolean
}

export interface AssembleOptions {
  projectDir: string
  module: AndroidModule
  variant: AndroidVariant
  sdk: ResolvedSdk
}

export interface CleanOptions {
  projectDir: string
  sdk: ResolvedSdk
}

const MAX_LOG_LINES = 160

export class AndroidRunnerEngine {
  private snapshot: RunStatusSnapshot = {
    phase: 'idle',
    message: 'Ready',
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    installMethod: null,
    activeDeviceSerial: null,
    activeAppId: null,
    errorSummary: null,
    logs: []
  }

  private abortController: AbortController | null = null
  private activeChild: ChildProcess | null = null
  private onUpdate: (snap: RunStatusSnapshot) => void
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private dirty = false

  constructor(onUpdate: (snap: RunStatusSnapshot) => void) {
    this.onUpdate = onUpdate
  }

  getSnapshot(): RunStatusSnapshot {
    return { ...this.snapshot, logs: [...this.snapshot.logs] }
  }

  isBusy(): boolean {
    return (
      this.snapshot.phase === 'booting' ||
      this.snapshot.phase === 'building' ||
      this.snapshot.phase === 'installing' ||
      this.snapshot.phase === 'launching' ||
      this.snapshot.phase === 'assembling' ||
      this.snapshot.phase === 'cleaning'
    )
  }

  clearLogs(): void {
    this.snapshot = { ...this.snapshot, logs: [], errorSummary: null }
    this.emitNow()
  }

  private appendLog(line: string): void {
    const trimmed = line.replace(/\r$/, '')
    if (!trimmed) return
    const nextLogs = this.snapshot.logs.length >= MAX_LOG_LINES
      ? [...this.snapshot.logs.slice(this.snapshot.logs.length - MAX_LOG_LINES + 1), trimmed]
      : [...this.snapshot.logs, trimmed]
    this.snapshot = { ...this.snapshot, logs: nextLogs }
    this.scheduleEmit()
  }

  private setPhase(phase: RunPhase, message: string, extra?: Partial<RunStatusSnapshot>): void {
    this.snapshot = { ...this.snapshot, phase, message, ...extra }
    this.emitNow()
  }

  private scheduleEmit(): void {
    this.dirty = true
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      if (this.dirty) {
        this.dirty = false
        this.onUpdate(this.getSnapshot())
      }
    }, 150)
  }

  private emitNow(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    this.dirty = false
    this.onUpdate(this.getSnapshot())
  }

  async run(opts: RunOptions): Promise<RunStatusSnapshot> {
    if (this.isBusy()) {
      await this.stop(opts.sdk)
    }

    const controller = new AbortController()
    this.abortController = controller
    const startedAt = Date.now()

    this.snapshot = {
      phase: 'building',
      message: `Preparing ${opts.variant.name}...`,
      startedAt,
      finishedAt: null,
      durationMs: null,
      installMethod: null,
      activeDeviceSerial: opts.device.serial,
      activeAppId: opts.variant.applicationId,
      errorSummary: null,
      logs: []
    }
    this.emitNow()

    try {
      // Step 1: Ensure target device is online (auto-boot AVD if offline)
      let targetDevice = opts.device
      if (!targetDevice.online) {
        if (!targetDevice.avdName) {
          throw new Error(`Device "${targetDevice.name}" is offline.`)
        }
        this.setPhase('booting', `Booting AVD ${targetDevice.avdName}...`)
        targetDevice = await bootAvdAndWait(
          opts.sdk,
          targetDevice.avdName,
          opts.projectDir,
          (line) => this.appendLog(line),
          controller.signal,
          opts.autoAttachEmulator
        )
      } else if (opts.autoAttachEmulator && targetDevice.serial) {
        // Attach online device into Orca's Mobile Emulator pane in parallel while building
        void attachOrcaEmulator(targetDevice.serial, opts.projectDir, (line) => this.appendLog(line))
      }

      if (!targetDevice.serial) {
        throw new Error('Target device has no ADB serial.')
      }

      this.snapshot = { ...this.snapshot, activeDeviceSerial: targetDevice.serial }

      // Step 2: AS-style Gradle assemble with injected target device ABI & API
      const gradleArgs: string[] = [opts.variant.assembleTask, '--console=plain']
      if (opts.injectDeviceAbi) {
        gradleArgs.push('-Pandroid.injected.invoked.from.ide=true')
        if (targetDevice.apiLevel) {
          gradleArgs.push(`-Pandroid.injected.build.api=${targetDevice.apiLevel}`)
        }
        if (targetDevice.abi) {
          gradleArgs.push(`-Pandroid.injected.build.abi=${targetDevice.abi}`)
        }
      }

      this.setPhase('building', `Building ${opts.variant.name}...`)
      this.appendLog(`[Build] ${gradleArgs.join(' ')}`)

      const buildEnv: NodeJS.ProcessEnv = { ...process.env }
      if (opts.sdk.sdkDir) {
        buildEnv.ANDROID_HOME = opts.sdk.sdkDir
        buildEnv.ANDROID_SDK_ROOT = opts.sdk.sdkDir
      }

      const exitCode = await this.runGradleProcess(opts.projectDir, gradleArgs, buildEnv, controller.signal)
      if (controller.signal.aborted) {
        return this.finishCancelled(startedAt)
      }
      if (exitCode !== 0) {
        throw new Error(`Gradle build failed (exit code ${exitCode}).`)
      }

      // Step 3: Locate APK via AGP output-metadata.json & Delta/ADB Install
      this.setPhase('installing', `Installing on ${targetDevice.name}...`)
      const built = locateBuiltApk(opts.projectDir, opts.module.dirName, opts.variant)
      if (!built) {
        throw new Error(
          `Build succeeded, but no APK was found under ${opts.module.dirName}/build/outputs/apk/${opts.variant.apkSubdir}.`
        )
      }
      const finalAppId = built.applicationId || opts.variant.applicationId
      this.appendLog(`[APK] ${path.basename(built.apkPath)} (${finalAppId})`)

      const method = await installApk(
        opts.sdk,
        targetDevice.serial,
        built.apkPath,
        opts.preferDeltaInstall,
        (line) => this.appendLog(line),
        controller.signal,
        (child) => {
          this.activeChild = child
        }
      )

      if (controller.signal.aborted) {
        return this.finishCancelled(startedAt)
      }

      // Step 4: Launch main Activity
      this.setPhase('launching', `Launching ${finalAppId}...`, {
        installMethod: method,
        activeAppId: finalAppId
      })
      await launchApp(opts.sdk, targetDevice.serial, finalAppId, opts.module.launcherActivity, (line) =>
        this.appendLog(line)
      )

      const finishedAt = Date.now()
      const durationMs = finishedAt - startedAt
      this.appendLog(`[Done] Running ${finalAppId} in ${(durationMs / 1000).toFixed(1)}s (${method} install).`)
      this.setPhase('running', `Running ${opts.variant.name} on ${targetDevice.name}`, {
        finishedAt,
        durationMs,
        installMethod: method,
        activeDeviceSerial: targetDevice.serial,
        activeAppId: finalAppId
      })
      return this.getSnapshot()
    } catch (err) {
      if (controller.signal.aborted) {
        return this.finishCancelled(startedAt)
      }
      const finishedAt = Date.now()
      const msg = err instanceof Error ? err.message : String(err)
      const errorSummary = this.extractErrorSummary(msg)
      this.appendLog(`[Error] ${msg}`)
      this.setPhase('failed', msg, {
        finishedAt,
        durationMs: finishedAt - startedAt,
        errorSummary
      })
      return this.getSnapshot()
    } finally {
      this.activeChild = null
      if (this.abortController === controller) {
        this.abortController = null
      }
    }
  }

  async stop(sdk: ResolvedSdk): Promise<RunStatusSnapshot> {
    if (this.isBusy() && this.abortController) {
      this.abortController.abort()
      await killProcessTree(this.activeChild)
      this.activeChild = null
      return this.finishCancelled(this.snapshot.startedAt ?? Date.now())
    }

    if (this.snapshot.activeDeviceSerial && this.snapshot.activeAppId) {
      await stopApp(sdk, this.snapshot.activeDeviceSerial, this.snapshot.activeAppId)
      this.appendLog(`[Stop] Force-stopped ${this.snapshot.activeAppId} on ${this.snapshot.activeDeviceSerial}.`)
      this.setPhase('idle', `Stopped ${this.snapshot.activeAppId}`)
    } else {
      this.setPhase('idle', 'Idle')
    }
    return this.getSnapshot()
  }

  async restart(
    sdk: ResolvedSdk,
    serial: string,
    appId: string,
    launcherActivity: string | null
  ): Promise<RunStatusSnapshot> {
    const startedAt = Date.now()
    this.setPhase('launching', `Restarting ${appId}...`, {
      startedAt,
      finishedAt: null,
      durationMs: null,
      activeDeviceSerial: serial,
      activeAppId: appId,
      errorSummary: null
    })
    try {
      await launchApp(sdk, serial, appId, launcherActivity, (line) => this.appendLog(line))
      const finishedAt = Date.now()
      this.setPhase('running', `Restarted ${appId}`, {
        finishedAt,
        durationMs: finishedAt - startedAt
      })
    } catch (err) {
      const finishedAt = Date.now()
      const msg = err instanceof Error ? err.message : String(err)
      this.appendLog(`[Error] ${msg}`)
      this.setPhase('failed', msg, {
        finishedAt,
        durationMs: finishedAt - startedAt,
        errorSummary: msg
      })
    }
    return this.getSnapshot()
  }

  async assemble(opts: AssembleOptions): Promise<RunStatusSnapshot> {
    if (this.isBusy()) {
      await this.stop(opts.sdk)
    }

    const controller = new AbortController()
    this.abortController = controller
    const startedAt = Date.now()

    this.snapshot = {
      phase: 'assembling',
      message: `Assembling ${opts.variant.name}...`,
      startedAt,
      finishedAt: null,
      durationMs: null,
      installMethod: null,
      activeDeviceSerial: this.snapshot.activeDeviceSerial,
      activeAppId: opts.variant.applicationId,
      errorSummary: null,
      logs: []
    }
    this.emitNow()

    try {
      const gradleArgs = [opts.variant.assembleTask, '--console=plain']
      this.appendLog(`[Assemble] ${gradleArgs.join(' ')}`)

      const buildEnv: NodeJS.ProcessEnv = { ...process.env }
      if (opts.sdk.sdkDir) {
        buildEnv.ANDROID_HOME = opts.sdk.sdkDir
        buildEnv.ANDROID_SDK_ROOT = opts.sdk.sdkDir
      }

      const exitCode = await this.runGradleProcess(opts.projectDir, gradleArgs, buildEnv, controller.signal)
      if (controller.signal.aborted) {
        return this.finishCancelled(startedAt)
      }
      if (exitCode !== 0) {
        throw new Error(`Gradle assemble failed (exit code ${exitCode}).`)
      }

      const built = locateBuiltApk(opts.projectDir, opts.module.dirName, opts.variant)
      if (built) {
        this.appendLog(`[APK] ${path.basename(built.apkPath)} (${built.applicationId || opts.variant.applicationId})`)
      }

      const finishedAt = Date.now()
      const durationMs = finishedAt - startedAt
      this.appendLog(`[Done] Assembled ${opts.variant.name} in ${(durationMs / 1000).toFixed(1)}s.`)
      this.setPhase('idle', `Assembled ${opts.variant.name}`, {
        finishedAt,
        durationMs,
        installMethod: null
      })
      return this.getSnapshot()
    } catch (err) {
      if (controller.signal.aborted) {
        return this.finishCancelled(startedAt)
      }
      const finishedAt = Date.now()
      const msg = err instanceof Error ? err.message : String(err)
      const errorSummary = this.extractErrorSummary(msg)
      this.appendLog(`[Error] ${msg}`)
      this.setPhase('failed', msg, {
        finishedAt,
        durationMs: finishedAt - startedAt,
        errorSummary
      })
      return this.getSnapshot()
    } finally {
      this.activeChild = null
      if (this.abortController === controller) {
        this.abortController = null
      }
    }
  }

  async clean(opts: CleanOptions): Promise<RunStatusSnapshot> {
    if (this.isBusy()) {
      await this.stop(opts.sdk)
    }

    const controller = new AbortController()
    this.abortController = controller
    const startedAt = Date.now()

    this.snapshot = {
      phase: 'cleaning',
      message: 'Cleaning build outputs...',
      startedAt,
      finishedAt: null,
      durationMs: null,
      installMethod: null,
      activeDeviceSerial: this.snapshot.activeDeviceSerial,
      activeAppId: this.snapshot.activeAppId,
      errorSummary: null,
      logs: []
    }
    this.emitNow()

    try {
      const gradleArgs = ['clean', '--console=plain']
      this.appendLog(`[Clean] ${gradleArgs.join(' ')}`)

      const buildEnv: NodeJS.ProcessEnv = { ...process.env }
      if (opts.sdk.sdkDir) {
        buildEnv.ANDROID_HOME = opts.sdk.sdkDir
        buildEnv.ANDROID_SDK_ROOT = opts.sdk.sdkDir
      }

      const exitCode = await this.runGradleProcess(opts.projectDir, gradleArgs, buildEnv, controller.signal)
      if (controller.signal.aborted) {
        return this.finishCancelled(startedAt)
      }
      if (exitCode !== 0) {
        throw new Error(`Gradle clean failed (exit code ${exitCode}).`)
      }

      const finishedAt = Date.now()
      const durationMs = finishedAt - startedAt
      this.appendLog(`[Done] Project cleaned in ${(durationMs / 1000).toFixed(1)}s.`)
      this.setPhase('idle', 'Project cleaned', {
        finishedAt,
        durationMs,
        installMethod: null
      })
      return this.getSnapshot()
    } catch (err) {
      if (controller.signal.aborted) {
        return this.finishCancelled(startedAt)
      }
      const finishedAt = Date.now()
      const msg = err instanceof Error ? err.message : String(err)
      const errorSummary = this.extractErrorSummary(msg)
      this.appendLog(`[Error] ${msg}`)
      this.setPhase('failed', msg, {
        finishedAt,
        durationMs: finishedAt - startedAt,
        errorSummary
      })
      return this.getSnapshot()
    } finally {
      this.activeChild = null
      if (this.abortController === controller) {
        this.abortController = null
      }
    }
  }

  private finishCancelled(startedAt: number): RunStatusSnapshot {
    const finishedAt = Date.now()
    this.appendLog('[Cancelled] Operation stopped by user.')
    this.setPhase('cancelled', 'Cancelled', {
      finishedAt,
      durationMs: finishedAt - startedAt
    })
    return this.getSnapshot()
  }

  private runGradleProcess(
    projectDir: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    signal: AbortSignal
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const child = spawnGradle(projectDir, args, env)
      this.activeChild = child

      const onAbort = () => {
        void killProcessTree(child)
      }
      signal.addEventListener('abort', onAbort, { once: true })

      const handleChunk = (chunk: Buffer) => {
        for (const line of chunk.toString('utf8').split(/\r?\n/)) {
          if (line.trim()) this.appendLog(line)
        }
      }
      child.stdout?.on('data', handleChunk)
      child.stderr?.on('data', handleChunk)

      child.on('error', (err) => {
        signal.removeEventListener('abort', onAbort)
        this.activeChild = null
        reject(err)
      })
      child.on('close', (code) => {
        signal.removeEventListener('abort', onAbort)
        this.activeChild = null
        resolve(code ?? 1)
      })
    })
  }

  private extractErrorSummary(fallback: string): string {
    const lines = this.snapshot.logs
    const idx = lines.findIndex((l) => /^e:\s|^FAILURE:|\* What went wrong:|Compilation error/i.test(l))
    if (idx >= 0) {
      return lines.slice(idx, idx + 4).join('\n')
    }
    return fallback
  }
}
