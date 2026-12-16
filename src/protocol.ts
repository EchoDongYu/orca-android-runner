import type { AndroidModule } from './android-project'
import type { AndroidDevice, ResolvedSdk } from './android-sdk'
import type { LogcatBatchPayload, LogcatEntry, LogcatStatus } from './logcat-parser'
import type { RunStatusSnapshot } from './runner'

export interface LogcatDeviceOption {
  serial: string
  name: string
  detail: string
}

export interface LogcatSnapshotPayload {
  status: LogcatStatus
  entries: LogcatEntry[]
  devices: LogcatDeviceOption[]
  workspaceName: string | null
  variantName: string | null
}

export interface RunnerStatePayload {
  workspaceId: string | null
  workspaceName: string | null
  workspacePath: string | null
  branch: string | null
  isAndroidProject: boolean
  hasGradleWrapper: boolean
  hasLocalProperties: boolean
  sdk: ResolvedSdk
  modules: AndroidModule[]
  devices: AndroidDevice[]
  selectedModule: string | null
  selectedVariant: string | null
  selectedDeviceId: string | null
  run: RunStatusSnapshot
}

declare module 'orca' {
  interface PluginRequests {
    /** Fetch current workspace project info, devices, saved selection, and run state. */
    'runner.getState': {
      input?: { refreshDevices?: boolean; refreshProject?: boolean }
      output: RunnerStatePayload
    }
    /** Persist selected module, variant, or device for the active workspace. */
    'runner.select': {
      input: { module?: string; variant?: string; deviceId?: string }
      output: RunnerStatePayload
    }
    /** Start AS-style 4-step Build & Run asynchronously; progress arrives via `runner.state`. */
    'runner.run': {
      output: RunnerStatePayload
    }
    /** Stop active build/install/clean or force-stop running app on target device. */
    'runner.stop': {
      output: RunnerStatePayload
    }
    /** Assemble current module & variant (`gradlew assemble<Variant>`) without installing. */
    'runner.assemble': {
      output: RunnerStatePayload
    }
    /** Clean Gradle build outputs (`gradlew clean`) asynchronously; progress arrives via `runner.state`. */
    'runner.clean': {
      output: RunnerStatePayload
    }
    /** Write sdk.dir into current workspace's local.properties. */
    'runner.fixLocalProperties': {
      output: RunnerStatePayload
    }
    /** Open Android CLI device hub mirroring window for selected online device. */
    'runner.mirror': {
      output: { ok: boolean; message: string }
    }
    /** Clear build output log buffer. */
    'runner.clearLogs': {
      output: RunnerStatePayload
    }
    /** Open wide Android Logcat editor tab in the active workspace. */
    'runner.openLogcat': {
      output: { ok: boolean; message: string }
    }
    /** Attach a Logcat viewer and start streaming from the active or specified online device. */
    'logcat.attach': {
      input?: { deviceSerial?: string; refreshDevices?: boolean }
      output: LogcatSnapshotPayload
    }
    /** Keep the active Logcat stream alive while the tab stays open. */
    'logcat.heartbeat': {
      input?: { deviceSerial?: string }
      output: { ok: boolean; needsAttach: boolean; status: LogcatStatus }
    }
    /** Detach a Logcat viewer; stops adb logcat when no viewers remain. */
    'logcat.detach': {
      output: { ok: boolean }
    }
    /** Pause or resume Logcat ingestion. */
    'logcat.setPaused': {
      input: { paused: boolean }
      output: LogcatStatus
    }
    /** Clear buffered Logcat entries and optionally flush the device's logcat ring buffer. */
    'logcat.clear': {
      input?: { clearDeviceBuffer?: boolean }
      output: LogcatStatus
    }
  }

  interface PluginPanelEvents {
    /** Pushed to all open panels whenever project, devices, selection, or run progress changes. */
    'runner.state': RunnerStatePayload
    /** Batched live Logcat lines pushed to open Logcat views. */
    'logcat.batch': LogcatBatchPayload
    /** Status & online device list updates pushed to open Logcat views. */
    'logcat.status': {
      status: LogcatStatus
      devices: LogcatDeviceOption[]
      workspaceName: string | null
      variantName: string | null
    }
  }
}
