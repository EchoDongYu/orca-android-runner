import type { CrashBlock, LogcatEntry, LogcatLevel, LogcatStatus } from './logcat-parser'
import { extractCrashBlocks, parseLogcatLine } from './logcat-parser'
import type { LogcatDeviceOption } from './protocol'

const LEVEL_RANK: Record<LogcatLevel, number> = {
  V: 0,
  D: 1,
  I: 2,
  W: 3,
  E: 4,
  F: 5,
  S: 6
}

const MAX_RENDERED_ROWS = 1500
const MAX_LOCAL_ENTRIES = 3000
const VIEW_OPTIONS_STORAGE_KEY = 'logcatViewOptions'
const UI_STATE_STORAGE_KEY = 'logcatUiState'

interface LogcatUiState {
  scope: 'mine' | 'all'
  minLevel: LogcatLevel
  filterQuery: string
  followTail: boolean
  deviceSerial: string | null
}

const DEFAULT_UI_STATE: LogcatUiState = {
  scope: 'mine',
  minLevel: 'D',
  filterQuery: '',
  followTail: true,
  deviceSerial: null
}

interface LogcatViewOptions {
  showTime: boolean
  showLevel: boolean
  showTag: boolean
  showProcess: boolean
  showPackage: boolean
  softWrap: boolean
}

const DEFAULT_VIEW_OPTIONS: LogcatViewOptions = {
  showTime: true,
  showLevel: true,
  showTag: true,
  showProcess: true,
  showPackage: true,
  softWrap: true
}

interface ParsedFilter {
  includeTags: string[]
  excludeTags: string[]
  excludeTerms: string[]
  includeTerms: string[]
}

function parseSearchFilter(raw: string): ParsedFilter {
  const res: ParsedFilter = {
    includeTags: [],
    excludeTags: [],
    excludeTerms: [],
    includeTerms: []
  }
  const tokens = raw.trim().split(/\s+/).filter(Boolean)
  for (const tok of tokens) {
    const lower = tok.toLowerCase()
    if (lower.startsWith('-tag:') && lower.length > 5) {
      res.excludeTags.push(lower.slice(5))
    } else if (lower.startsWith('tag:') && lower.length > 4) {
      res.includeTags.push(lower.slice(4))
    } else if (lower.startsWith('-') && lower.length > 1) {
      res.excludeTerms.push(lower.slice(1))
    } else {
      res.includeTerms.push(lower)
    }
  }
  return res
}

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id)
  if (!node) throw new Error(`Missing element #${id}`)
  return node as T
}

const statusDot = el<HTMLSpanElement>('status-dot')
const deviceSelect = el<HTMLSelectElement>('device-select')
const btnRefresh = el<HTMLButtonElement>('btn-refresh')
const btnScopeMine = el<HTMLButtonElement>('scope-mine')
const btnScopeAll = el<HTMLButtonElement>('scope-all')
const levelSelect = el<HTMLSelectElement>('level-select')
const searchInput = el<HTMLInputElement>('search-input')
const btnClearSearch = el<HTMLButtonElement>('btn-clear-search')
const btnPause = el<HTMLButtonElement>('btn-pause')
const btnFollow = el<HTMLButtonElement>('btn-follow')
const btnModifyViews = el<HTMLButtonElement>('btn-modify-views')
const viewsPopover = el<HTMLDivElement>('views-popover')
const optTime = el<HTMLInputElement>('opt-time')
const optLevel = el<HTMLInputElement>('opt-level')
const optTag = el<HTMLInputElement>('opt-tag')
const optProcess = el<HTMLInputElement>('opt-process')
const optPackage = el<HTMLInputElement>('opt-package')
const optWrap = el<HTMLInputElement>('opt-wrap')
const btnClear = el<HTMLButtonElement>('btn-clear')
const btnCopyCrash = el<HTMLButtonElement>('btn-copy-crash')
const btnSave = el<HTMLButtonElement>('btn-save')
const btnReconnect = el<HTMLButtonElement>('btn-reconnect')
const viewport = el<HTMLElement>('viewport')
const logList = el<HTMLDivElement>('log-list')
const emptyState = el<HTMLDivElement>('empty-state')
const emptyTitle = el<HTMLDivElement>('empty-title')
const emptyDesc = el<HTMLDivElement>('empty-desc')
const statusText = el<HTMLSpanElement>('status-text')
const appBadge = el<HTMLSpanElement>('app-badge')
const crashNav = el<HTMLDivElement>('crash-nav')
const crashPill = el<HTMLButtonElement>('crash-pill')
const btnCrashPrev = el<HTMLButtonElement>('btn-crash-prev')
const btnCrashNext = el<HTMLButtonElement>('btn-crash-next')
const countText = el<HTMLSpanElement>('count-text')

let entries: LogcatEntry[] = []
let devices: LogcatDeviceOption[] = []
let status: LogcatStatus = {
  state: 'idle',
  deviceSerial: null,
  deviceName: null,
  appId: null,
  appPids: [],
  knownAppPids: [],
  error: null,
  bufferedCount: 0
}
let staticFileMode = false
let scope: 'mine' | 'all' = DEFAULT_UI_STATE.scope
let minLevel: LogcatLevel = DEFAULT_UI_STATE.minLevel
let filterQuery = DEFAULT_UI_STATE.filterQuery
let parsedFilter = parseSearchFilter('')
let followTail = DEFAULT_UI_STATE.followTail
let preferredDeviceSerial: string | null = DEFAULT_UI_STATE.deviceSerial
let saveUiStateTimer: ReturnType<typeof setTimeout> | null = null
let viewOptions: LogcatViewOptions = { ...DEFAULT_VIEW_OPTIONS }
let viewsPopoverOpen = false
let renderedCount = 0
let crashBlocks: CrashBlock[] = []
let activeCrashIdx = -1
let userPinnedCrashStartId: number | null = null
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let attachSeq = 0
let attachInFlight = false

function applyViewOptions(): void {
  optTime.checked = viewOptions.showTime
  optLevel.checked = viewOptions.showLevel
  optTag.checked = viewOptions.showTag
  optProcess.checked = viewOptions.showProcess
  optPackage.checked = viewOptions.showPackage
  optWrap.checked = viewOptions.softWrap

  logList.classList.toggle('hide-time', !viewOptions.showTime)
  logList.classList.toggle('hide-level', !viewOptions.showLevel)
  logList.classList.toggle('hide-tag', !viewOptions.showTag)
  logList.classList.toggle('hide-process', !viewOptions.showProcess)
  logList.classList.toggle('hide-package', !viewOptions.showPackage)
  viewport.classList.toggle('nowrap-lines', !viewOptions.softWrap)

  const cols: string[] = []
  if (viewOptions.showTime) cols.push('116px')
  if (viewOptions.showLevel) cols.push('22px')
  if (viewOptions.showProcess) cols.push('136px')
  if (viewOptions.showPackage) cols.push('144px')
  if (viewOptions.showTag) cols.push('140px')
  cols.push('minmax(0, 1fr)')
  logList.style.setProperty('--lc-cols', cols.join(' '))
}

function saveViewOptions(): void {
  void orca.storage
    .set(VIEW_OPTIONS_STORAGE_KEY, {
      showTime: viewOptions.showTime,
      showLevel: viewOptions.showLevel,
      showTag: viewOptions.showTag,
      showProcess: viewOptions.showProcess,
      showPackage: viewOptions.showPackage,
      softWrap: viewOptions.softWrap
    })
    .catch(() => {})
}

function saveUiStateNow(): void {
  if (staticFileMode) return
  if (saveUiStateTimer) {
    clearTimeout(saveUiStateTimer)
    saveUiStateTimer = null
  }
  void orca.storage
    .set(UI_STATE_STORAGE_KEY, {
      scope,
      minLevel,
      filterQuery,
      followTail,
      deviceSerial: preferredDeviceSerial
    })
    .catch(() => {})
}

function scheduleSaveUiState(): void {
  if (staticFileMode) return
  if (saveUiStateTimer) clearTimeout(saveUiStateTimer)
  saveUiStateTimer = setTimeout(() => {
    saveUiStateTimer = null
    saveUiStateNow()
  }, 180)
}

async function loadUiState(): Promise<void> {
  try {
    const raw = await orca.storage.get(UI_STATE_STORAGE_KEY)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>
      if (obj.scope === 'mine' || obj.scope === 'all') {
        scope = obj.scope
      }
      if (
        obj.minLevel === 'V' ||
        obj.minLevel === 'D' ||
        obj.minLevel === 'I' ||
        obj.minLevel === 'W' ||
        obj.minLevel === 'E'
      ) {
        minLevel = obj.minLevel
      }
      if (typeof obj.filterQuery === 'string') {
        filterQuery = obj.filterQuery
        parsedFilter = parseSearchFilter(filterQuery)
      }
      if (typeof obj.followTail === 'boolean') {
        followTail = obj.followTail
      }
      if (typeof obj.deviceSerial === 'string' && obj.deviceSerial.trim()) {
        preferredDeviceSerial = obj.deviceSerial.trim()
      }
    }
  } catch {
    // ignore
  }
  levelSelect.value = minLevel
  searchInput.value = filterQuery
}

async function loadViewOptions(): Promise<void> {
  try {
    const raw = await orca.storage.get(VIEW_OPTIONS_STORAGE_KEY)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const obj = raw as Record<string, unknown>
      viewOptions = {
        showTime: typeof obj.showTime === 'boolean' ? obj.showTime : DEFAULT_VIEW_OPTIONS.showTime,
        showLevel: typeof obj.showLevel === 'boolean' ? obj.showLevel : DEFAULT_VIEW_OPTIONS.showLevel,
        showTag: typeof obj.showTag === 'boolean' ? obj.showTag : DEFAULT_VIEW_OPTIONS.showTag,
        showProcess: typeof obj.showProcess === 'boolean' ? obj.showProcess : DEFAULT_VIEW_OPTIONS.showProcess,
        showPackage: typeof obj.showPackage === 'boolean' ? obj.showPackage : DEFAULT_VIEW_OPTIONS.showPackage,
        softWrap: typeof obj.softWrap === 'boolean' ? obj.softWrap : DEFAULT_VIEW_OPTIONS.softWrap
      }
    }
  } catch {
    // ignore
  }
  applyViewOptions()
}

function setViewsPopoverOpen(open: boolean): void {
  viewsPopoverOpen = open
  viewsPopover.classList.toggle('hidden', !open)
  btnModifyViews.classList.toggle('active', open)
  btnModifyViews.setAttribute('aria-expanded', open ? 'true' : 'false')
}

function matchesFilter(entry: LogcatEntry): boolean {
  if ((LEVEL_RANK[entry.level] ?? 0) < LEVEL_RANK[minLevel]) {
    return false
  }
  if (!staticFileMode && scope === 'mine' && status.appId) {
    const allowedPids = status.knownAppPids
    if (allowedPids.length === 0) return false
    if (!allowedPids.includes(entry.pid)) return false
  }

  const tagLower = entry.tag.toLowerCase()
  const msgLower = entry.message.toLowerCase()
  const procLower = (entry.processName ?? '').toLowerCase()
  const pkgLower = (entry.packageName ?? '').toLowerCase()

  for (const exTag of parsedFilter.excludeTags) {
    if (tagLower.includes(exTag)) return false
  }
  for (const inTag of parsedFilter.includeTags) {
    if (!tagLower.includes(inTag)) return false
  }
  for (const exTerm of parsedFilter.excludeTerms) {
    if (msgLower.includes(exTerm) || tagLower.includes(exTerm)) return false
  }
  for (const inTerm of parsedFilter.includeTerms) {
    if (
      !msgLower.includes(inTerm) &&
      !tagLower.includes(inTerm) &&
      !procLower.includes(inTerm) &&
      !pkgLower.includes(inTerm)
    ) {
      return false
    }
  }

  return true
}

function createRowElement(entry: LogcatEntry): HTMLDivElement {
  const row = document.createElement('div')
  row.className = `log-row lvl-${entry.level}${entry.isCrash ? ' is-crash' : ''}`
  row.dataset.id = String(entry.id)

  const timeEl = document.createElement('span')
  timeEl.className = 'col-time'
  timeEl.textContent = entry.timestamp || '--:--:--.---'

  const lvlEl = document.createElement('span')
  lvlEl.className = 'col-level'
  lvlEl.textContent = entry.level

  const procText = entry.processName || (entry.pid > 0 ? `pid:${entry.pid}` : '-')
  const procEl = document.createElement('span')
  procEl.className = 'col-process'
  procEl.textContent = procText
  procEl.title = entry.pid > 0 ? `${procText} (PID ${entry.pid})` : procText

  const pkgText = entry.packageName || '-'
  const pkgEl = document.createElement('span')
  pkgEl.className = 'col-package'
  pkgEl.textContent = pkgText
  pkgEl.title = pkgText

  const tagEl = document.createElement('span')
  tagEl.className = 'col-tag'
  tagEl.textContent = entry.tag
  tagEl.title = entry.tag

  const msgEl = document.createElement('span')
  msgEl.className = 'col-msg'
  msgEl.textContent = entry.message

  row.append(timeEl, lvlEl, procEl, pkgEl, tagEl, msgEl)
  return row
}

function scrollToBottom(): void {
  viewport.scrollTop = viewport.scrollHeight
}

function updateChrome(): void {
  statusDot.className = `status-dot state-${status.state}`
  statusDot.title = status.state

  // Device selector
  const prevVal = deviceSelect.value
  deviceSelect.innerHTML = ''
  if (staticFileMode) {
    const opt = document.createElement('option')
    opt.value = ''
    opt.textContent = 'Saved .logcat file'
    deviceSelect.appendChild(opt)
    deviceSelect.disabled = true
  } else if (devices.length === 0) {
    const opt = document.createElement('option')
    opt.value = ''
    opt.textContent = 'No online devices'
    deviceSelect.appendChild(opt)
    deviceSelect.disabled = true
  } else {
    deviceSelect.disabled = false
    for (const d of devices) {
      const opt = document.createElement('option')
      opt.value = d.serial
      opt.textContent = d.name
      deviceSelect.appendChild(opt)
    }
    const desired = status.deviceSerial ?? prevVal
    if (desired && devices.some((d) => d.serial === desired)) {
      deviceSelect.value = desired
    }
  }

  btnScopeMine.classList.toggle('active', scope === 'mine')
  btnScopeAll.classList.toggle('active', scope === 'all')
  btnPause.textContent = status.state === 'paused' ? 'Resume' : 'Pause'
  btnPause.classList.toggle('active', status.state === 'paused')
  btnFollow.classList.toggle('active', followTail)
  btnClearSearch.classList.toggle('hidden', filterQuery.length === 0)

  if (status.appId && !staticFileMode) {
    appBadge.classList.remove('hidden')
    const pidLabel = status.appPids.length > 0 ? `PID ${status.appPids.join(',')}` : 'not running'
    appBadge.textContent = `${status.appId} (${pidLabel})`
  } else {
    appBadge.classList.add('hidden')
  }

  if (staticFileMode) {
    statusText.textContent = 'Viewing saved log file'
  } else if (status.state === 'streaming') {
    statusText.textContent = `Streaming · ${status.deviceName ?? status.deviceSerial ?? 'device'}`
  } else if (status.state === 'paused') {
    statusText.textContent = `Paused · ${status.deviceName ?? status.deviceSerial ?? 'device'}`
  } else if (status.state === 'connecting') {
    statusText.textContent = 'Connecting to adb logcat...'
  } else if (status.state === 'error' || status.state === 'disconnected') {
    statusText.textContent = status.error || 'Disconnected'
  } else {
    statusText.textContent = 'Idle'
  }

  const hasCrash = crashBlocks.length > 0 && activeCrashIdx >= 0
  crashNav.classList.toggle('hidden', !hasCrash)
  if (hasCrash) {
    crashPill.textContent = `Crash ${activeCrashIdx + 1}/${crashBlocks.length}`
    const single = crashBlocks.length <= 1
    btnCrashPrev.disabled = single
    btnCrashNext.disabled = single
  }
  countText.textContent =
    renderedCount === entries.length
      ? `${entries.length} lines`
      : `${renderedCount} / ${entries.length} lines`

  // Empty state messaging
  if (renderedCount > 0) {
    emptyState.classList.add('hidden')
  } else {
    emptyState.classList.remove('hidden')
    const canReconnect =
      !staticFileMode &&
      (status.state === 'disconnected' || status.state === 'error' || status.state === 'idle')
    btnReconnect.classList.toggle('hidden', !canReconnect)

    if (staticFileMode) {
      emptyTitle.textContent = 'No matching log lines'
      emptyDesc.textContent = 'Adjust the level or search filter to see lines from this file.'
    } else if (status.state === 'error') {
      emptyTitle.textContent = 'Logcat connection error'
      emptyDesc.textContent =
        status.error || 'Failed to attach to adb logcat. Check Android SDK / ADB and click Reconnect.'
    } else if (status.state === 'disconnected') {
      if (devices.length === 0 && !status.deviceSerial) {
        emptyTitle.textContent = 'No online Android device'
        emptyDesc.textContent =
          status.error || 'Connect a device via USB/Wi-Fi or start an emulator in Android Runner, then click Reconnect.'
      } else {
        emptyTitle.textContent = 'Logcat stream disconnected'
        emptyDesc.textContent =
          status.error || 'The adb logcat stream stopped unexpectedly. Click Reconnect to resume.'
      }
    } else if (status.state === 'idle') {
      emptyTitle.textContent = 'Logcat stream idle'
      emptyDesc.textContent = 'Click Reconnect to resume live logcat streaming.'
    } else if (scope === 'mine' && status.appId && status.knownAppPids.length === 0) {
      emptyTitle.textContent = `Waiting for ${status.appId}`
      emptyDesc.textContent = 'Launch the app from Android Runner (or switch scope to All to inspect full device logs).'
    } else if (entries.length > 0) {
      emptyTitle.textContent = 'No matching log lines'
      emptyDesc.textContent = 'Try lowering the log level or clearing your search filter.'
    } else {
      emptyTitle.textContent = 'Listening for logs...'
      emptyDesc.textContent = 'New logcat entries will stream here automatically.'
    }
  }
}

function syncCrashBlocks(filteredVisible: readonly LogcatEntry[]): void {
  crashBlocks = extractCrashBlocks(filteredVisible)
  if (crashBlocks.length === 0) {
    activeCrashIdx = -1
    userPinnedCrashStartId = null
    return
  }
  if (userPinnedCrashStartId !== null) {
    const pinnedIdx = crashBlocks.findIndex((b) => b.startId === userPinnedCrashStartId)
    if (pinnedIdx >= 0) {
      activeCrashIdx = pinnedIdx
      return
    }
    userPinnedCrashStartId = null
  }
  activeCrashIdx = crashBlocks.length - 1
}

function highlightActiveCrash(scrollIntoView: boolean): void {
  for (const prev of logList.querySelectorAll('.is-active-crash')) {
    prev.classList.remove('is-active-crash')
  }
  const active = activeCrashIdx >= 0 ? crashBlocks[activeCrashIdx] : null
  if (!active) return

  let firstEl: Element | null = null
  for (const row of logList.querySelectorAll<HTMLElement>('.log-row.is-crash')) {
    const id = Number.parseInt(row.dataset.id ?? '', 10)
    if (id >= active.startId && id <= active.endId) {
      row.classList.add('is-active-crash')
      if (!firstEl) firstEl = row
    }
  }
  if (scrollIntoView && firstEl) {
    followTail = false
    firstEl.scrollIntoView({ block: 'center' })
  }
}

function jumpToCrashIndex(nextIdx: number): void {
  if (crashBlocks.length === 0) return
  const len = crashBlocks.length
  activeCrashIdx = ((nextIdx % len) + len) % len
  userPinnedCrashStartId = crashBlocks[activeCrashIdx].startId
  highlightActiveCrash(true)
  updateChrome()
}

function renderAll(): void {
  const matched: LogcatEntry[] = []
  for (const entry of entries) {
    if (matchesFilter(entry)) {
      matched.push(entry)
    }
  }
  renderedCount = matched.length
  const visibleSlice =
    matched.length > MAX_RENDERED_ROWS ? matched.slice(matched.length - MAX_RENDERED_ROWS) : matched
  syncCrashBlocks(visibleSlice)

  const frag = document.createDocumentFragment()
  for (const entry of visibleSlice) {
    frag.appendChild(createRowElement(entry))
  }
  logList.innerHTML = ''
  logList.appendChild(frag)
  if (userPinnedCrashStartId !== null) {
    highlightActiveCrash(false)
  }
  updateChrome()

  if (followTail) {
    scrollToBottom()
  }
}

function appendBatch(newEntries: LogcatEntry[]): void {
  if (newEntries.length === 0) return
  for (const entry of newEntries) {
    entries.push(entry)
  }
  if (entries.length > MAX_LOCAL_ENTRIES) {
    entries.splice(0, entries.length - MAX_LOCAL_ENTRIES)
  }

  const frag = document.createDocumentFragment()
  let appended = 0
  let sawCrash = false
  for (const entry of newEntries) {
    if (!matchesFilter(entry)) continue
    frag.appendChild(createRowElement(entry))
    appended += 1
    renderedCount += 1
    if (entry.isCrash) sawCrash = true
  }

  if (appended > 0) {
    logList.appendChild(frag)
    while (logList.childElementCount > MAX_RENDERED_ROWS && logList.firstElementChild) {
      logList.firstElementChild.remove()
    }
    if (sawCrash || crashBlocks.length > 0) {
      const matched = entries.filter(matchesFilter)
      const visibleSlice =
        matched.length > MAX_RENDERED_ROWS ? matched.slice(matched.length - MAX_RENDERED_ROWS) : matched
      syncCrashBlocks(visibleSlice)
      if (userPinnedCrashStartId !== null) {
        highlightActiveCrash(false)
      }
    }
  }

  updateChrome()
  if (followTail && appended > 0) {
    scrollToBottom()
  }
}

function loadStaticLogFile(text: string): void {
  staticFileMode = true
  scope = 'all'
  minLevel = 'V'
  levelSelect.value = 'V'
  entries = []
  let prev: LogcatEntry | null = null
  let id = 1
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseLogcatLine(line, id, prev)
    if (!parsed) continue
    id += 1
    prev = parsed
    entries.push(parsed)
  }
  status = {
    state: 'idle',
    deviceSerial: null,
    deviceName: null,
    appId: null,
    appPids: [],
    knownAppPids: [],
    error: null,
    bufferedCount: entries.length
  }
  renderAll()
}

async function attachLive(opts: { deviceSerial?: string; refreshDevices?: boolean } = {}): Promise<void> {
  staticFileMode = false
  const seq = ++attachSeq
  attachInFlight = true
  try {
    const reqInput: { deviceSerial?: string; refreshDevices?: boolean } = {}
    const requestedSerial = opts.deviceSerial ?? preferredDeviceSerial
    if (requestedSerial) {
      reqInput.deviceSerial = requestedSerial
    }
    if (typeof opts.refreshDevices === 'boolean') {
      reqInput.refreshDevices = opts.refreshDevices
    }
    const snap = await orca.plugin.request('logcat.attach', reqInput)
    if (seq !== attachSeq) return
    status = snap.status
    devices = snap.devices
    entries = snap.entries
    if (status.deviceSerial) {
      preferredDeviceSerial = status.deviceSerial
    }
    renderAll()
  } catch (err) {
    if (seq !== attachSeq) return
    status = {
      ...status,
      state: 'error',
      error: err instanceof Error ? err.message : String(err)
    }
    renderAll()
  } finally {
    if (seq === attachSeq) {
      attachInFlight = false
    }
  }
}

function sendHeartbeat(): void {
  if (staticFileMode) return
  const hbInput: { deviceSerial?: string } = {}
  if (preferredDeviceSerial) {
    hbInput.deviceSerial = preferredDeviceSerial
  }
  void orca.plugin
    .request('logcat.heartbeat', hbInput)
    .then((res) => {
      if (res?.needsAttach && !staticFileMode && !attachInFlight) {
        void attachLive({ refreshDevices: true })
      }
    })
    .catch(() => {})
}

function startHeartbeat(): void {
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  heartbeatTimer = setInterval(() => {
    sendHeartbeat()
  }, 8000)
}

function formatFilteredForExport(): string {
  return entries
    .filter(matchesFilter)
    .map((e) => `${e.timestamp ? `${e.timestamp} ` : ''}${e.pid} ${e.tid} ${e.level} ${e.tag}: ${e.message}`)
    .join('\n')
}

// Event bindings
deviceSelect.addEventListener('change', () => {
  if (deviceSelect.value) {
    preferredDeviceSerial = deviceSelect.value
    saveUiStateNow()
    void attachLive({ deviceSerial: deviceSelect.value })
  }
})

btnRefresh.addEventListener('click', () => {
  void attachLive({ deviceSerial: deviceSelect.value || undefined, refreshDevices: true })
})

btnReconnect.addEventListener('click', () => {
  void attachLive({ refreshDevices: true })
})

btnScopeMine.addEventListener('click', () => {
  if (scope === 'mine') return
  scope = 'mine'
  saveUiStateNow()
  renderAll()
})

btnScopeAll.addEventListener('click', () => {
  if (scope === 'all') return
  scope = 'all'
  saveUiStateNow()
  renderAll()
})

levelSelect.addEventListener('change', () => {
  minLevel = levelSelect.value as LogcatLevel
  saveUiStateNow()
  renderAll()
})

searchInput.addEventListener('input', () => {
  filterQuery = searchInput.value
  parsedFilter = parseSearchFilter(filterQuery)
  scheduleSaveUiState()
  renderAll()
})

btnClearSearch.addEventListener('click', () => {
  searchInput.value = ''
  filterQuery = ''
  parsedFilter = parseSearchFilter('')
  saveUiStateNow()
  renderAll()
  searchInput.focus()
})

btnPause.addEventListener('click', () => {
  if (staticFileMode) return
  const nextPaused = status.state !== 'paused'
  void orca.plugin.request('logcat.setPaused', { paused: nextPaused }).then((next) => {
    status = next
    updateChrome()
  })
})

btnFollow.addEventListener('click', () => {
  followTail = !followTail
  saveUiStateNow()
  updateChrome()
  if (followTail) scrollToBottom()
})

btnModifyViews.addEventListener('click', (ev) => {
  ev.stopPropagation()
  setViewsPopoverOpen(!viewsPopoverOpen)
})

viewsPopover.addEventListener('click', (ev) => {
  ev.stopPropagation()
})

document.addEventListener('click', () => {
  if (viewsPopoverOpen) setViewsPopoverOpen(false)
})

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && viewsPopoverOpen) {
    setViewsPopoverOpen(false)
  }
})

function bindViewOption(input: HTMLInputElement, key: keyof LogcatViewOptions): void {
  input.addEventListener('change', () => {
    viewOptions = { ...viewOptions, [key]: input.checked }
    applyViewOptions()
    saveViewOptions()
  })
}

bindViewOption(optTime, 'showTime')
bindViewOption(optLevel, 'showLevel')
bindViewOption(optTag, 'showTag')
bindViewOption(optProcess, 'showProcess')
bindViewOption(optPackage, 'showPackage')
bindViewOption(optWrap, 'softWrap')

btnClear.addEventListener('click', (ev) => {
  entries = []
  crashBlocks = []
  activeCrashIdx = -1
  userPinnedCrashStartId = null
  renderAll()
  if (!staticFileMode) {
    void orca.plugin.request('logcat.clear', { clearDeviceBuffer: ev.shiftKey }).then((next) => {
      status = next
      updateChrome()
    })
  }
})

btnCopyCrash.addEventListener('click', async () => {
  const active = activeCrashIdx >= 0 ? crashBlocks[activeCrashIdx] : null
  if (!active) return
  const block = active.text
  try {
    await navigator.clipboard.writeText(block)
  } catch {
    const ta = document.createElement('textarea')
    ta.value = block
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    ta.remove()
  }
  btnCopyCrash.textContent = 'Copied!'
  setTimeout(() => {
    btnCopyCrash.textContent = 'Copy'
  }, 1500)
})

crashPill.addEventListener('click', () => {
  if (activeCrashIdx < 0) return
  jumpToCrashIndex(activeCrashIdx)
})

btnCrashPrev.addEventListener('click', () => {
  if (crashBlocks.length <= 1) return
  jumpToCrashIndex(activeCrashIdx - 1)
})

btnCrashNext.addEventListener('click', () => {
  if (crashBlocks.length <= 1) return
  jumpToCrashIndex(activeCrashIdx + 1)
})

btnSave.addEventListener('click', async () => {
  if (!orca.files?.saveAs) return
  const content = formatFilteredForExport()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  await orca.files.saveAs({
    suggestedName: `logcat-${stamp}.logcat`,
    mimeType: 'text/plain',
    data: content
  })
})

viewport.addEventListener('scroll', () => {
  const distanceFromBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
  const atBottom = distanceFromBottom <= 24
  if (!atBottom && followTail) {
    followTail = false
    scheduleSaveUiState()
    updateChrome()
  } else if (atBottom && !followTail) {
    followTail = true
    scheduleSaveUiState()
    updateChrome()
  }
})

// Worker push listeners
orca.plugin.on('logcat.batch', (payload) => {
  if (staticFileMode) return
  const pidsChanged =
    payload.status.knownAppPids.length !== status.knownAppPids.length ||
    payload.status.appId !== status.appId
  status = payload.status
  if (pidsChanged && scope === 'mine') {
    for (const e of payload.entries) entries.push(e)
    if (entries.length > MAX_LOCAL_ENTRIES) {
      entries.splice(0, entries.length - MAX_LOCAL_ENTRIES)
    }
    renderAll()
  } else {
    appendBatch(payload.entries)
  }
})

orca.plugin.on('logcat.status', (payload) => {
  if (staticFileMode) return
  const prevApp = status.appId
  const prevKnownLen = status.knownAppPids.length
  const prevSerial = status.deviceSerial
  status = payload.status
  devices = payload.devices
  if (status.deviceSerial) {
    preferredDeviceSerial = status.deviceSerial
  }
  if (prevSerial && status.deviceSerial && status.deviceSerial !== prevSerial) {
    entries = []
    renderAll()
  } else if (scope === 'mine' && (status.appId !== prevApp || status.knownAppPids.length !== prevKnownLen)) {
    renderAll()
  } else {
    updateChrome()
  }
})

document.addEventListener('visibilitychange', () => {
  if (document.hidden || staticFileMode || attachInFlight) return
  if (status.state === 'idle' || status.state === 'disconnected' || status.state === 'error') {
    void attachLive({ refreshDevices: true })
  } else {
    sendHeartbeat()
  }
})

window.addEventListener('pagehide', () => {
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  if (saveUiStateTimer) saveUiStateNow()
  if (!staticFileMode) {
    void orca.plugin.request('logcat.detach').catch(() => {})
  }
})

async function boot(): Promise<void> {
  await Promise.all([loadViewOptions(), loadUiState()])
  let docText = ''
  if (orca.document) {
    try {
      const doc = await orca.document.get()
      if (doc.content.kind === 'text') {
        docText = doc.content.text
      }
      orca.document.onDidChange((next) => {
        if (next.content.kind === 'text' && next.content.text.trim().length > 0) {
          loadStaticLogFile(next.content.text)
        }
      })
    } catch {
      // ignore if opened outside editor context
    }
  }

  if (docText.trim().length > 0) {
    loadStaticLogFile(docText)
  } else {
    startHeartbeat()
    await attachLive({ refreshDevices: true })
  }
}

void boot()
