import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { inspectAndroidProject, readLocalPropertiesSdkDir, writeLocalPropertiesSdkDir } from './android-project'
import * as main from './worker'

function createSampleAndroidRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-android-runner-test-'))
  fs.writeFileSync(path.join(dir, 'settings.gradle.kts'), 'include(":app")\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'gradlew.bat'), '@echo off\n', 'utf8')
  fs.mkdirSync(path.join(dir, 'app', 'src', 'main'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'app', 'build.gradle.kts'),
    `
plugins {
  alias(libs.plugins.android.application)
}
android {
  namespace = "com.example.demo"
  defaultConfig {
    applicationId = "com.example.demo"
  }
  flavorDimensions += "channel"
  productFlavors {
    create("alpha") {
      dimension = "channel"
      applicationId = "org.tm.test.alpha"
    }
    create("google") {
      dimension = "channel"
      applicationId = "com.example.prod"
    }
  }
  buildTypes {
    release {
      isMinifyEnabled = true
    }
  }
}
`,
    'utf8'
  )
  fs.writeFileSync(
    path.join(dir, 'app', 'src', 'main', 'AndroidManifest.xml'),
    `
<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application>
    <activity android:name=".MainActivity" android:exported="true">
      <intent-filter>
        <action android:name="android.intent.action.MAIN" />
        <category android:name="android.intent.category.LAUNCHER" />
      </intent-filter>
    </activity>
  </application>
</manifest>
`,
    'utf8'
  )
  return dir
}

test('parses flavors, variants, applicationId, and launcher activity', () => {
  const dir = createSampleAndroidRepo()
  try {
    const info = inspectAndroidProject(dir)
    assert.equal(info.isAndroidProject, true)
    assert.equal(info.modules.length, 1)
    const app = info.modules[0]
    assert.equal(app.gradlePath, ':app')
    assert.equal(app.launcherActivity, 'com.example.demo.MainActivity')
    assert.deepEqual(
      app.variants.map((v) => v.name),
      ['alphaDebug', 'googleDebug', 'alphaRelease', 'googleRelease']
    )
    assert.equal(app.variants[0].applicationId, 'org.tm.test.alpha')
    assert.equal(app.variants[0].assembleTask, ':app:assembleAlphaDebug')
    assert.equal(app.variants[1].applicationId, 'com.example.prod')

    writeLocalPropertiesSdkDir(dir, 'E:\\Android\\Sdk')
    assert.equal(readLocalPropertiesSdkDir(dir), 'E:\\Android\\Sdk')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('worker discovers focused Android workspace and persists variant selection', async () => {
  const dir = createSampleAndroidRepo()
  try {
    const host = mockHost({
      results: {
        'workspace.readContext': {
          workspaceId: 'ws-1',
          branch: 'main',
          displayName: 'DemoApp',
          terminals: []
        },
        'workspace.list': {
          workspaces: [
            {
              id: 'ws-1',
              kind: 'worktree',
              name: 'DemoApp',
              path: dir,
              branch: 'main',
              hostId: 'local'
            }
          ],
          truncated: false
        }
      }
    })

    const worker = await mountWorker(main, { host })
    const state = await worker.request('runner.getState', { refreshProject: true, refreshDevices: false })
    assert.equal(state.isAndroidProject, true)
    assert.equal(state.selectedModule, ':app')
    assert.equal(state.selectedVariant, 'alphaDebug')

    const updated = await worker.request('runner.select', { variant: 'googleRelease' })
    assert.equal(updated.selectedVariant, 'googleRelease')
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
