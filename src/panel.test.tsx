import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { RunnerStatePayload } from './protocol'

const mockState: RunnerStatePayload = {
  workspaceId: 'ws-1',
  workspaceName: 'WWTH36_App',
  workspacePath: 'E:/Workspace/AndroidStudioProjects/WWTH36_App',
  branch: 'main',
  isAndroidProject: true,
  hasGradleWrapper: true,
  hasLocalProperties: true,
  sdk: {
    sdkDir: 'E:\\Android\\Sdk',
    adbPath: 'E:\\Android\\Sdk\\platform-tools\\adb.exe',
    emulatorPath: 'E:\\Android\\Sdk\\emulator\\emulator.exe',
    androidCliPath: 'C:\\Users\\zhouj\\AppData\\AndroidCLI\\android.exe',
    source: 'local.properties'
  },
  modules: [
    {
      gradlePath: ':app',
      dirName: 'app',
      namespace: 'com.murphy.jellyfish',
      defaultApplicationId: 'com.murphy.jellyfish',
      launcherActivity: 'com.murphy.jellyfish.MainActivity',
      variants: [
        {
          name: 'alphaDebug',
          assembleTask: ':app:assembleAlphaDebug',
          apkSubdir: 'alpha/debug',
          applicationId: 'org.tm.test.beta',
          buildType: 'debug',
          flavors: ['alpha']
        },
        {
          name: 'googleDebug',
          assembleTask: ':app:assembleGoogleDebug',
          apkSubdir: 'google/debug',
          applicationId: 'com.thunman.capital',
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
      name: 'Pixel_10 (emulator-5554)',
      detail: 'Android 16 · API 36 · x86_64',
      online: true,
      isEmulator: true,
      avdName: 'Pixel_10',
      apiLevel: 36,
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
      }
    }
  })

  const view = await mount(panel, { host })
  assert.equal(view.find({ text: 'WWTH36_App' })?.text, 'WWTH36_App')
  const assembleBtn = view.find({ text: 'Assemble Project' })
  const cleanBtn = view.find({ text: 'Clean Project' })
  assert.equal(assembleBtn?.props.icon, 'hammer')
  assert.equal(cleanBtn?.props.icon, 'delete')

  await view.press({ text: 'Run' })
  assert.equal(runCalls, 1)
  assert.equal(view.find({ text: 'Building' })?.text, 'Building')

  // Simulate running state pushed by worker
  await view.post('runner.state', {
    ...mockState,
    run: {
      ...mockState.run,
      phase: 'running',
      message: 'Running alphaDebug on Pixel_10 (emulator-5554)',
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
