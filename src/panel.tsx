import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  CodeView,
  EmptyState,
  Heading,
  IconButton,
  List,
  ListItem,
  on,
  plugin,
  read,
  Row,
  Select,
  set,
  Skeleton,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  update,
  type PanelContext
} from 'orca'
import type { AndroidDevice } from './android-sdk'
import type { RunnerStatePayload } from './protocol'
import type { RunPhase } from './runner'

const stateAtom = atom<RunnerStatePayload | null>(null)
const loadingAtom = atom<boolean>(true)
const noticeAtom = atom<string | null>(null)
const pickerOpenAtom = atom('pickerOpen', false, { persist: 'plugin' })
const deviceTabAtom = atom('deviceTab', 'devices', { persist: 'plugin' })
const logsOpenAtom = atom('logsOpen', false, { persist: 'plugin' })

const PHASE_META: Record<
  RunPhase,
  { label: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'; step?: number; progress?: number }
> = {
  idle: { label: 'Ready', tone: 'neutral' },
  booting: { label: 'Booting', tone: 'accent', step: 1, progress: 20 },
  building: { label: 'Building', tone: 'accent', step: 2, progress: 50 },
  installing: { label: 'Installing', tone: 'accent', step: 3, progress: 80 },
  launching: { label: 'Launching', tone: 'accent', step: 4, progress: 95 },
  assembling: { label: 'Assembling', tone: 'accent' },
  cleaning: { label: 'Cleaning', tone: 'accent' },
  running: { label: 'Running', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
  cancelled: { label: 'Stopped', tone: 'warning' }
}

function isBusyPhase(phase: RunPhase): boolean {
  return (
    phase === 'booting' ||
    phase === 'building' ||
    phase === 'installing' ||
    phase === 'launching' ||
    phase === 'assembling' ||
    phase === 'cleaning'
  )
}

function isErrorLogLine(line: string): boolean {
  return /^e:\s|^FAILURE:|^\[Error\]|\* What went wrong:|Compilation error/i.test(line)
}

async function refresh(opts: { refreshProject?: boolean; refreshDevices?: boolean } = {}): Promise<void> {
  set(loadingAtom, true)
  set(noticeAtom, null)
  try {
    const next = await plugin.request('runner.getState', opts)
    set(stateAtom, next)
    // Auto-select tab matching current selected device if present
    const active = next.devices.find((d) => d.id === next.selectedDeviceId)
    if (active) {
      set(deviceTabAtom, active.isEmulator ? 'emulators' : 'devices')
    }
  } catch (err) {
    set(noticeAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(loadingAtom, false)
  }
}

async function selectChange(patch: { module?: string; variant?: string; deviceId?: string }): Promise<void> {
  set(noticeAtom, null)
  try {
    const next = await plugin.request('runner.select', patch)
    set(stateAtom, next)
  } catch (err) {
    set(noticeAtom, err instanceof Error ? err.message : String(err))
  }
}

async function runApp(): Promise<void> {
  set(noticeAtom, null)
  set(pickerOpenAtom, false)
  try {
    const next = await plugin.request('runner.run')
    set(stateAtom, next)
  } catch (err) {
    set(noticeAtom, err instanceof Error ? err.message : String(err))
  }
}

async function stopApp(): Promise<void> {
  set(noticeAtom, null)
  try {
    const next = await plugin.request('runner.stop')
    set(stateAtom, next)
  } catch (err) {
    set(noticeAtom, err instanceof Error ? err.message : String(err))
  }
}

async function assembleProject(): Promise<void> {
  set(noticeAtom, null)
  try {
    const next = await plugin.request('runner.assemble')
    set(stateAtom, next)
  } catch (err) {
    set(noticeAtom, err instanceof Error ? err.message : String(err))
  }
}

async function cleanProject(): Promise<void> {
  set(noticeAtom, null)
  try {
    const next = await plugin.request('runner.clean')
    set(stateAtom, next)
  } catch (err) {
    set(noticeAtom, err instanceof Error ? err.message : String(err))
  }
}

async function fixLocalProperties(): Promise<void> {
  set(noticeAtom, null)
  try {
    const next = await plugin.request('runner.fixLocalProperties')
    set(stateAtom, next)
  } catch (err) {
    set(noticeAtom, err instanceof Error ? err.message : String(err))
  }
}

async function mirrorDevice(): Promise<void> {
  set(noticeAtom, null)
  try {
    const res = await plugin.request('runner.mirror')
    if (!res.ok) set(noticeAtom, res.message)
  } catch (err) {
    set(noticeAtom, err instanceof Error ? err.message : String(err))
  }
}

async function openLogcat(): Promise<void> {
  set(noticeAtom, null)
  try {
    const res = await plugin.request('runner.openLogcat')
    if (!res.ok) set(noticeAtom, res.message)
  } catch (err) {
    set(noticeAtom, err instanceof Error ? err.message : String(err))
  }
}

async function clearLogs(): Promise<void> {
  try {
    const next = await plugin.request('runner.clearLogs')
    set(stateAtom, next)
  } catch {
    // ignore
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('runner.state', (payload) => {
      set(stateAtom, payload)
      set(loadingAtom, false)
      if (payload.run.phase === 'failed') {
        set(logsOpenAtom, true)
      }
    })
  )
  ctx.subscriptions.push(
    on('workspace.changed', () => {
      void refresh({ refreshProject: true, refreshDevices: false })
    })
  )
  void refresh({ refreshProject: true, refreshDevices: true })
}

function DeviceList({
  label,
  items,
  selectedId,
  disabled
}: {
  label: string
  items: AndroidDevice[]
  selectedId: string | null
  disabled: boolean
}) {
  return (
    <List label={label}>
      {items.map((d) => (
        <ListItem
          key={d.id}
          title={d.name}
          description={d.detail}
          icon={d.isEmulator ? 'blocks' : 'activity'}
          current={d.id === selectedId}
          disabled={disabled}
          onPress={() => {
            void selectChange({ deviceId: d.id }).then(() => set(pickerOpenAtom, false))
          }}
        />
      ))}
    </List>
  )
}

export default function Panel() {
  const data = read(stateAtom)
  const loading = read(loadingAtom)
  const notice = read(noticeAtom)
  const pickerOpen = read(pickerOpenAtom)
  const deviceTab = read(deviceTabAtom)
  const logsOpen = read(logsOpenAtom)

  if (!data && loading) {
    return <Skeleton lines={5} label="Loading Android Runner" />
  }

  if (!data || !data.workspacePath) {
    return (
      <EmptyState
        icon="folder"
        title="No Workspace Focused"
        description="Open an Android project workspace in Orca to build and run."
      />
    )
  }

  if (!data.isAndroidProject) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={2}>{data.workspaceName || 'Workspace'}</Heading>
          <IconButton
            icon="refresh"
            label="Rescan workspace"
            tooltip="Rescan Android project"
            variant="ghost"
            size="sm"
            onPress={() => void refresh({ refreshProject: true, refreshDevices: true })}
          />
        </Row>
        <EmptyState
          icon="blocks"
          title="Not an Android Project"
          description="No Android application module (com.android.application) was detected in this workspace."
        />
      </Stack>
    )
  }

  const activeModule = data.modules.find((m) => m.gradlePath === data.selectedModule) ?? data.modules[0]
  const activeVariant =
    activeModule?.variants.find((v) => v.name === data.selectedVariant) ?? activeModule?.variants[0] ?? null
  const activeDevice = data.devices.find((d) => d.id === data.selectedDeviceId) ?? null
  const phase = PHASE_META[data.run.phase]
  const busy = isBusyPhase(data.run.phase)
  const assembling = data.run.phase === 'assembling'
  const cleaning = data.run.phase === 'cleaning'
  const running = data.run.phase === 'running'
  const runBusy = busy && !cleaning && !assembling
  const live = busy || running

  const physicalDevices = data.devices.filter((d) => !d.isEmulator)
  const emulators = data.devices.filter((d) => d.isEmulator)
  const onlinePhysical = physicalDevices.filter((d) => d.online).length
  const onlineEmulators = emulators.filter((d) => d.online).length

  const chipState = !activeDevice
    ? ''
    : activeDevice.online
      ? activeDevice.apiLevel
        ? `API ${activeDevice.apiLevel}`
        : 'online'
      : 'AVD'
  const chipLabel = activeDevice
    ? `${activeDevice.name}${chipState ? ` · ${chipState}` : ''} ${pickerOpen ? '▴' : '▾'}`
    : `Select device ${pickerOpen ? '▴' : '▾'}`

  const durationText =
    data.run.durationMs !== null ? `${(data.run.durationMs / 1000).toFixed(1)}s` : null

  const moduleOptions = data.modules.map((m) => ({ value: m.gradlePath, label: m.gradlePath }))
  const variantOptions = (activeModule?.variants ?? []).map((v) => ({
    value: v.name,
    label: v.name
  }))

  return (
    <Box height="100%" gap="md">
      {/* Compact Hero Launch Bar (mobile-launchpad aesthetic) */}
      <Box
        shrink={false}
        border={live || data.run.phase === 'failed' ? phase.tone : true}
        radius="lg"
        padding="md"
        background="card"
        gap="sm"
      >
        <Row justify="between" align="center" gap="sm">
          <Row gap="xs" align="center">
            <Heading level={1}>{data.workspaceName || 'Android App'}</Heading>
            {activeVariant && <Badge tone="neutral">{activeVariant.name}</Badge>}
          </Row>
          <Badge tone={phase.tone}>{phase.label}</Badge>
        </Row>

        {/* Device Chip + Primary Actions */}
        <Box direction="row" gap="xs" align="center">
          <Box grow>
            <Stack align="stretch">
              <Button
                icon={activeDevice?.isEmulator ? 'blocks' : 'activity'}
                variant="outline"
                tooltip={activeDevice ? `${activeDevice.name} · ${activeDevice.detail}` : 'Choose target device'}
                onPress={() => update(pickerOpenAtom, (v) => !v)}
              >
                {chipLabel}
              </Button>
            </Stack>
          </Box>

          {running || runBusy ? (
            <IconButton
              icon="refresh"
              label="Rerun"
              tooltip={runBusy ? 'Building & running...' : 'Rerun (Rebuild & Install)'}
              variant="solid"
              tone="accent"
              disabled={busy || !activeVariant || !activeDevice || !data.sdk.adbPath}
              onPress={() => void runApp()}
            />
          ) : (
            <Button
              icon="play"
              variant="solid"
              tone="accent"
              disabled={busy || !activeVariant || !activeDevice || !data.sdk.adbPath}
              tooltip="Build & Run"
              onPress={() => void runApp()}
            >
              Run
            </Button>
          )}

          {live && (
            <IconButton
              icon="stop"
              label="Stop"
              tooltip={
                cleaning
                  ? 'Cancel clean'
                  : assembling
                    ? 'Cancel assemble'
                    : runBusy
                      ? 'Cancel build'
                      : 'Force-stop app'
              }
              variant="solid"
              tone="danger"
              onPress={() => void stopApp()}
            />
          )}

          {activeDevice && (
            <IconButton
              icon="open-external"
              label="Open in Orca Mobile Emulator"
              tooltip={
                activeDevice.online
                  ? 'Show live screen in Orca Mobile Emulator pane'
                  : 'Boot AVD inside Orca Mobile Emulator pane'
              }
              variant="ghost"
              disabled={busy}
              onPress={() => void mirrorDevice()}
            />
          )}
        </Box>

        {/* Single-line Live Status or Compact Metadata */}
        {busy ? (
          <Box direction="row" gap="xs" align="center">
            <Spinner label={data.run.message} labelHidden />
            <Box grow>
              <Text size="xs" muted truncate>
                {phase.step ? `Step ${phase.step}/4 · ` : ''}
                {data.run.message}
              </Text>
            </Box>
            {phase.progress !== undefined && (
              <Box shrink={false}>
                <Text size="xs" muted>
                  {phase.progress}%
                </Text>
              </Box>
            )}
          </Box>
        ) : (
          <Box direction="row" gap="xs" align="center">
            <Box grow>
              <Text size="xs" muted truncate>
                {data.branch ? `⎇ ${data.branch}` : ''}
                {activeVariant ? ` · ${activeVariant.applicationId}` : ''}
              </Text>
            </Box>
            {durationText && (
              <Box shrink={false}>
                <Text size="xs" muted>
                  {data.run.message === 'Project cleaned'
                    ? `Cleaned · ${durationText}`
                    : data.run.message.startsWith('Assembled ')
                      ? `${data.run.message} · ${durationText}`
                      : `${durationText}${data.run.installMethod ? ` · ${data.run.installMethod}` : ''}`}
                </Text>
              </Box>
            )}
          </Box>
        )}

        {/* Card Footer: Build Actions */}
        <Row gap="xs" align="center" wrap>
          <Button
            size="sm"
            variant="outline"
            icon="hammer"
            tooltip={
              !data.hasGradleWrapper
                ? 'Gradle wrapper (gradlew) not found in this workspace'
                : activeVariant
                  ? `Run ${activeVariant.assembleTask} to compile & build APK`
                  : 'Select a build variant first'
            }
            disabled={busy || !data.hasGradleWrapper || !activeVariant}
            onPress={() => void assembleProject()}
          >
            Assemble Project
          </Button>
          <Button
            size="sm"
            variant="outline"
            icon="delete"
            tooltip={
              data.hasGradleWrapper
                ? 'Run Gradle clean to remove build outputs'
                : 'Gradle wrapper (gradlew) not found in this workspace'
            }
            disabled={busy || !data.hasGradleWrapper}
            onPress={() => void cleanProject()}
          >
            Clean Project
          </Button>
          <Button
            size="sm"
            variant="outline"
            icon="terminal"
            tooltip="Open wide Android Logcat pane in workspace"
            onPress={() => void openLogcat()}
          >
            Logcat
          </Button>
        </Row>
      </Box>

      {/* Inline Callouts for SDK / local.properties / Notices */}
      {!data.sdk.adbPath && (
        <Callout tone="danger" title="Android SDK Not Found" icon="error">
          <Text size="xs">
            Could not locate adb. Set Android SDK Path in Android Runner settings.
          </Text>
        </Callout>
      )}

      {data.sdk.sdkDir && !data.hasLocalProperties && (
        <Callout tone="warning" title="Missing local.properties" icon="warning">
          <Stack gap="xs">
            <Text size="xs">This worktree has no sdk.dir configured for Gradle.</Text>
            <Button size="sm" variant="outline" icon="wrench" onPress={() => void fixLocalProperties()}>
              Write sdk.dir ({data.sdk.sdkDir})
            </Button>
          </Stack>
        </Callout>
      )}

      {notice && (
        <Callout tone="danger" title="Error" icon="error">
          <Text size="xs">{notice}</Text>
        </Callout>
      )}

      {data.run.phase === 'failed' && data.run.errorSummary && (
        <Callout
          tone="danger"
          title={
            data.run.message.toLowerCase().includes('clean')
              ? 'Clean Failed'
              : data.run.message.toLowerCase().includes('assemble')
                ? 'Assemble Failed'
                : 'Build Failed'
          }
          icon="error"
        >
          <CodeView code={data.run.errorSummary} label="Build error" wrap maxHeight="sm" />
        </Callout>
      )}

      {/* Flat Variant & Module Picker (no Card wrapper) */}
      <Box shrink={false} gap="sm">
        {data.modules.length > 1 && (
          <Select
            label="Module"
            value={data.selectedModule ?? ''}
            options={moduleOptions}
            disabled={busy}
            onChange={(val) => void selectChange({ module: val })}
          />
        )}

        <Row gap="xs" align="end">
          <Box grow>
            <Stack align="stretch">
              <Select
                label="Build Variant"
                value={data.selectedVariant ?? ''}
                options={variantOptions}
                placeholder="No variants found"
                disabled={busy || variantOptions.length === 0}
                onChange={(val) => void selectChange({ variant: val })}
              />
            </Stack>
          </Box>
          <IconButton
            icon="refresh"
            label="Refresh project and devices"
            tooltip="Refresh variants & devices"
            variant="ghost"
            disabled={loading}
            onPress={() => void refresh({ refreshProject: true, refreshDevices: true })}
          />
        </Row>
      </Box>

      {/* Collapsible Device Picker (toggled by Hero Device Chip) */}
      {(pickerOpen || !activeDevice) && (
        <Box shrink={false} gap="xs">
          <Row justify="between" align="center">
            <Heading level={3}>Target Device</Heading>
            <IconButton
              icon="refresh"
              label="Refresh devices"
              tooltip="Refresh connected devices & AVDs"
              variant="ghost"
              size="xs"
              disabled={loading}
              onPress={() => void refresh({ refreshProject: false, refreshDevices: true })}
            />
          </Row>
          <Tabs
            label="Device Type"
            value={deviceTab}
            onChange={(val) => set(deviceTabAtom, val)}
          >
            <Tab value="devices" label={`Devices · ${onlinePhysical}/${physicalDevices.length}`}>
              {physicalDevices.length > 0 ? (
                <DeviceList
                  label="Physical Devices"
                  items={physicalDevices}
                  selectedId={data.selectedDeviceId}
                  disabled={busy}
                />
              ) : (
                <EmptyState
                  icon="activity"
                  title="No physical devices"
                  description="Connect an Android phone via USB (USB debugging on) or Wireless debugging."
                />
              )}
            </Tab>
            <Tab value="emulators" label={`Emulators · ${onlineEmulators}/${emulators.length}`}>
              {emulators.length > 0 ? (
                <DeviceList
                  label="Emulators"
                  items={emulators}
                  selectedId={data.selectedDeviceId}
                  disabled={busy}
                />
              ) : (
                <EmptyState
                  icon="blocks"
                  title="No AVDs found"
                  description="Create an Android Virtual Device in Android Studio or via `android emulator create`."
                />
              )}
            </Tab>
          </Tabs>
        </Box>
      )}

      {/* Build Output: fills remaining panel height with internal vertical scroll */}
      {data.run.logs.length > 0 && (
        <Box grow={logsOpen} shrink={logsOpen} minHeight={0} gap="xs">
          <Box shrink={false}>
            <Row justify="between" align="center" gap="xs">
              <Button
                size="xs"
                variant="ghost"
                icon={logsOpen ? 'collapse' : 'expand'}
                onPress={() => update(logsOpenAtom, (v) => !v)}
              >
                {`Build Output · ${data.run.logs.length} lines`}
              </Button>
              {logsOpen && (
                <Button size="xs" variant="ghost" icon="delete" onPress={() => void clearLogs()}>
                  Clear Output
                </Button>
              )}
            </Row>
          </Box>
          {logsOpen && (
            <Box grow minHeight={0} scroll="y" border radius="md" background="muted" padding="sm">
              <Stack gap="none">
                {data.run.logs.slice(-160).map((line, idx) => {
                  const err = isErrorLogLine(line)
                  return (
                    <Text key={idx} size="xs" muted={!err} tone={err ? 'danger' : 'neutral'}>
                      {line}
                    </Text>
                  )
                })}
              </Stack>
            </Box>
          )}
        </Box>
      )}
    </Box>
  )
}
