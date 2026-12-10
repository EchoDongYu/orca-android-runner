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

test('renders Android Runner controls and triggers run', async () => {
  let runCalled = false
  const host = mockHost({
    requests: {
      'runner.getState': () => mockState,
      'runner.run': () => {
        runCalled = true
        return {
          ...mockState,
          run: {
            ...mockState.run,
            phase: 'building',
            message: 'Building alphaDebug...',
            logs: ['[Build] :app:assembleAlphaDebug']
          }
        }
      }
    }
  })

  const view = await mount(panel, { host })
  assert.equal(view.find({ text: 'WWTH36_App' })?.text, 'WWTH36_App')
  await view.press({ text: 'Run' })
  assert.equal(runCalled, true)
  assert.equal(view.find({ text: 'Building' })?.text, 'Building')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
