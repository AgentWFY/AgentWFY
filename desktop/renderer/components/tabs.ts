import type { TabData, TabState, TabViewEvent } from '../ipc-types/index.js'
import { SystemConfigKeys } from '#shared/system-config/keys.js'
import { parseBrowserBarMode, type BrowserBarMode } from '#shared/page/url-utils.js'
import { dispatch, listen } from '../events.js'
import type { TlBrowserBar } from './browser_bar.js'

const PIN_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z"/></svg>`
const SPINNER_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><circle cx="12" cy="12" r="9" stroke-opacity="0.25"/><path d="M21 12a9 9 0 0 0-9-9"/></svg>`
const PLUS_SVG = `<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M8 3v10M3 8h10"/></svg>`
const LOADING_INDICATOR_DELAY_MS = 120
const IS_MAC = navigator.platform.includes('Mac')

function formatTarget(tab: TabData): string {
  const target = tab.target || ''
  if (tab.type === 'url') {
    try {
      const u = new URL(target)
      const host = u.host.replace(/^www\./, '')
      const path = u.pathname === '/' ? '' : u.pathname
      const search = u.search || ''
      return host + path + search
    } catch {
      return target
    }
  }
  return target
}

function isHeadless(tab: TabData): boolean {
  return tab.headless === true
}

export class TlTabs extends HTMLElement {
  tabs: TabData[] = []
  selectedTabId: string | null = null

  private dragFromIndex: number | null = null
  private dragOverIndex: number | null = null
  private containerEl!: HTMLDivElement
  tabBarEl!: HTMLDivElement
  private addTabWrapEl!: HTMLDivElement
  private browserBarEl!: TlBrowserBar
  private panelContainerEl!: HTMLDivElement
  private emptyStateEl!: HTMLDivElement
  private viewMap: Map<string, HTMLElement> = new Map()
  private panelMap: Map<string, HTMLDivElement> = new Map()
  private tabItemMap: Map<string, HTMLDivElement> = new Map()
  private loadingTabIds: Set<string> = new Set()
  private pendingLoadingTimers: Map<string, number> = new Map()

  private styleEl!: HTMLStyleElement
  private unsubscribeStateChanged: (() => void) | null = null
  private unsubscribeViewEvent: (() => void) | null = null
  private unsubscribeSettingChanged: (() => void) | null = null
  private eventUnsubs: Array<() => void> = []
  private lastDispatchedSelectedTabId: string | null = null
  private showTabSource: boolean | null = null
  private browserBarMode: BrowserBarMode = 'full'
  private configLoadSeq = 0

  connectedCallback() {
    this.style.display = 'block'
    this.style.width = '100%'
    this.style.height = '100%'
    this.style.minHeight = '0'
    this.style.minWidth = '0'

    this.styleEl = document.createElement('style')
    this.styleEl.textContent = this.getStyles()
    this.appendChild(this.styleEl)

    this.containerEl = document.createElement('div')
    this.containerEl.className = 'tabs-container'

    this.tabBarEl = document.createElement('div')
    this.tabBarEl.className = 'tab-bar'

    this.addTabWrapEl = document.createElement('div')
    this.addTabWrapEl.className = 'tab-add-wrap'
    const addBtn = document.createElement('button')
    addBtn.type = 'button'
    addBtn.className = 'tab-add-btn'
    addBtn.title = `Open tab (${IS_MAC ? '⌘L' : 'Ctrl+L'})`
    addBtn.setAttribute('aria-label', 'Open tab')
    addBtn.innerHTML = PLUS_SVG
    addBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      void window.ipc?.commandPalette.show({ screen: 'open-tab', params: { root: true } })
    })
    this.addTabWrapEl.appendChild(addBtn)
    this.tabBarEl.appendChild(this.addTabWrapEl)

    this.browserBarEl = document.createElement('awfy-browser-bar') as TlBrowserBar

    this.panelContainerEl = document.createElement('div')
    this.panelContainerEl.className = 'tab-panel-container'

    this.emptyStateEl = document.createElement('div')
    this.emptyStateEl.className = 'empty-state'
    this.emptyStateEl.textContent = 'No open tabs'

    this.containerEl.appendChild(this.tabBarEl)
    this.containerEl.appendChild(this.browserBarEl)
    this.containerEl.appendChild(this.panelContainerEl)
    this.containerEl.appendChild(this.emptyStateEl)
    this.appendChild(this.containerEl)

    // Subscribe to tab state pushes from main process
    const ipc = window.ipc
    if (ipc) {
      this.unsubscribeStateChanged = ipc.tabs.onStateChanged((state: TabState) => {
        this.applyState(state)
      })

      this.unsubscribeViewEvent = ipc.tabs.onViewEvent((detail: TabViewEvent) => {
        if (!detail || !detail.tabId) return
        if (detail.type === 'did-start-loading') {
          this.markTabLoading(detail.tabId)
        } else if (detail.type === 'did-stop-loading') {
          this.clearTabLoading(detail.tabId)
        } else if (detail.type === 'did-fail-load' && detail.errorCode !== -3) {
          this.clearTabLoading(detail.tabId)
        }
        this.browserBarEl.handleViewEvent(detail)
      })

      // Fetch initial state
      ipc.tabs.getTabState().then((state: TabState) => {
        this.applyState(state)
      }).catch(err => console.error('[tabs] getTabState failed:', err))
    }

    // Load tab-source & browser-bar config flags and react to changes from anywhere.
    // Three triggers: IPC settingChanged (global config writes),
    // config-db-changed (agent-DB config writes), agent-switched (DB swap).
    void this.loadConfig()
    this.eventUnsubs.push(
      listen('config-db-changed', this.onConfigDbChanged),
      listen('agent-switched', this.onAgentSwitched),
      listen('focus-url-bar', this.onFocusUrlBar),
      listen('open-find-bar', this.onOpenFindBar),
    )
    if (ipc) {
      this.unsubscribeSettingChanged = ipc.onSettingChanged(({ key }) => {
        if (key !== SystemConfigKeys.showTabSource && key !== SystemConfigKeys.browserBar) return
        void this.loadConfig()
      })
    }

    this.render()
  }

  disconnectedCallback() {
    if (this.unsubscribeStateChanged) {
      this.unsubscribeStateChanged()
      this.unsubscribeStateChanged = null
    }
    if (this.unsubscribeViewEvent) {
      this.unsubscribeViewEvent()
      this.unsubscribeViewEvent = null
    }
    if (this.unsubscribeSettingChanged) {
      this.unsubscribeSettingChanged()
      this.unsubscribeSettingChanged = null
    }
    for (const off of this.eventUnsubs) off()
    this.eventUnsubs.length = 0
    this.clearAllLoadingState()
    this.tabItemMap.clear()
    document.documentElement.classList.remove('tabs-show-source', 'has-browser-bar')
    this.showTabSource = null
  }

  private onFocusUrlBar = () => {
    this.browserBarEl?.focusUrlInput()
  }

  private onOpenFindBar = () => {
    this.browserBarEl?.openFindBar()
  }

  private onConfigDbChanged = ({ key }: { key?: string }) => {
    if (key && key !== SystemConfigKeys.showTabSource && key !== SystemConfigKeys.browserBar) return
    void this.loadConfig()
  }

  private onAgentSwitched = () => {
    void this.loadConfig()
  }

  private async loadConfig() {
    const ipc = window.ipc
    if (!ipc) return
    const seq = ++this.configLoadSeq
    try {
      const [showSourceVal, browserBarVal] = await Promise.all([
        ipc.getSetting(SystemConfigKeys.showTabSource),
        ipc.getSetting(SystemConfigKeys.browserBar),
      ])
      if (seq !== this.configLoadSeq) return

      const v = String(showSourceVal ?? '').toLowerCase()
      const nextShowSource = v === '' ? true : !(v === 'false' || v === '0' || v === 'no')
      if (nextShowSource !== this.showTabSource) {
        this.showTabSource = nextShowSource
        document.documentElement.classList.toggle('tabs-show-source', nextShowSource)
      }

      const nextBrowserBarMode = parseBrowserBarMode(browserBarVal)
      if (nextBrowserBarMode !== this.browserBarMode) {
        this.browserBarMode = nextBrowserBarMode
        this.syncBrowserBar()
      }
    } catch {
      // ignore
    }
  }

  private syncBrowserBar() {
    if (!this.browserBarEl) return
    const selected = this.tabs.find((t) => t.id === this.selectedTabId && !isHeadless(t)) ?? null
    this.browserBarEl.setState(selected, this.browserBarMode)
    document.documentElement.classList.toggle('has-browser-bar', this.browserBarEl.isToolbarVisible())
  }

  private markTabLoading(tabId: string) {
    if (this.loadingTabIds.has(tabId) || this.pendingLoadingTimers.has(tabId)) return
    const timer = window.setTimeout(() => {
      this.pendingLoadingTimers.delete(tabId)
      if (!this.tabs.some(t => t.id === tabId)) return
      this.loadingTabIds.add(tabId)
      this.tabItemMap.get(tabId)?.classList.add('loading')
    }, LOADING_INDICATOR_DELAY_MS)
    this.pendingLoadingTimers.set(tabId, timer)
  }

  private clearTabLoading(tabId: string) {
    const timer = this.pendingLoadingTimers.get(tabId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.pendingLoadingTimers.delete(tabId)
    }
    if (this.loadingTabIds.delete(tabId)) {
      this.tabItemMap.get(tabId)?.classList.remove('loading')
    }
  }

  private clearAllLoadingState() {
    for (const timer of this.pendingLoadingTimers.values()) {
      clearTimeout(timer)
    }
    this.pendingLoadingTimers.clear()
    this.loadingTabIds.clear()
  }

  private applyState(state: TabState) {
    this.tabs = state.tabs
    this.selectedTabId = state.selectedTabId

    const nextTabIds = new Set(state.tabs.map(t => t.id))
    for (const id of [...this.pendingLoadingTimers.keys()]) {
      if (!nextTabIds.has(id)) this.clearTabLoading(id)
    }
    for (const id of [...this.loadingTabIds]) {
      if (!nextTabIds.has(id)) this.clearTabLoading(id)
    }
    for (const tab of state.tabs) {
      if (tab.loading) {
        this.markTabLoading(tab.id)
      } else {
        this.clearTabLoading(tab.id)
      }
    }

    this.render()
    if (this.selectedTabId !== this.lastDispatchedSelectedTabId) {
      this.lastDispatchedSelectedTabId = this.selectedTabId
      this.dispatchTabSelected()
    }
  }

  private dispatchTabSelected() {
    const tab = this.tabs.find(t => t.id === this.selectedTabId) || null
    dispatch('tab-selected', { tab })
  }

  private visibleTabs(): TabData[] {
    return this.tabs.filter(t => !isHeadless(t))
  }

  /** Build the inner DOM of a tab item. Pinned tabs render only the pin icon. */
  private buildTabItemBody(tabItem: HTMLDivElement, tab: TabData) {
    if (tab.pinned) {
      const pin = document.createElement('span')
      pin.className = 'tab-pin-icon'
      pin.innerHTML = PIN_ICON_SVG
      tabItem.appendChild(pin)

      const spinner = document.createElement('span')
      spinner.className = 'tab-pin-spinner'
      spinner.setAttribute('aria-hidden', 'true')
      spinner.innerHTML = SPINNER_SVG
      tabItem.appendChild(spinner)
      return
    }

    const row = document.createElement('div')
    row.className = 'tab-row'

    const title = document.createElement('span')
    title.className = 'tab-title'
    title.textContent = tab.title
    row.appendChild(title)

    const status = document.createElement('span')
    status.className = 'tab-status'

    const dot = document.createElement('span')
    dot.className = 'tab-status-dot'
    status.appendChild(dot)

    const spinner = document.createElement('span')
    spinner.className = 'tab-status-spinner'
    spinner.setAttribute('aria-hidden', 'true')
    spinner.innerHTML = SPINNER_SVG
    status.appendChild(spinner)

    const close = document.createElement('span')
    close.className = 'tab-close'
    close.textContent = '\u00d7'
    close.addEventListener('click', (e) => {
      e.stopPropagation()
      window.ipc?.pages.closePage({ pageId: tab.id })
      void window.ipc?.focus.page()
    })
    status.appendChild(close)

    row.appendChild(status)
    tabItem.appendChild(row)

    const target = document.createElement('span')
    target.className = 'tab-target'
    target.textContent = formatTarget(tab)
    tabItem.appendChild(target)
  }

  private render() {
    if (!this.containerEl) return

    const visible = this.visibleTabs()
    const hasVisibleTabs = visible.length > 0
    this.panelContainerEl.style.display = hasVisibleTabs ? 'flex' : 'none'
    this.emptyStateEl.style.display = hasVisibleTabs ? 'none' : 'flex'

    const oldTabItems = this.tabBarEl.querySelectorAll('.tab-item, .pinned-separator')
    oldTabItems.forEach(el => el.remove())
    this.tabItemMap.clear()

    if (hasVisibleTabs) {
      const tabBar = this.tabBarEl

      visible.forEach((tab) => {
        const tabItem = document.createElement('div')
        tabItem.className = 'tab-item'
        if (tab.id === this.selectedTabId) tabItem.classList.add('active')
        if (tab.pinned) tabItem.classList.add('pinned')
        if (tab.viewChanged) tabItem.classList.add('changed')
        if (this.loadingTabIds.has(tab.id)) tabItem.classList.add('loading')
        tabItem.draggable = true

        // Drag handlers — use index within all tabs for reorder
        const realIndex = this.tabs.indexOf(tab)
        tabItem.addEventListener('dragstart', (e) => {
          this.dragFromIndex = realIndex
          if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'move'
            e.dataTransfer.setData('text/plain', String(realIndex))
          }
          tabItem.classList.add('dragging')
        })

        tabItem.addEventListener('dragover', (e) => {
          e.preventDefault()
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'

          const fromPinned = this.dragFromIndex !== null && this.tabs[this.dragFromIndex]?.pinned === true
          const toPinned = tab.pinned
          if (this.dragFromIndex !== null && fromPinned !== toPinned) {
            e.dataTransfer!.dropEffect = 'none'
            return
          }

          tabBar.querySelectorAll('.drag-over-left, .drag-over-right').forEach(el => {
            el.classList.remove('drag-over-left', 'drag-over-right')
          })
          if (this.dragFromIndex !== null && this.dragFromIndex !== realIndex) {
            if (this.dragFromIndex > realIndex) {
              tabItem.classList.add('drag-over-left')
            } else {
              tabItem.classList.add('drag-over-right')
            }
          }
          this.dragOverIndex = realIndex
        })

        tabItem.addEventListener('dragleave', () => {
          tabItem.classList.remove('drag-over-left', 'drag-over-right')
          if (this.dragOverIndex === realIndex) this.dragOverIndex = null
        })

        tabItem.addEventListener('drop', (e) => {
          e.preventDefault()
          if (this.dragFromIndex !== null && this.dragFromIndex !== realIndex) {
            window.ipc?.tabs.reorderTabs(this.dragFromIndex, realIndex)
          }
          this.dragFromIndex = null
          this.dragOverIndex = null
        })

        tabItem.addEventListener('dragend', () => {
          this.dragFromIndex = null
          this.dragOverIndex = null
          tabBar.querySelectorAll('.dragging, .drag-over-left, .drag-over-right').forEach(el => {
            el.classList.remove('dragging', 'drag-over-left', 'drag-over-right')
          })
        })

        // Clicking the tab bar is pointing at the page, so it gets the
        // keyboard — not the tab bar the click happened to land on.
        tabItem.addEventListener('click', () => {
          window.ipc?.tabs.selectTab(tab.id)
          void window.ipc?.focus.page()
        })
        tabItem.addEventListener('auxclick', (e) => {
          if (e.button === 1 && !tab.pinned) {
            window.ipc?.pages.closePage({ pageId: tab.id })
            void window.ipc?.focus.page()
          }
        })

        // Context menu for pin/unpin (main process handles the action)
        tabItem.addEventListener('contextmenu', (e) => {
          e.preventDefault()
          void this.showTabContextMenu(e, tab)
        })

        this.buildTabItemBody(tabItem, tab)
        this.tabItemMap.set(tab.id, tabItem)

        tabBar.insertBefore(tabItem, this.addTabWrapEl)
      })
    }

    const activeIds = new Set(visible.map((tab) => tab.id))

    // Clean up panels/views for removed tabs BEFORE reordering, so stale
    // DOM children don't cause unnecessary insertBefore moves that trigger
    // awfy-tab-view disconnect/connect lifecycle (which reloads the view).
    for (const [id, panel] of this.panelMap) {
      if (!activeIds.has(id)) {
        panel.remove()
        this.panelMap.delete(id)
      }
    }
    for (const [id, el] of this.viewMap) {
      if (!activeIds.has(id)) {
        el.remove()
        this.viewMap.delete(id)
      }
    }

    // Sync browser bar before toggling panel display so <awfy-tab-view>
    // measures against the final layout immediately when shown.
    this.syncBrowserBar()

    visible.forEach((tab, index) => {
      let panel = this.panelMap.get(tab.id)
      if (!panel) {
        panel = document.createElement('div')
        panel.className = 'tab-panel'
        this.panelMap.set(tab.id, panel)
      }
      panel.style.display = tab.id === this.selectedTabId ? '' : 'none'

      // All tab types use <awfy-tab-view> with different attributes
      let viewEl = this.viewMap.get(tab.id)
      if (!viewEl) {
        viewEl = document.createElement('awfy-tab-view')
        viewEl.setAttribute('tab-id', tab.id)
        viewEl.setAttribute('tab-type', tab.type)
        if (tab.type === 'view') {
          viewEl.setAttribute('view-name', String(tab.target))
          viewEl.setAttribute('view-updated-at', tab.viewUpdatedAt == null ? '' : String(tab.viewUpdatedAt))
        } else if (tab.type === 'file') {
          viewEl.setAttribute('view-path', String(tab.target))
        } else if (tab.type === 'url') {
          viewEl.setAttribute('view-url', String(tab.target))
        }
        if (tab.params) {
          viewEl.setAttribute('view-params', JSON.stringify(tab.params))
        }
        const tabViewEl1 = viewEl as HTMLElement & { viewChanged?: boolean }
        tabViewEl1.viewChanged = tab.viewChanged
        this.viewMap.set(tab.id, viewEl)
      }

      // Sync attributes for view & url tabs
      if (tab.type === 'view') {
        const targetStr = String(tab.target)
        if (viewEl.getAttribute('view-name') !== targetStr) {
          viewEl.setAttribute('view-name', targetStr)
        }
        const updatedAtStr = tab.viewUpdatedAt == null ? '' : String(tab.viewUpdatedAt)
        if (viewEl.getAttribute('view-updated-at') !== updatedAtStr) {
          viewEl.setAttribute('view-updated-at', updatedAtStr)
        }
      } else if (tab.type === 'url') {
        const targetStr = String(tab.target)
        if (viewEl.getAttribute('view-url') !== targetStr) {
          viewEl.setAttribute('view-url', targetStr)
        }
      }

      const tabViewEl2 = viewEl as HTMLElement & { viewChanged?: boolean }
      tabViewEl2.viewChanged = tab.viewChanged
      if (panel.firstElementChild !== viewEl || panel.childElementCount !== 1) {
        panel.replaceChildren(viewEl)
      }

      const panelAtIndex = this.panelContainerEl.children[index]
      if (panelAtIndex !== panel) {
        this.panelContainerEl.insertBefore(panel, panelAtIndex || null)
      }
    })
  }

  private async showTabContextMenu(e: MouseEvent, tab: TabData) {
    const ipc = window.ipc
    if (!ipc) return

    // Main process shows the menu and executes the action directly
    await ipc.tabs.showContextMenu({
      x: e.clientX,
      y: e.clientY,
      tabId: tab.id,
    }).catch(() => null)
  }

  private getStyles(): string {
    const isWindows = navigator.platform.includes('Win')
    return `
      .tabs-container {
        display: flex;
        flex-direction: column;
        overflow: hidden;
        height: 100%;
        min-height: 0;
        min-width: 0;
      }
      .tab-bar {
        display: flex;
        overflow-x: auto;
        flex-shrink: 0;
        align-self: stretch;
        align-items: stretch;
        padding: 0;
        gap: 0;
        -webkit-app-region: drag;
        ${isWindows ? 'padding-right: 138px;' : ''}
      }
      .tab-bar::-webkit-scrollbar { display: none; }

      /* Compact (single-line) is the default — flat segments with dividers */
      .tab-item {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        align-self: stretch;
        padding: 0 12px;
        cursor: pointer;
        color: var(--color-text2);
        font-size: 12px;
        white-space: nowrap;
        max-width: 220px;
        flex-shrink: 0;
        border-right: 1px solid var(--color-divider);
        position: relative;
        transition: color var(--transition-fast), background var(--transition-fast);
        -webkit-app-region: no-drag;
        background: transparent;
      }
      .tab-item:first-child {
        border-left: 1px solid var(--color-divider);
      }
      .tab-item.pinned {
        max-width: none;
        width: 28px;
        padding: 0;
      }
      .tab-item:hover {
        color: var(--color-text3);
        background: var(--color-item-hover);
      }
      .tab-item.dragging { opacity: 0.4; }
      .tab-item.drag-over-left { box-shadow: inset 2px 0 0 var(--color-accent); }
      .tab-item.drag-over-right { box-shadow: inset -2px 0 0 var(--color-accent); }
      .tab-item.active {
        color: var(--color-text4);
        background: var(--color-bg1);
        font-weight: 500;
      }
      :root.has-browser-bar .tab-item.active {
        z-index: 1;
      }

      /* Whisper-minimal '+' button immediately after the last tab; sticky on overflow */
      .tab-add-wrap {
        position: sticky;
        right: ${isWindows ? '138px' : '0'};
        z-index: 2;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        padding: 0 4px;
        margin-bottom: 1px;
        background: var(--color-bg3);
      }
      .tab-add-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 22px;
        height: 22px;
        padding: 0;
        border: none;
        border-radius: var(--radius-sm);
        background: transparent;
        color: var(--color-text2);
        opacity: 0.62;
        cursor: pointer;
        -webkit-app-region: no-drag;
        transition: opacity var(--transition-fast), color var(--transition-fast), background var(--transition-fast);
      }
      .tab-add-btn:hover {
        opacity: 1;
        color: var(--color-text4);
        background: var(--color-item-hover);
      }
      .tab-add-btn:active {
        background: var(--color-item-active);
      }
      .tab-add-btn svg {
        display: block;
      }

      .tab-row {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        flex: 1 1 auto;
      }
      .tab-title {
        flex: 1 1 auto;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      /* Status slot — close ×, loading spinner, OR changed dot, mutually exclusive */
      .tab-status {
        position: relative;
        flex: 0 0 14px;
        width: 14px;
        height: 14px;
        display: grid;
        place-items: center;
        margin-right: -4px;
      }
      .tab-status-dot {
        position: absolute;
        inset: 0;
        margin: auto;
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: var(--color-accent);
        opacity: 0;
        pointer-events: none;
        transition: opacity var(--transition-fast);
      }
      .tab-status-spinner {
        position: absolute;
        inset: 0;
        display: grid;
        place-items: center;
        color: var(--color-accent);
        opacity: 0;
        pointer-events: none;
        transition: opacity var(--transition-fast);
      }
      .tab-status-spinner svg,
      .tab-pin-spinner svg {
        display: block;
        animation: tab-spinner-spin 0.8s linear infinite;
        animation-play-state: paused;
      }
      .tab-item.loading .tab-status-spinner svg,
      .tab-item.loading .tab-pin-spinner svg {
        animation-play-state: running;
      }
      @keyframes tab-spinner-spin {
        to { transform: rotate(360deg); }
      }
      .tab-close {
        position: relative;
        display: grid;
        place-items: center;
        width: 14px;
        height: 14px;
        border-radius: var(--radius-sm);
        font-size: 14px;
        line-height: 1;
        color: var(--color-text2);
        opacity: 0;
        cursor: pointer;
        transition: opacity var(--transition-fast), background var(--transition-fast);
      }
      .tab-close:hover {
        background: var(--color-item-hover);
        color: var(--color-text4);
        opacity: 1;
      }

      /* Status priority: hover > loading > changed > active-without-changes > nothing */
      .tab-item.loading:not(:hover) .tab-status-spinner { opacity: 1; }
      .tab-item.changed:not(.loading):not(:hover) .tab-status-dot { opacity: 1; }
      .tab-item.active:not(.loading):not(.changed):not(:hover) .tab-close { opacity: 0.8; }
      .tab-item:hover .tab-close { opacity: 0.8; }
      .tab-item:hover .tab-status-dot,
      .tab-item:hover .tab-status-spinner { opacity: 0; }

      /* Pinned tabs hide the status slot; the changed indicator is a corner badge */
      .tab-item.pinned .tab-status,
      .tab-item.pinned .tab-target,
      .tab-item.pinned .tab-row { display: none; }
      .tab-item.pinned.changed::after {
        content: '';
        position: absolute;
        top: 4px;
        right: 4px;
        width: 5px;
        height: 5px;
        border-radius: 50%;
        background: var(--color-accent);
      }

      .tab-pin-icon {
        flex-shrink: 0;
        width: 14px;
        height: 14px;
        display: flex;
        align-items: center;
        justify-content: center;
        opacity: 0.5;
      }
      .tab-pin-spinner {
        display: none;
        flex-shrink: 0;
        width: 14px;
        height: 14px;
        align-items: center;
        justify-content: center;
        color: var(--color-accent);
      }
      .tab-item.pinned.loading .tab-pin-icon { display: none; }
      .tab-item.pinned.loading .tab-pin-spinner { display: flex; }
      .tab-item.active .tab-pin-icon { opacity: 0.85; }
      .tab-item:hover .tab-pin-icon { opacity: 0.7; }

      /* Source target line — hidden by default, shown when show-source is on */
      .tab-target {
        display: none;
        font-family: var(--font-mono);
        font-size: 10px;
        line-height: 12px;
        color: var(--color-text1);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        min-width: 0;
      }

      /* Show-source mode: two-line tabs. flex: 0 1 auto + min-width
         keeps tabs at content size when there's room (so a single tab
         doesn't stretch the bar) while still letting them shrink when
         crowded. */
      :root.tabs-show-source .tab-item:not(.pinned) {
        flex-direction: column;
        justify-content: center;
        align-items: stretch;
        gap: 1px;
        padding: 4px 12px;
        max-width: 320px;
        flex: 0 1 auto;
        min-width: 80px;
      }
      :root.tabs-show-source .tab-target {
        display: block;
      }
      :root.tabs-show-source .tab-item.active .tab-target {
        color: var(--color-text2);
      }

      .tab-panel-container {
        flex: 1;
        overflow: hidden;
        min-height: 0;
        min-width: 0;
        display: flex;
        background: var(--color-bg1);
      }
      .tab-panel {
        flex: 1;
        height: 100%;
        overflow: hidden;
        min-height: 0;
        min-width: 0;
      }
      .tab-panel > awfy-tab-view {
        display: block;
        width: 100%;
        height: 100%;
        min-height: 0;
      }
      .empty-state {
        display: flex;
        align-items: center;
        justify-content: center;
        height: 100%;
        background: var(--color-bg2);
        color: var(--color-text2);
        font-size: 14px;
        -webkit-app-region: drag;
      }
    `
  }
}
