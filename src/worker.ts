import fs from 'node:fs'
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
  listOnlineAdbDevices,
  resolveSdk,
  type AndroidDevice,
  type OnlineAdbDevicesResult,
  type ResolvedSdk
} from './android-sdk'
import { LogcatManager, type LogcatStatus } from './logcat'
import type { LogcatDeviceOption, LogcatSnapshotPayload, RunnerStatePayload } from './protocol'
import { AndroidRunnerEngine } from './runner'

interface SavedWorkspaceSelection {
  module?: string
  variant?: string
  deviceId?: string
}

const STORAGE_SELECTIONS_KEY = 'workspaceSelections'
const LOGCAT_FILE_REL = '.gradle/android.logcat'
const LOGCAT_VIEWER_TTL_MS = 120_000
const LOGCAT_DETACH_GRACE_MS = 15_000

let activeLogcatCleanup: (() => Promise<void>) | null = null

export async function deactivate(): Promise<void> {
  if (activeLogcatCleanup) {
    await activeLogcatCleanup()
    activeLogcatCleanup = null
  }
}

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
  let lastValidSdk: ResolvedSdk | null = resolvedSdk.adbPath ? resolvedSdk : null
  let devices: AndroidDevice[] = []
  let selectedModule: string | null = null
  let selectedVariant: string | null = null
  let selectedDeviceId: string | null = null
  let initialized = false
  let heartbeatRefreshInFlight = false

  function resolveEffectiveSdk(workspacePath: string | null, settingSdkPath: string): ResolvedSdk {
    const next = resolveSdk(workspacePath, settingSdkPath)
    if (next.adbPath) {
      lastValidSdk = next
      return next
    }
    if (!settingSdkPath.trim() && lastValidSdk?.adbPath) {
      return lastValidSdk
    }
    return next
  }

  function mergeOnlineDevices(nextOnline: AndroidDevice[]): boolean {
    const prevOnlineKey = devices
      .filter((d) => d.online)
      .map((d) => `${d.serial ?? ''}:${d.name}`)
      .sort()
      .join('|')
    const runningAvds = new Set<string>()
    for (const d of nextOnline) {
      if (d.avdName) runningAvds.add(d.avdName)
    }
    const offlineAvds = devices.filter((d) => !d.online && (!d.avdName || !runningAvds.has(d.avdName)))
    devices = [...nextOnline, ...offlineAvds]

    if (devices.length === 0) {
      selectedDeviceId = null
    } else if (!selectedDeviceId || !devices.some((d) => d.id === selectedDeviceId)) {
      const preferred = devices.find((d) => d.online) ?? devices[0]
      selectedDeviceId = preferred.id
    }

    const nextOnlineKey = nextOnline
      .map((d) => `${d.serial ?? ''}:${d.name}`)
      .sort()
      .join('|')
    return prevOnlineKey !== nextOnlineKey
  }

  async function refreshOnlineDevicesOnly(): Promise<OnlineAdbDevicesResult> {
    const res = await listOnlineAdbDevices(resolvedSdk)
    if (res.ok) {
      const changed = mergeOnlineDevices(res.devices)
      if (changed) {
        broadcastState()
      }
    }
    return res
  }

  const engine = new AndroidRunnerEngine(() => {
    broadcastState()
  })

  const logcatViewers = new Map<string, number>()
  let logcatGraceTimer: ReturnType<typeof setTimeout> | null = null

  function cancelLogcatGraceStop(): void {
    if (logcatGraceTimer) {
      clearTimeout(logcatGraceTimer)
      logcatGraceTimer = null
    }
  }

  function scheduleLogcatGraceStop(): void {
    if (logcatGraceTimer || !logcat.isActive()) return
    logcatGraceTimer = setTimeout(() => {
      logcatGraceTimer = null
      if (logcatViewers.size === 0 && logcat.isActive()) {
        void logcat.stop()
      }
    }, LOGCAT_DETACH_GRACE_MS)
  }

  function getActiveVariantMeta(): { variantName: string | null; appId: string | null } {
    const mod = projectInfo?.modules.find((m) => m.gradlePath === selectedModule) ?? projectInfo?.modules[0]
    const variant = mod?.variants.find((v) => v.name === selectedVariant) ?? mod?.variants[0]
    return {
      variantName: variant?.name ?? null,
      appId: engine.getSnapshot().activeAppId || variant?.applicationId || null
    }
  }

  function getOnlineLogcatDevices(): LogcatDeviceOption[] {
    return devices
      .filter((d): d is AndroidDevice & { serial: string } => d.online && Boolean(d.serial))
      .map((d) => ({
        serial: d.serial,
        name: d.name,
        detail: d.detail
      }))
  }

  function broadcastLogcatStatus(status: LogcatStatus): void {
    const { variantName } = getActiveVariantMeta()
    orca.panels.post('logcat.status', {
      status,
      devices: getOnlineLogcatDevices(),
      workspaceName: activeWorkspace.workspaceName,
      variantName
    })
  }

  const logcat = new LogcatManager(
    (batch) => {
      if (logcatViewers.size === 0) return
      orca.panels.post('logcat.batch', batch)
    },
    (status) => {
      if (logcatViewers.size === 0) return
      broadcastLogcatStatus(status)
    }
  )

  const viewerSweepTimer = setInterval(() => {
    const now = Date.now()
    for (const [id, lastSeen] of logcatViewers) {
      if (now - lastSeen > LOGCAT_VIEWER_TTL_MS) {
        logcatViewers.delete(id)
      }
    }
    if (logcatViewers.size === 0 && logcat.isActive()) {
      void logcat.stop()
    }
  }, 10_000)

  activeLogcatCleanup = async () => {
    clearInterval(viewerSweepTimer)
    cancelLogcatGraceStop()
    logcatViewers.clear()
    await logcat.stop()
  }

  function buildLogcatSnapshot(): LogcatSnapshotPayload {
    const { variantName } = getActiveVariantMeta()
    return {
      status: logcat.getStatus(),
      entries: logcat.getRecentEntries(),
      devices: getOnlineLogcatDevices(),
      workspaceName: activeWorkspace.workspaceName,
      variantName
    }
  }

  async function syncLogcatIfActive(preferredSerial?: string): Promise<void> {
    if (logcatViewers.size === 0) return
    const { appId } = getActiveVariantMeta()
    const online = devices.filter((d) => d.online && d.serial)
    const target =
      (preferredSerial ? online.find((d) => d.serial === preferredSerial) : undefined) ??
      online.find((d) => d.id === selectedDeviceId || d.serial === selectedDeviceId) ??
      online[0] ??
      null
    await logcat.start(resolvedSdk, target, appId)
  }

  async function openLogcatPane(): Promise<{ ok: boolean; message: string }> {
    if (!initialized) {
      await syncWorkspaceAndDevices({ refreshProject: true, refreshDevices: true })
    }
    if (!activeWorkspace.workspaceId || !activeWorkspace.workspacePath) {
      return { ok: false, message: 'No active workspace focused in Orca.' }
    }
    const markerFull = path.join(activeWorkspace.workspacePath, ...LOGCAT_FILE_REL.split('/'))
    try {
      fs.mkdirSync(path.dirname(markerFull), { recursive: true })
      if (!fs.existsSync(markerFull)) {
        fs.writeFileSync(markerFull, '', 'utf8')
      }
      await orca.host.call('editor.open', {
        workspaceId: activeWorkspace.workspaceId,
        path: LOGCAT_FILE_REL
      })
      return { ok: true, message: 'Opened Android Logcat.' }
    } catch (err) {
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err)
      }
    }
  }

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
    const entry: SavedWorkspaceSelection = {}
    if (selectedModule) entry.module = selectedModule
    if (selectedVariant) entry.variant = selectedVariant
    if (selectedDeviceId) entry.deviceId = selectedDeviceId
    all[normalizePathKey(activeWorkspace.workspacePath)] = entry
    await orca.storage.set(STORAGE_SELECTIONS_KEY, all)
  }

  async function readPluginSettings(): Promise<{
    sdkPath: string
    javaHome: string
    preferDeltaInstall: boolean
    injectDeviceAbi: boolean
    autoAttachEmulator: boolean
  }> {
    try {
      const all = await orca.settings.get()
      return {
        sdkPath: typeof all.sdkPath === 'string' ? all.sdkPath : '',
        javaHome: typeof all.javaHome === 'string' ? all.javaHome : '',
        preferDeltaInstall: typeof all.preferDeltaInstall === 'boolean' ? all.preferDeltaInstall : true,
        injectDeviceAbi: typeof all.injectDeviceAbi === 'boolean' ? all.injectDeviceAbi : true,
        autoAttachEmulator: typeof all.autoAttachEmulator === 'boolean' ? all.autoAttachEmulator : true
      }
    } catch {
      return {
        sdkPath: '',
        javaHome: '',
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
    onlineDevicesOnly?: boolean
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

    resolvedSdk = resolveEffectiveSdk(activeWorkspace.workspacePath, settings.sdkPath)

    if (!initialized || opts.refreshDevices || devices.length === 0) {
      if (opts.onlineDevicesOnly) {
        await refreshOnlineDevicesOnly()
      } else {
        devices = await listAndroidDevices(resolvedSdk)
      }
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
    resolvedSdk = resolveEffectiveSdk(activeWorkspace.workspacePath, settings.sdkPath)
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
        javaHome: settings.javaHome,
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
        if (logcatViewers.size > 0) {
          await syncLogcatIfActive(snap.activeDeviceSerial ?? undefined)
          await logcat.refreshAppPids()
        }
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
    resolvedSdk = resolveEffectiveSdk(activeWorkspace.workspacePath, settings.sdkPath)

    const projectDir = activeWorkspace.workspacePath
    void engine
      .assemble({
        projectDir,
        module: mod,
        variant,
        sdk: resolvedSdk,
        javaHome: settings.javaHome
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
    resolvedSdk = resolveEffectiveSdk(activeWorkspace.workspacePath, settings.sdkPath)

    const projectDir = activeWorkspace.workspacePath
    const projectName = activeWorkspace.workspaceName || 'project'
    void engine
      .clean({
        projectDir,
        sdk: resolvedSdk,
        javaHome: settings.javaHome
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
    if (logcatViewers.size > 0) {
      if (!logcat.isActive() && getOnlineLogcatDevices().length > 0) {
        void syncLogcatIfActive()
      } else {
        broadcastLogcatStatus(logcat.getStatus())
      }
    }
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
    if (logcatViewers.size > 0) {
      void syncLogcatIfActive()
    }
    return payload
  })

  orca.panels.handle('runner.run', async () => triggerRun())
  orca.panels.handle('runner.stop', async () => triggerStop())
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
      if (logcatViewers.size > 0) {
        void syncLogcatIfActive(selectedDeviceId ?? undefined)
      }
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

  orca.panels.handle('runner.openLogcat', async () => openLogcatPane())

  orca.panels.handle('logcat.attach', async (input, ctx) => {
    cancelLogcatGraceStop()
    logcatViewers.set(ctx.panel.id, Date.now())
    if (!initialized) {
      await syncWorkspaceAndDevices({
        refreshProject: true,
        refreshDevices: true,
        onlineDevicesOnly: true
      })
    } else if (input?.refreshDevices || getOnlineLogcatDevices().length === 0) {
      const settings = await readPluginSettings()
      resolvedSdk = resolveEffectiveSdk(activeWorkspace.workspacePath, settings.sdkPath)
      await refreshOnlineDevicesOnly()
    }
    await syncLogcatIfActive(input?.deviceSerial)
    return buildLogcatSnapshot()
  })

  orca.panels.handle('logcat.heartbeat', async (_input, ctx) => {
    cancelLogcatGraceStop()
    logcatViewers.set(ctx.panel.id, Date.now())
    let status = logcat.getStatus()
    let needsAttach = !initialized || status.state === 'idle'

    // While disconnected with no online devices, cheaply probe `adb devices` so USB plug-in auto-connects.
    if (
      !needsAttach &&
      status.state === 'disconnected' &&
      getOnlineLogcatDevices().length === 0 &&
      resolvedSdk.adbPath &&
      !heartbeatRefreshInFlight
    ) {
      heartbeatRefreshInFlight = true
      try {
        await refreshOnlineDevicesOnly()
        if (getOnlineLogcatDevices().length > 0) {
          needsAttach = true
        }
      } finally {
        heartbeatRefreshInFlight = false
      }
    }

    status = logcat.getStatus()
    return { ok: true, needsAttach, status }
  })

  orca.panels.handle('logcat.detach', async (_input, ctx) => {
    logcatViewers.delete(ctx.panel.id)
    if (logcatViewers.size === 0) {
      scheduleLogcatGraceStop()
    }
    return { ok: true }
  })

  orca.panels.handle('logcat.setPaused', async (input, ctx) => {
    logcatViewers.set(ctx.panel.id, Date.now())
    return logcat.setPaused(Boolean(input?.paused))
  })

  orca.panels.handle('logcat.clear', async (input, ctx) => {
    logcatViewers.set(ctx.panel.id, Date.now())
    return logcat.clear(Boolean(input?.clearDeviceBuffer))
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

  orca.commands.register('android-runner.assemble', async () => {
    try {
      await triggerAssemble()
    } catch (err) {
      void orca.host.call('notifications.show', {
        title: 'Android Runner',
        body: err instanceof Error ? err.message : String(err)
      })
    }
  })

  orca.commands.register('android-runner.clean', async () => {
    try {
      await triggerClean()
    } catch (err) {
      void orca.host.call('notifications.show', {
        title: 'Android Runner',
        body: err instanceof Error ? err.message : String(err)
      })
    }
  })

  orca.commands.register('android-runner.logcat', async () => {
    const res = await openLogcatPane()
    if (!res.ok) {
      void orca.host.call('notifications.show', {
        title: 'Android Logcat',
        body: res.message
      })
    }
  })

  // React to workspace switches
  orca.events.on('workspace.changed', async () => {
    const payload = await syncWorkspaceAndDevices({ refreshProject: true, refreshDevices: false })
    orca.panels.post('runner.state', payload)
    if (logcatViewers.size > 0) {
      void syncLogcatIfActive()
    }
  })
}
