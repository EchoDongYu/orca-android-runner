import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { RunnerStatePayload } from './protocol'

const mockState: RunnerStatePayload = {
  workspaceId: 'ws-1',
  workspaceName: 'DemoAndroidApp',
  workspacePath: '/workspace/DemoAndroidApp',
  branch: 'main',
  isAndroidProject: true,
  hasGradleWrapper: true,
  hasLocalProperties: true,
  sdk: {
    sdkDir: '/sdk/android',
    adbPath: '/sdk/android/platform-tools/adb',
    emulatorPath: '/sdk/android/emulator/emulator',
    androidCliPath: '/usr/local/bin/android',
    source: 'local.properties'
  },
  modules: [
    {
      gradlePath: ':app',
      dirName: 'app',
      namespace: 'com.example.demo',
      defaultApplicationId: 'com.example.demo',
      launcherActivity: 'com.example.demo.MainActivity',
      variants: [
        {
          name: 'alphaDebug',
          assembleTask: ':app:assembleAlphaDebug',
          apkSubdir: 'alpha/debug',
          applicationId: 'com.example.demo.alpha',
          buildType: 'debug',
          flavors: ['alpha']
        },
        {
          name: 'googleDebug',
          assembleTask: ':app:assembleGoogleDebug',
          apkSubdir: 'google/debug',
          applicationId: 'com.example.demo.prod',
          buildType: 'debug',
          flavors: ['google']
        }
      ]
    }
  ],
  devices: [
    {
      id: 'emulator-5554',
      serial: 'emulator-5554',
      name: 'Pixel_9 (emulator-5554)',
      detail: 'Android 15 · API 35 · x86_64',
      online: true,
      isEmulator: true,
      avdName: 'Pixel_9',
      apiLevel: 35,
      abi: 'x86_64'
    }
  ],
  selectedModule: ':app',
  selectedVariant: 'alphaDebug',
  selectedDeviceId: 'emulator-5554',
  run: {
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
}

test('renders Android Runner solid AS buttons and card footer assemble/clean actions', async () => {
  let runCalls = 0
  let stopCalls = 0
  let assembleCalls = 0
  let cleanCalls = 0
  let logcatCalls = 0
  const host = mockHost({
    requests: {
      'runner.getState': () => mockState,
      'runner.run': () => {
        runCalls += 1
        return {
          ...mockState,
          run: {
            ...mockState.run,
            phase: 'building',
            message: 'Building alphaDebug...',
            logs: ['[Build] :app:assembleAlphaDebug']
          }
        }
      },
      'runner.stop': () => {
        stopCalls += 1
        return {
          ...mockState,
          run: {
            ...mockState.run,
            phase: 'cancelled',
            message: 'Cancelled'
          }
        }
      },
      'runner.assemble': () => {
        assembleCalls += 1
        return {
          ...mockState,
          run: {
            ...mockState.run,
            phase: 'assembling',
            message: 'Assembling alphaDebug...',
            logs: ['[Assemble] :app:assembleAlphaDebug --console=plain']
          }
        }
      },
      'runner.clean': () => {
        cleanCalls += 1
        return {
          ...mockState,
          run: {
            ...mockState.run,
            phase: 'cleaning',
            message: 'Cleaning build outputs...',
            logs: ['[Clean] clean --console=plain']
          }
        }
      },
      'runner.openLogcat': () => {
        logcatCalls += 1
        return { ok: true, message: 'Opened Android Logcat.' }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.equal(view.find({ text: 'DemoAndroidApp' })?.text, 'DemoAndroidApp')
  const assembleBtn = view.find({ text: 'Assemble Project' })
  const cleanBtn = view.find({ text: 'Clean Project' })
  const logcatBtn = view.find({ text: 'Logcat' })
  assert.equal(assembleBtn?.props.icon, 'hammer')
  assert.equal(cleanBtn?.props.icon, 'delete')
  assert.equal(logcatBtn?.props.icon, 'terminal')

  await view.press({ text: 'Logcat' })
  assert.equal(logcatCalls, 1)

  await view.press({ text: 'Run' })
  assert.equal(runCalls, 1)
  assert.equal(view.find({ text: 'Building' })?.text, 'Building')

  // Simulate running state pushed by worker
  await view.post('runner.state', {
    ...mockState,
    run: {
      ...mockState.run,
      phase: 'running',
      message: 'Running alphaDebug on Pixel_9 (emulator-5554)',
      durationMs: 3200,
      installMethod: 'delta'
    }
  })
  assert.equal(view.find({ text: 'Running' })?.text, 'Running')
  const rerunBtn = view.find({ label: 'Rerun' })
  const stopBtn = view.find({ label: 'Stop' })
  assert.equal(rerunBtn?.props.variant, 'solid')
  assert.equal(rerunBtn?.props.tone, 'accent')
  assert.equal(stopBtn?.props.variant, 'solid')
  assert.equal(stopBtn?.props.tone, 'danger')
  assert.equal(view.find({ label: 'Restart App' }), null)

  await view.press({ label: 'Rerun' })
  assert.equal(runCalls, 2)

  await view.press({ label: 'Stop' })
  assert.equal(stopCalls, 1)
  assert.equal(view.find({ text: 'Stopped' })?.text, 'Stopped')

  await view.press({ text: 'Assemble Project' })
  assert.equal(assembleCalls, 1)
  assert.equal(view.find({ text: 'Assembling' })?.text, 'Assembling')

  await view.press({ label: 'Stop' })
  assert.equal(stopCalls, 2)

  await view.press({ text: 'Clean Project' })
  assert.equal(cleanCalls, 1)
  assert.equal(view.find({ text: 'Cleaning' })?.text, 'Cleaning')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
