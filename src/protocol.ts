import type { AndroidModule } from './android-project'
import type { AndroidDevice, ResolvedSdk } from './android-sdk'
import type { RunStatusSnapshot } from './runner'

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
    /** Stop active build/install or force-stop running app on target device. */
    'runner.stop': {
      output: RunnerStatePayload
    }
    /** Force-stop and relaunch app without rebuilding. */
    'runner.restart': {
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
  }

  interface PluginPanelEvents {
    /** Pushed to all open panels whenever project, devices, selection, or run progress changes. */
    'runner.state': RunnerStatePayload
  }
}
