import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { inspectAndroidProject, readLocalPropertiesSdkDir, writeLocalPropertiesSdkDir } from './android-project'
import { locateBuiltApk } from './android-sdk'
import * as main from './worker'

function createSampleAndroidRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-android-runner-test-'))
  fs.writeFileSync(path.join(dir, 'settings.gradle.kts'), 'include(":app")\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'gradlew.bat'), '@echo off\necho BUILD SUCCESSFUL in 1s\nexit /b 0\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'gradlew'), '#!/bin/sh\necho "BUILD SUCCESSFUL in 1s"\nexit 0\n', {
    encoding: 'utf8',
    mode: 0o755
  })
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
      applicationId = "com.example.demo.alpha"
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
    assert.equal(app.variants[0].applicationId, 'com.example.demo.alpha')
    assert.equal(app.variants[0].assembleTask, ':app:assembleAlphaDebug')
    assert.equal(app.variants[1].applicationId, 'com.example.prod')

    writeLocalPropertiesSdkDir(dir, 'C:\\Android\\Sdk')
    assert.equal(readLocalPropertiesSdkDir(dir), 'C:\\Android\\Sdk')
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

    host.respond('editor.open', { opened: true })
    const logcatOpen = await worker.request('runner.openLogcat')
    assert.equal(logcatOpen.ok, true)
    assert.equal(fs.existsSync(path.join(dir, '.gradle', 'android.logcat')), true)
    assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId: 'ws-1', path: '.gradle/android.logcat' }])

    // Heartbeat on an idle/restarted worker must request re-attach so Logcat recovers after worker reap
    const hb = await worker.request('logcat.heartbeat', {})
    assert.equal(hb.ok, true)
    assert.equal(hb.needsAttach, true)
    assert.equal(hb.status.state, 'idle')

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('worker cleans project via Gradle wrapper and reports completion', async () => {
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
        },
        'notifications.show': { delivered: true }
      }
    })

    const worker = await mountWorker(main, { host })
    await worker.request('runner.getState', { refreshProject: true, refreshDevices: false })

    const started = await worker.request('runner.clean')
    assert.equal(started.run.phase, 'cleaning')

    // Wait for async gradle clean mock script to finish
    let latest = started
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50))
      latest = await worker.request('runner.getState', { refreshProject: false, refreshDevices: false })
      if (latest.run.phase !== 'cleaning') break
    }

    assert.equal(latest.run.phase, 'idle')
    assert.equal(latest.run.message, 'Project cleaned')
    assert.ok(latest.run.logs.some((l) => l.includes('[Clean] clean --console=plain')))
    assert.ok(latest.run.logs.some((l) => l.includes('BUILD SUCCESSFUL')))

    const assembling = await worker.request('runner.assemble')
    assert.equal(assembling.run.phase, 'assembling')

    let assembled = assembling
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50))
      assembled = await worker.request('runner.getState', { refreshProject: false, refreshDevices: false })
      if (assembled.run.phase !== 'assembling') break
    }

    assert.equal(assembled.run.phase, 'idle')
    assert.equal(assembled.run.message, 'Assembled alphaDebug')
    assert.ok(assembled.run.logs.some((l) => l.includes('[Assemble] :app:assembleAlphaDebug --console=plain')))
    assert.ok(assembled.run.logs.some((l) => l.includes('BUILD SUCCESSFUL')))

    // Verify command palette registrations work without throwing
    await worker.command('android-runner.clean')
    await worker.command('android-runner.stop')
    await worker.command('android-runner.assemble')
    await worker.command('android-runner.stop')
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('locateBuiltApk finds AGP IDE intermediate APKs, picks newest artifact, and matches ABI splits', () => {
  const dir = createSampleAndroidRepo()
  try {
    const variant = {
      name: 'alphaDebug',
      assembleTask: ':app:assembleAlphaDebug',
      apkSubdir: 'alpha/debug',
      applicationId: 'com.example.demo.alpha',
      buildType: 'debug',
      flavors: ['alpha']
    }

    const interDir = path.join(dir, 'app', 'build', 'intermediates', 'apk', 'alpha', 'debug')
    fs.mkdirSync(interDir, { recursive: true })
    fs.writeFileSync(path.join(interDir, 'app-alpha-arm64-v8a-debug.apk'), 'new-arm64', 'utf8')
    fs.writeFileSync(path.join(interDir, 'app-alpha-x86_64-debug.apk'), 'new-x86', 'utf8')
    fs.writeFileSync(
      path.join(interDir, 'output-metadata.json'),
      JSON.stringify({
        applicationId: 'com.example.demo.alpha',
        elements: [
          {
            outputFile: 'app-alpha-x86_64-debug.apk',
            filters: [{ filterType: 'ABI', value: 'x86_64' }]
          },
          {
            outputFile: 'app-alpha-arm64-v8a-debug.apk',
            filters: [{ filterType: 'ABI', value: 'arm64-v8a' }]
          }
        ]
      }),
      'utf8'
    )

    // Case 1: Only intermediates/apk exists (after Clean + IDE-injected build)
    const found = locateBuiltApk(dir, 'app', variant, {
      preferIdeIntermediate: true,
      targetAbi: 'arm64-v8a'
    })
    assert.ok(found)
    assert.equal(path.basename(found.apkPath), 'app-alpha-arm64-v8a-debug.apk')
    assert.equal(found.applicationId, 'com.example.demo.alpha')

    // Case 2: Older stale APK in outputs/apk should NOT beat newer intermediates/apk
    const outDir = path.join(dir, 'app', 'build', 'outputs', 'apk', 'alpha', 'debug')
    fs.mkdirSync(outDir, { recursive: true })
    const staleApk = path.join(outDir, 'app-alpha-debug.apk')
    fs.writeFileSync(staleApk, 'stale', 'utf8')
    const past = new Date(Date.now() - 60_000)
    fs.utimesSync(staleApk, past, past)

    const newest = locateBuiltApk(dir, 'app', variant, {
      preferIdeIntermediate: true,
      targetAbi: 'arm64-v8a'
    })
    assert.ok(newest)
    assert.ok(newest.apkPath.includes('intermediates'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
