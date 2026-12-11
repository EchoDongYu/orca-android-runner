# Android Runner for Orca

An Android Studio-style right-sidebar plugin for [Orca](https://www.onorca.dev) — switch Build Variants, pick physical devices or AVDs, **Build & Run** with target-ABI optimization and Delta Install, **Assemble Project**, **Clean Project**, and attach devices straight into Orca's built-in **Mobile Emulator** pane.

## Features

- **Android Studio-Style 4-Step Run Pipeline**
  1. **Auto-boot AVD** (or attach online USB / Wi-Fi devices) inside Orca's Mobile Emulator pane.
  2. **Fast Targeted Gradle Build** — runs `assemble<Variant>` and injects `-Pandroid.injected.build.api` & `-Pandroid.injected.build.abi` for the target device.
  3. **Delta Install** — uses Google's Android CLI (`android install --use-delta-install`) when available, with automatic fallback to `adb install -r -t`.
  4. **Exact Activity Launch** — resolves the final APK & `applicationId` from AGP's `output-metadata.json` and launches your main Activity.
- **Dynamic Project & Variant Detection** — statically parses `settings.gradle(.kts)`, `build.gradle(.kts)` (`flavorDimensions`, `productFlavors`, `buildTypes`, `applicationId` / `applicationIdSuffix`), and `AndroidManifest.xml` in milliseconds.
- **Per-Workspace Memory** — automatically follows `workspace.changed` across multiple Android repos/worktrees and remembers the last selected module, variant, and device for each workspace.
- **Assemble Project & Clean Project** — compile APKs without a device (`gradlew :<module>:assemble<Variant>`) or wipe build outputs (`gradlew clean`) right from the top card, with live log streaming and instant cancellation via **Stop**.
- **Worktree `local.properties` Helper** — detects missing `local.properties` in fresh Git worktrees and writes `sdk.dir` in one click.
- **Wide-Pane Android Logcat** — opens in Orca's main workspace pane (splittable side-by-side or below your emulator & terminals), auto-tracks the active app's PID across restarts and crashes (`Mine` / `All`), supports level & `tag:`/`-tag:` live filtering, **View Options** (Timestamp, Log Level, Tag, Process Name, Package Name, Soft Wrap), **Copy Crash**, and `.logcat` export.
- **Orca Mobile Emulator Integration** — attach connected physical devices or boot offline AVDs directly inside Orca's native Mobile Emulator pane.

## Installation

### From Orca Plugins Marketplace

Search for **Android Runner** in Orca **Settings → Plugins**, or install via CLI:

```sh
orca plugin install EchoDongYu/orca-android-runner
```

> Because this plugin runs local Gradle, ADB, and emulator commands (`trusted-worker`), Orca will ask you to review and approve its permissions before enabling it.

## Commands

Available from Orca's Command Palette:

- `Android Runner: Build & Run`
- `Android Runner: Stop`
- `Android Runner: Assemble Project`
- `Android Runner: Clean Project`
- `Android Runner: Open Logcat`

## Settings

Configure under **Settings → Plugins → Android Runner**:

| Setting | Default | Description |
| --- | --- | --- |
| **Android SDK Path** | Auto-detect | Optional override for the Android SDK root (otherwise auto-detected from `local.properties`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, or standard OS paths). |
| **Java Home (JDK / JBR Path)** | Auto-detect | Optional override for `JAVA_HOME` used by Gradle (otherwise auto-detected from `JAVA_HOME`, Android Studio's bundled JBR, `/usr/libexec/java_home`, or installed JDKs). |
| **Prefer Delta Install (Android CLI)** | `true` | Uses `android install --use-delta-install` when Google's `android` CLI is installed, falling back to `adb install -r -t`. |
| **Inject Target Device ABI & API** | `true` | Passes `-Pandroid.injected.build.api` and `-Pandroid.injected.build.abi` to Gradle for faster incremental builds. |
| **Auto-attach to Orca Mobile Emulator** | `true` | Automatically attaches the target device or boots the selected AVD inside Orca's Mobile Emulator pane on Run. |

## Permissions (`capabilities`)

- `workspace:read` — read the active workspace path/branch and refresh when switching workspaces.
- `workspace:write` — open the wide Android Logcat editor tab inside the active workspace.
- `storage:own` — persist per-workspace module, variant, and device selections.
- `settings:own` — read plugin settings configured in Orca Settings.
- `notifications:show` — notify when a run, assemble, or clean succeeds or fails.

## Requirements

- Orca `>= 1.4.259`
- Android SDK (`platform-tools` / `adb`, and optionally `emulator`)
- Project with Gradle Wrapper (`gradlew` / `gradlew.bat`)
- Optional: Google [Android CLI](https://developer.android.com/tools/android-cli) (`android`) for Delta Install

## Development

```sh
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin dev watch .
```

## License

[MIT](./LICENSE) © EchoDongYu
