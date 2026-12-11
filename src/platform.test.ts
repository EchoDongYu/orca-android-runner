import { assert, test } from 'orca/testing'
import {
  buildGradleEnv,
  buildGradleSpawnSpec,
  defaultSdkCandidates,
  exeName,
  findAndroidCli,
  findOrcaCli,
  gradlewName,
  resolveJavaHome,
  type PlatformHost
} from './platform'

function createMockMacHost(opts: {
  files?: string[]
  dirs?: Record<string, string[]>
  env?: NodeJS.ProcessEnv
  executableFiles?: string[]
  javaHomeHelperOutput?: string | null
}): Partial<PlatformHost> {
  const fileSet = new Set(opts.files ?? [])
  const execSet = new Set(opts.executableFiles ?? [])
  const dirMap = opts.dirs ?? {}
  return {
    platform: 'darwin',
    homeDir: '/Users/dev',
    env: opts.env ?? { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    existsSync: (p) => fileSet.has(p),
    readdirSync: (p) => dirMap[p] ?? [],
    isExecutableSync: (p) => execSet.has(p),
    execSyncText: (file) => (file === '/usr/libexec/java_home' ? (opts.javaHomeHelperOutput ?? null) : null)
  }
}

test('macOS resolves Android Studio bundled JBR when GUI env lacks JAVA_HOME', () => {
  const jbrHome = '/Applications/Android Studio.app/Contents/jbr/Contents/Home'
  const host = createMockMacHost({
    files: [`${jbrHome}/bin/java`]
  })

  const res = resolveJavaHome('', host)
  assert.equal(res.javaHome, jbrHome)
  assert.equal(res.source, 'android-studio')
})

test('macOS resolves JetBrains Toolbox / Preview Android Studio JBR and falls back to java_home & Homebrew', () => {
  const previewJbr = '/Users/dev/Applications/Android Studio Preview.app/Contents/jbr/Contents/Home'
  const previewHost = createMockMacHost({
    dirs: { '/Users/dev/Applications': ['Android Studio Preview.app'] },
    files: [`${previewJbr}/bin/java`]
  })
  assert.deepEqual(resolveJavaHome('', previewHost), {
    javaHome: previewJbr,
    source: 'android-studio'
  })

  const helperJdk = '/Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home'
  const helperHost = createMockMacHost({
    files: [`${helperJdk}/bin/java`],
    javaHomeHelperOutput: helperJdk
  })
  assert.deepEqual(resolveJavaHome('', helperHost), {
    javaHome: helperJdk,
    source: 'system'
  })

  const brewJdk = '/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home'
  const brewHost = createMockMacHost({
    files: [`${brewJdk}/bin/java`],
    javaHomeHelperOutput: null
  })
  assert.deepEqual(resolveJavaHome('', brewHost), {
    javaHome: brewJdk,
    source: 'system'
  })

  const customJdk = '/Users/dev/jdks/custom-21'
  const settingHost = createMockMacHost({
    files: [`${customJdk}/bin/java`, `${brewJdk}/bin/java`]
  })
  assert.deepEqual(resolveJavaHome(customJdk, settingHost), {
    javaHome: customJdk,
    source: 'setting'
  })
})

test('macOS buildGradleEnv injects JAVA_HOME, ANDROID_HOME, and Homebrew PATH without duplicates', () => {
  const host = createMockMacHost({
    env: { PATH: '/usr/bin:/bin:/usr/local/bin' }
  })
  const jbrHome = '/Applications/Android Studio.app/Contents/jbr/Contents/Home'
  const sdkDir = '/Users/dev/Library/Android/sdk'

  const env = buildGradleEnv(sdkDir, jbrHome, host)
  assert.equal(env.JAVA_HOME, jbrHome)
  assert.equal(env.ANDROID_HOME, sdkDir)
  assert.equal(env.ANDROID_SDK_ROOT, sdkDir)
  assert.equal(
    env.PATH,
    `${jbrHome}/bin:${sdkDir}/platform-tools:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`
  )
})

test('macOS buildGradleSpawnSpec handles executable and non-executable gradlew safely', () => {
  const projectDir = '/Users/dev/Projects/MyApp'
  const wrapper = `${projectDir}/gradlew`

  const execSpec = buildGradleSpawnSpec(
    projectDir,
    [':app:assembleAlphaDebug'],
    createMockMacHost({ executableFiles: [wrapper] })
  )
  assert.deepEqual(execSpec, {
    file: wrapper,
    args: [':app:assembleAlphaDebug'],
    detached: true
  })

  const nonExecSpec = buildGradleSpawnSpec(
    projectDir,
    [':app:assembleAlphaDebug'],
    createMockMacHost({ executableFiles: [] })
  )
  assert.deepEqual(nonExecSpec, {
    file: '/bin/sh',
    args: [wrapper, ':app:assembleAlphaDebug'],
    detached: true
  })
})

test('macOS SDK, Android CLI, and Orca CLI discovery covers Apple Silicon and standard paths', () => {
  assert.equal(exeName('adb', 'darwin'), 'adb')
  assert.equal(gradlewName('darwin'), 'gradlew')
  assert.deepEqual(defaultSdkCandidates(createMockMacHost({})), ['/Users/dev/Library/Android/sdk'])

  assert.equal(
    findAndroidCli(createMockMacHost({ files: ['/opt/homebrew/bin/android'] })),
    '/opt/homebrew/bin/android'
  )
  assert.equal(
    findOrcaCli(createMockMacHost({ files: ['/opt/homebrew/bin/orca'] })),
    '/opt/homebrew/bin/orca'
  )
  assert.equal(
    findOrcaCli(createMockMacHost({ files: ['/Applications/Orca.app/Contents/Resources/bin/orca'] })),
    '/Applications/Orca.app/Contents/Resources/bin/orca'
  )
})
