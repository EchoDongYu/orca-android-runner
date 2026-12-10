import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  inspectAndroidProject,
  writeLocalPropertiesSdkDir,
  type AndroidProjectInfo
} from './android-project'
import {
  attachOrcaEmulator,
  launchDeviceMirror,
  listAndroidDevices,
  resolveSdk,
  type AndroidDevice,
  type ResolvedSdk
} from './android-sdk'
import type { RunnerStatePayload } from './protocol'
import { AndroidRunnerEngine } from './runner'

interface SavedWorkspaceSelection {
  module?: string
  variant?: string
  deviceId?: string
}

const STORAGE_SELECTIONS_KEY = 'workspaceSelections'

interface ActiveWorkspace {
  workspaceId: string | null
  workspaceName: string | null
  workspacePath: string | null
  branch: string | null
}

function normalizePathKey(p: string): string {
  return p.replace(/\\/g, '/').toLowerCase()
}

export default function activate(orca: OrcaWorkerApi): void {
  let activeWorkspace: ActiveWorkspace = {
    workspaceId: null,
    workspaceName: null,
    workspacePath: null,
    branch: null
  }
  let projectInfo: AndroidProjectInfo | null = null
  let resolvedSdk: ResolvedSdk = resolveSdk(null)
  let devices: AndroidDevice[] = []
  let selectedModule: string | null = null
  let selectedVariant: string | null = null
  let selectedDeviceId: string | null = null
  let initialized = false

  const engine = new AndroidRunnerEngine(() => {
    broadcastState()
  })

  function buildPayload(): RunnerStatePayload {
    return {
      workspaceId: activeWorkspace.workspaceId,
      workspaceName: activeWorkspace.workspaceName,
      workspacePath: activeWorkspace.workspacePath,
      branch: activeWorkspace.branch,
      isAndroidProject: projectInfo?.isAndroidProject ?? false,
      hasGradleWrapper: projectInfo?.hasGradleWrapper ?? false,
      hasLocalProperties: projectInfo?.hasLocalProperties ?? false,
      sdk: resolvedSdk,
      modules: projectInfo?.modules ?? [],
      devices,
      selectedModule,
      selectedVariant,
      selectedDeviceId,
      run: engine.getSnapshot()
    }
  }

  function broadcastState(): void {
    orca.panels.post('runner.state', buildPayload())
  }

  async function readAllSelections(): Promise<Record<string, SavedWorkspaceSelection>> {
    const raw = await orca.storage.get(STORAGE_SELECTIONS_KEY)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as Record<string, SavedWorkspaceSelection>
    }
    return {}
  }

  async function saveSelectionForActive(): Promise<void> {
    if (!activeWorkspace.workspacePath) return
    const all = await readAllSelections()
    all[normalizePathKey(activeWorkspace.workspacePath)] = {
      module: selectedModule ?? undefined,
      variant: selectedVariant ?? undefined,
      deviceId: selectedDeviceId ?? undefined
    }
    await orca.storage.set(STORAGE_SELECTIONS_KEY, all)
  }

  async function readPluginSettings(): Promise<{
    sdkPath: string
    preferDeltaInstall: boolean
    injectDeviceAbi: boolean
    autoAttachEmulator: boolean
  }> {
    try {
      const all = await orca.settings.get()
      return {
        sdkPath: typeof all.sdkPath === 'string' ? all.sdkPath : '',
        preferDeltaInstall: typeof all.preferDeltaInstall === 'boolean' ? all.preferDeltaInstall : true,
        injectDeviceAbi: typeof all.injectDeviceAbi === 'boolean' ? all.injectDeviceAbi : true,
        autoAttachEmulator: typeof all.autoAttachEmulator === 'boolean' ? all.autoAttachEmulator : true
      }
    } catch {
      return {
        sdkPath: '',
        preferDeltaInstall: true,
        injectDeviceAbi: true,
        autoAttachEmulator: true
      }
    }
  }

  async function resolveFocusedWorkspace(): Promise<ActiveWorkspace> {
    try {
      const ctx = await orca.host.call('workspace.readContext')
      if (!ctx) {
        return { workspaceId: null, workspaceName: null, workspacePath: null, branch: null }
      }
      const listRes = await orca.host.call('workspace.list')
      const match =
        (ctx.workspaceId ? listRes.workspaces.find((w) => w.id === ctx.workspaceId) : undefined) ??
        listRes.workspaces.find((w) => w.name === ctx.displayName && (w.branch ?? '') === ctx.branch) ??
        listRes.workspaces.find((w) => w.name === ctx.displayName)

      const wsPath = match?.path ?? null
      return {
        workspaceId: ctx.workspaceId ?? match?.id ?? null,
        workspaceName: (wsPath ? path.basename(wsPath) : null) || match?.project || ctx.displayName || match?.name || null,
        workspacePath: wsPath,
        branch: ctx.branch || match?.branch || null
      }
    } catch {
      return { workspaceId: null, workspaceName: null, workspacePath: null, branch: null }
    }
  }

  function reconcileSelections(saved: SavedWorkspaceSelection | undefined): void {
    const modules = projectInfo?.modules ?? []
    if (modules.length === 0) {
      selectedModule = null
      selectedVariant = null
    } else {
      const preferredMod = saved?.module ?? selectedModule
      const mod = modules.find((m) => m.gradlePath === preferredMod) ?? modules[0]
      selectedModule = mod.gradlePath

      const preferredVar = saved?.variant ?? selectedVariant
      const variant = mod.variants.find((v) => v.name === preferredVar) ?? mod.variants[0] ?? null
      selectedVariant = variant?.name ?? null
    }

    if (devices.length === 0) {
      selectedDeviceId = null
    } else {
      const preferredDev = saved?.deviceId ?? selectedDeviceId
      const dev =
        devices.find((d) => d.id === preferredDev) ??
        devices.find((d) => d.online) ??
        devices[0]
      selectedDeviceId = dev.id
    }
  }

  async function syncWorkspaceAndDevices(opts: {
    refreshProject?: boolean
    refreshDevices?: boolean
  } = {}): Promise<RunnerStatePayload> {
    const settings = await readPluginSettings()
    const nextWs = await resolveFocusedWorkspace()
    const wsChanged = nextWs.workspacePath !== activeWorkspace.workspacePath
    activeWorkspace = nextWs

    if (!initialized || wsChanged || opts.refreshProject) {
      projectInfo = activeWorkspace.workspacePath
        ? inspectAndroidProject(activeWorkspace.workspacePath)
        : null
    }

    resolvedSdk = resolveSdk(activeWorkspace.workspacePath, settings.sdkPath)

    if (!initialized || opts.refreshDevices || devices.length === 0) {
      devices = await listAndroidDevices(resolvedSdk)
    }

    const allSaved = await readAllSelections()
    const saved = activeWorkspace.workspacePath
      ? allSaved[normalizePathKey(activeWorkspace.workspacePath)]
      : undefined
    reconcileSelections(saved)
    initialized = true

    return buildPayload()
  }

  async function triggerRun(): Promise<RunnerStatePayload> {
    if (!initialized) {
      await syncWorkspaceAndDevices({ refreshProject: true, refreshDevices: true })
    }
    if (!projectInfo || !projectInfo.isAndroidProject || !activeWorkspace.workspacePath) {
      throw new Error('Current workspace is not an Android project.')
    }
    const mod = projectInfo.modules.find((m) => m.gradlePath === selectedModule) ?? projectInfo.modules[0]
    const variant = mod?.variants.find((v) => v.name === selectedVariant) ?? mod?.variants[0]
    if (!mod || !variant) {
      throw new Error('No build variant selected.')
    }

    // Refresh devices quickly so we have accurate online state / ABI before launching
    const settings = await readPluginSettings()
    resolvedSdk = resolveSdk(activeWorkspace.workspacePath, settings.sdkPath)
    devices = await listAndroidDevices(resolvedSdk)
    let dev = devices.find((d) => d.id === selectedDeviceId)
    // If previously selected AVD is now booted, pick its online instance
    if (!dev && selectedDeviceId?.startsWith('avd:')) {
      const avdName = selectedDeviceId.slice(4)
      dev = devices.find((d) => d.avdName === avdName)
    }
    if (!dev) {
      dev = devices.find((d) => d.online) ?? devices[0]
    }
    if (!dev) {
      throw new Error('No Android device or AVD found. Connect a device or create an AVD first.')
    }
    selectedDeviceId = dev.id

    const projectDir = activeWorkspace.workspacePath
    void engine
      .run({
        projectDir,
        module: mod,
        variant,
        device: dev,
        sdk: resolvedSdk,
        preferDeltaInstall: settings.preferDeltaInstall,
        injectDeviceAbi: settings.injectDeviceAbi,
        autoAttachEmulator: settings.autoAttachEmulator
      })
      .then(async (snap) => {
        // Refresh device list after run (e.g. if an offline AVD was booted)
        devices = await listAndroidDevices(resolvedSdk)
        if (snap.activeDeviceSerial) {
          selectedDeviceId = snap.activeDeviceSerial
        }
        broadcastState()
        if (snap.phase === 'running') {
          void orca.host.call('notifications.show', {
            title: 'Android Runner',
            body: `Running ${variant.name} on ${dev.name}`
          })
        } else if (snap.phase === 'failed') {
          void orca.host.call('notifications.show', {
            title: 'Android Runner Failed',
            body: snap.message
          })
        }
      })

    return buildPayload()
  }

  async function triggerStop(): Promise<RunnerStatePayload> {
    await engine.stop(resolvedSdk)
    return buildPayload()
  }

  async function triggerRestart(): Promise<RunnerStatePayload> {
    if (!initialized) {
      await syncWorkspaceAndDevices({ refreshProject: true, refreshDevices: true })
    }
    if (!projectInfo || !projectInfo.isAndroidProject) {
      throw new Error('Current workspace is not an Android project.')
    }
    const mod = projectInfo.modules.find((m) => m.gradlePath === selectedModule) ?? projectInfo.modules[0]
    const variant = mod?.variants.find((v) => v.name === selectedVariant) ?? mod?.variants[0]
    const dev = devices.find((d) => d.id === selectedDeviceId && d.online)
    if (!mod || !variant) throw new Error('No build variant selected.')
    if (!dev?.serial) throw new Error('Select an online device to restart the app.')

    const appId = engine.getSnapshot().activeAppId || variant.applicationId
    await engine.restart(resolvedSdk, dev.serial, appId, mod.launcherActivity)
    return buildPayload()
  }

  async function triggerAssemble(): Promise<RunnerStatePayload> {
    if (!initialized) {
      await syncWorkspaceAndDevices({ refreshProject: true, refreshDevices: false })
    }
    if (!projectInfo || !projectInfo.isAndroidProject || !activeWorkspace.workspacePath) {
      throw new Error('Current workspace is not an Android project.')
    }
    if (!projectInfo.hasGradleWrapper) {
      throw new Error('Gradle wrapper (gradlew) not found in this workspace.')
    }
    const mod = projectInfo.modules.find((m) => m.gradlePath === selectedModule) ?? projectInfo.modules[0]
    const variant = mod?.variants.find((v) => v.name === selectedVariant) ?? mod?.variants[0]
    if (!mod || !variant) {
      throw new Error('No build variant selected.')
    }

    const settings = await readPluginSettings()
    resolvedSdk = resolveSdk(activeWorkspace.workspacePath, settings.sdkPath)

    const projectDir = activeWorkspace.workspacePath
    void engine
      .assemble({
        projectDir,
        module: mod,
        variant,
        sdk: resolvedSdk
      })
      .then((snap) => {
        broadcastState()
        if (snap.phase === 'idle') {
          void orca.host.call('notifications.show', {
            title: 'Android Runner',
            body: `Assembled ${variant.name}`
          })
        } else if (snap.phase === 'failed') {
          void orca.host.call('notifications.show', {
            title: 'Android Runner Assemble Failed',
            body: snap.message
          })
        }
      })

    return buildPayload()
  }

  async function triggerClean(): Promise<RunnerStatePayload> {
    if (!initialized) {
      await syncWorkspaceAndDevices({ refreshProject: true, refreshDevices: false })
    }
    if (!projectInfo || !projectInfo.isAndroidProject || !activeWorkspace.workspacePath) {
      throw new Error('Current workspace is not an Android project.')
    }
    if (!projectInfo.hasGradleWrapper) {
      throw new Error('Gradle wrapper (gradlew) not found in this workspace.')
    }

    const settings = await readPluginSettings()
    resolvedSdk = resolveSdk(activeWorkspace.workspacePath, settings.sdkPath)

    const projectDir = activeWorkspace.workspacePath
    const projectName = activeWorkspace.workspaceName || 'project'
    void engine
      .clean({
        projectDir,
        sdk: resolvedSdk
      })
      .then((snap) => {
        broadcastState()
        if (snap.phase === 'idle') {
          void orca.host.call('notifications.show', {
            title: 'Android Runner',
            body: `Cleaned ${projectName}`
          })
        } else if (snap.phase === 'failed') {
          void orca.host.call('notifications.show', {
            title: 'Android Runner Clean Failed',
            body: snap.message
          })
        }
      })

    return buildPayload()
  }

  // Panel RPC handlers
  orca.panels.handle('runner.getState', async (input) => {
    const state = await syncWorkspaceAndDevices({
      refreshProject: input?.refreshProject ?? false,
      refreshDevices: input?.refreshDevices ?? false
    })
    return state
  })

  orca.panels.handle('runner.select', async (input) => {
    if (!initialized) {
      await syncWorkspaceAndDevices({ refreshProject: true, refreshDevices: true })
    }
    if (input.module && projectInfo) {
      const mod = projectInfo.modules.find((m) => m.gradlePath === input.module)
      if (mod) {
        selectedModule = mod.gradlePath
        if (!mod.variants.some((v) => v.name === selectedVariant)) {
          selectedVariant = mod.variants[0]?.name ?? null
        }
      }
    }
    if (input.variant && projectInfo) {
      const mod = projectInfo.modules.find((m) => m.gradlePath === selectedModule)
      if (mod?.variants.some((v) => v.name === input.variant)) {
        selectedVariant = input.variant
      }
    }
    if (input.deviceId) {
      if (devices.some((d) => d.id === input.deviceId)) {
        selectedDeviceId = input.deviceId
      }
    }
    await saveSelectionForActive()
    const payload = buildPayload()
    orca.panels.post('runner.state', payload)
    return payload
  })

  orca.panels.handle('runner.run', async () => triggerRun())
  orca.panels.handle('runner.stop', async () => triggerStop())
  orca.panels.handle('runner.restart', async () => triggerRestart())
  orca.panels.handle('runner.assemble', async () => triggerAssemble())
  orca.panels.handle('runner.clean', async () => triggerClean())

  orca.panels.handle('runner.fixLocalProperties', async () => {
    if (!activeWorkspace.workspacePath) {
      throw new Error('No active workspace.')
    }
    if (!resolvedSdk.sdkDir) {
      throw new Error('No Android SDK found on this machine. Set Android SDK Path in plugin settings.')
    }
    writeLocalPropertiesSdkDir(activeWorkspace.workspacePath, resolvedSdk.sdkDir)
    const payload = await syncWorkspaceAndDevices({ refreshProject: true })
    orca.panels.post('runner.state', payload)
    return payload
  })

  orca.panels.handle('runner.mirror', async () => {
    const dev = devices.find((d) => d.id === selectedDeviceId)
    if (!dev) {
      return { ok: false, message: 'Select a device or AVD first.' }
    }
    const target = dev.serial ?? dev.avdName
    if (!target) {
      return { ok: false, message: 'Selected device has no serial or AVD name.' }
    }
    const attached = await attachOrcaEmulator(target, activeWorkspace.workspacePath)
    if (attached.ok) {
      // Refresh device list in case an offline AVD just booted
      devices = await listAndroidDevices(resolvedSdk)
      if (!dev.online && dev.avdName) {
        const booted = devices.find((d) => d.online && d.avdName === dev.avdName)
        if (booted) selectedDeviceId = booted.id
      }
      broadcastState()
      return attached
    }
    // Only fall back to Android CLI Device Hub when Orca Mobile Emulator is disabled
    if (attached.code === 'emulator_disabled' && dev.serial && launchDeviceMirror(resolvedSdk, dev.serial)) {
      return { ok: true, message: `Opened Android Device Hub for ${dev.name}.` }
    }
    return attached
  })

  orca.panels.handle('runner.clearLogs', async () => {
    engine.clearLogs()
    return buildPayload()
  })

  // Commands & keyboard shortcuts
  orca.commands.register('android-runner.run', async () => {
    try {
      await triggerRun()
    } catch (err) {
      void orca.host.call('notifications.show', {
        title: 'Android Runner',
        body: err instanceof Error ? err.message : String(err)
      })
    }
  })

  orca.commands.register('android-runner.stop', async () => {
    await triggerStop()
  })

  orca.commands.register('android-runner.restart', async () => {
    try {
      await triggerRestart()
    } catch (err) {
      void orca.host.call('notifications.show', {
        title: 'Android Runner',
        body: err instanceof Error ? err.message : String(err)
      })
    }
  })

  // React to workspace switches
  orca.events.on('workspace.changed', async () => {
    const payload = await syncWorkspaceAndDevices({ refreshProject: true, refreshDevices: false })
    orca.panels.post('runner.state', payload)
  })
}
