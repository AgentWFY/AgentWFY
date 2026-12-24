import type {
  TabViewBounds,
  TabViewEvent,
} from '../ipc-types/index.js'

export class TlTabView extends HTMLElement {
  private _tabId = ''
  private _source = ''  // viewName for view, filePath for file, url for url
  private _viewChanged = false
  private wrapperEl: HTMLDivElement | null = null
  private pendingBoundsAnimationFrame: number | null = null
  private pendingBoundsFallbackTimeout: number | null = null
  private wrapperResizeObserver: ResizeObserver | null = null
  private parentVisibilityObserver: MutationObserver | null = null
  private unsubscribeTabViewEvents: (() => void) | null = null

  private onWindowOrVisibilityChanged = () => {
    this.scheduleBoundsSync()
  }

  static get observedAttributes() {
    return ['tab-id', 'tab-type', 'view-name', 'view-path', 'view-url', 'view-updated-at', 'view-params']
  }

  attributeChangedCallback(name: string, oldValue: string | null, value: string | null) {
    const nextValue = value || ''
    if (name === 'tab-id') this._tabId = nextValue
    if (name === 'view-name') this._source = nextValue
    if (name === 'view-path' && !this.hasAttribute('view-name')) this._source = nextValue
    if (name === 'view-url' && !this.hasAttribute('view-name') && !this.hasAttribute('view-path')) this._source = nextValue

    if (!this.isConnected || oldValue === nextValue) return

    if (name === 'view-name' || name === 'view-path' || name === 'view-url' || name === 'view-updated-at') {
      this.scheduleBoundsSync()
    }
  }

  get tabId() { return this._tabId }
  get viewName() { return this._source }

  get viewChanged() { return this._viewChanged }
  set viewChanged(value: boolean) {
    this._viewChanged = value
  }

  connectedCallback() {
    this._tabId = this.getAttribute('tab-id') || ''
    this._source = this.getAttribute('view-name') || this.getAttribute('view-path') || this.getAttribute('view-url') || ''

    this.style.display = 'block'
    this.style.width = '100%'
    this.style.height = '100%'
    this.style.minHeight = '0'
    this.style.minWidth = '0'

    if (!this.wrapperEl) {
      this.wrapperEl = document.createElement('div')
      this.wrapperEl.style.cssText = 'width:100%;height:100%;min-height:0;overflow:hidden;position:relative;'
    }

    if (this.wrapperEl.parentElement !== this) {
      this.appendChild(this.wrapperEl)
    }

    if (!this.wrapperResizeObserver) {
      this.wrapperResizeObserver = new ResizeObserver(() => {
        this.scheduleBoundsSync()
      })
      this.wrapperResizeObserver.observe(this.wrapperEl)
    }

    this.attachParentVisibilityObserver()
    this.subscribeToTabViewEvents()

    window.addEventListener('resize', this.onWindowOrVisibilityChanged)

    if (this._source) {
      this.scheduleBoundsSync()
    }
  }

  disconnectedCallback() {
    if (this.pendingBoundsAnimationFrame !== null) {
      cancelAnimationFrame(this.pendingBoundsAnimationFrame)
      this.pendingBoundsAnimationFrame = null
    }

    if (this.pendingBoundsFallbackTimeout !== null) {
      clearTimeout(this.pendingBoundsFallbackTimeout)
      this.pendingBoundsFallbackTimeout = null
    }

    if (this.wrapperResizeObserver) {
      this.wrapperResizeObserver.disconnect()
      this.wrapperResizeObserver = null
    }

    if (this.parentVisibilityObserver) {
      this.parentVisibilityObserver.disconnect()
      this.parentVisibilityObserver = null
    }

    if (this.unsubscribeTabViewEvents) {
      this.unsubscribeTabViewEvents()
      this.unsubscribeTabViewEvents = null
    }

    window.removeEventListener('resize', this.onWindowOrVisibilityChanged)
  }

  private attachParentVisibilityObserver() {
    if (this.parentVisibilityObserver) {
      this.parentVisibilityObserver.disconnect()
      this.parentVisibilityObserver = null
    }

    const parent = this.parentElement
    if (!parent) {
      return
    }

    this.parentVisibilityObserver = new MutationObserver(() => {
      this.scheduleBoundsSync()
    })

    this.parentVisibilityObserver.observe(parent, {
      attributes: true,
      attributeFilter: ['style', 'class'],
    })
  }

  private subscribeToTabViewEvents() {
    const ipc = window.ipc
    if (!ipc) {
      return
    }

    if (this.unsubscribeTabViewEvents) {
      this.unsubscribeTabViewEvents()
      this.unsubscribeTabViewEvents = null
    }

    this.unsubscribeTabViewEvents = ipc.tabs.onViewEvent((detail: TabViewEvent) => {
      if (!detail || detail.tabId !== this.getExternalTabId()) {
        return
      }

      if (detail.type === 'did-stop-loading') {
        this.scheduleBoundsSync()
      }
    })
  }

  private getExternalTabId(): string {
    const normalized = this._tabId.trim()
    if (normalized.length > 0) {
      return normalized
    }

    const fallbackSource = this._source.trim()
    return fallbackSource.length > 0 ? `view-${fallbackSource}` : ''
  }

  private getWrapperBounds(): TabViewBounds {
    if (!this.wrapperEl) {
      return { x: 0, y: 0, width: 0, height: 0 }
    }

    const rect = this.wrapperEl.getBoundingClientRect()
    const width = Math.max(0, Math.floor(rect.width))
    const height = Math.max(0, Math.floor(rect.height))
    return {
      x: Math.max(0, Math.floor(rect.left)),
      y: Math.max(0, Math.floor(rect.top)),
      width,
      height,
    }
  }

  private getBaseTabAreaBounds(): TabViewBounds | undefined {
    const container = this.closest('.tabs-container')
    if (!container) return undefined
    const rect = container.getBoundingClientRect()
    const width = Math.max(0, Math.floor(rect.width))
    const height = Math.max(0, Math.floor(rect.height))
    if (width <= 0 || height <= 0) return undefined
    return {
      x: Math.max(0, Math.floor(rect.left)),
      y: Math.max(0, Math.floor(rect.top)),
      width,
      height,
    }
  }

  private isViewVisible(bounds?: TabViewBounds): boolean {
    const nextBounds = bounds || this.getWrapperBounds()
    const MIN_VISIBLE_SIZE = 40
    return (
      this.offsetParent !== null &&
      nextBounds.width >= MIN_VISIBLE_SIZE &&
      nextBounds.height >= MIN_VISIBLE_SIZE
    )
  }

  private scheduleBoundsSync() {
    if (this.pendingBoundsAnimationFrame !== null || this.pendingBoundsFallbackTimeout !== null) {
      return
    }

    this.pendingBoundsAnimationFrame = requestAnimationFrame(() => this.runScheduledBoundsSync())
    // Fallback for when RAF is throttled. Windows Chromium pauses RAF when
    // the renderer is fully occluded by another WebContentsView, which would
    // otherwise deadlock the bounds-sync loop. setTimeout still fires.
    this.pendingBoundsFallbackTimeout = window.setTimeout(() => this.runScheduledBoundsSync(), 100)
  }

  private runScheduledBoundsSync() {
    if (this.pendingBoundsAnimationFrame !== null) {
      cancelAnimationFrame(this.pendingBoundsAnimationFrame)
      this.pendingBoundsAnimationFrame = null
    }
    if (this.pendingBoundsFallbackTimeout !== null) {
      clearTimeout(this.pendingBoundsFallbackTimeout)
      this.pendingBoundsFallbackTimeout = null
    }
    this.syncTabViewBounds()
  }

  private syncTabViewBounds() {
    if (!this.isConnected || !this._source) {
      return
    }

    const ipc = window.ipc
    const tabId = this.getExternalTabId()
    if (!ipc || !tabId) {
      return
    }

    const bounds = this.getWrapperBounds()
    const baseBounds = this.getBaseTabAreaBounds()
    const visible = this.isViewVisible(bounds)

    void ipc.tabs.updateViewBounds({
      tabId,
      bounds,
      baseBounds,
      visible,
    }).catch(() => {
      // Ignore bounds updates when main view is reloading or detached.
    })
  }
}
