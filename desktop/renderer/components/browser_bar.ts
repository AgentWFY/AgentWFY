import type { TabData, TabViewEvent } from '../ipc-types/index.js'
import {
  BROWSER_BAR_HEIGHT,
  formatUrlDisplay,
  normalizeUserUrl,
  type BrowserBarMode,
} from '#shared/page/url-utils.js'

const IS_MAC = navigator.platform.includes('Mac')
const MOD_LABEL = IS_MAC ? '⌘' : 'Ctrl+'

const BACK_SVG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3.5L5.5 8 10 12.5"/></svg>`
const FORWARD_SVG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5L10.5 8 6 12.5"/></svg>`
const RELOAD_SVG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13 8a5 5 0 1 1-1.35-3.42"/><path d="M13 3.2v2.9h-2.9"/></svg>`
const STOP_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>`
const LOCK_SVG = `<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/></svg>`
const GLOBE_SVG = `<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="5.5"/><path d="M2.8 8h10.4M8 2.5c1.6 1.5 2.3 3.4 2.3 5.5S9.6 12 8 13.5C6.4 12 5.7 10.1 5.7 8S6.4 4 8 2.5z"/></svg>`
const WARN_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.3L14 13H2L8 2.3z"/><path d="M8 6.4v3.1"/><circle cx="8" cy="11.4" r="0.5" fill="currentColor"/></svg>`
const EXTERNAL_SVG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 3.5H4a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 4 13.5h7a1.5 1.5 0 0 0 1.5-1.5V9.5"/><path d="M9.5 2.5h4v4"/><path d="M13.5 2.5L7.5 8.5"/></svg>`
const MORE_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><circle cx="3.5" cy="8" r="1.2"/><circle cx="8" cy="8" r="1.2"/><circle cx="12.5" cy="8" r="1.2"/></svg>`
const SEARCH_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L13.8 13.8"/></svg>`
const UP_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 10L8 5.5 12.5 10"/></svg>`
const DOWN_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 6L8 10.5 12.5 6"/></svg>`
const CLOSE_SM_SVG = `<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>`

export class TlBrowserBar extends HTMLElement {
  private tab: TabData | null = null
  private mode: BrowserBarMode = 'full'
  private isEditingUrl = false
  private enteringUrlEdit = false
  private enteringFind = false
  private suppressNextUrlMouseUp = false
  private windowMouseUpCleanup: (() => void) | null = null
  private isLoading = false
  private findOpen = false
  private findQuery = ''
  private findActiveMatch = 0
  private findTotalMatches = 0
  private findHasResult = false
  private dismissedErrorKey: string | null = null
  private progressFinishTimer: number | null = null
  private lastLayoutHeightKey = ''

  private rootEl!: HTMLDivElement
  private toolbarEl!: HTMLDivElement
  private backBtnEl!: HTMLButtonElement
  private forwardBtnEl!: HTMLButtonElement
  private reloadBtnEl!: HTMLButtonElement
  private urlWrapEl!: HTMLDivElement
  private urlIconEl!: HTMLSpanElement
  private urlDisplayEl!: HTMLDivElement
  private urlHostEl!: HTMLSpanElement
  private urlPathEl!: HTMLSpanElement
  private urlInputEl!: HTMLInputElement
  private zoomBadgeEl!: HTMLButtonElement
  private externalBtnEl!: HTMLButtonElement
  private moreBtnEl!: HTMLButtonElement
  private progressEl!: HTMLDivElement
  private progressBarEl!: HTMLDivElement

  private errorStripEl!: HTMLDivElement
  private errorTextEl!: HTMLSpanElement
  private errorRetryBtnEl!: HTMLButtonElement
  private errorDismissBtnEl!: HTMLButtonElement

  private findStripEl!: HTMLDivElement
  private findInputEl!: HTMLInputElement
  private findCountEl!: HTMLSpanElement
  private findPrevBtnEl!: HTMLButtonElement
  private findNextBtnEl!: HTMLButtonElement
  private findCloseBtnEl!: HTMLButtonElement

  connectedCallback() {
    this.style.display = 'none'
    this.style.flexShrink = '0'

    const style = document.createElement('style')
    style.textContent = this.getStyles()
    this.appendChild(style)

    this.rootEl = document.createElement('div')
    this.rootEl.className = 'bb-root mode-full'

    this.buildToolbar()
    this.buildErrorStrip()
    this.buildFindStrip()

    this.appendChild(this.rootEl)
    this.syncDom()
  }

  disconnectedCallback() {
    this.clearWindowMouseUpListener()
    if (this.progressFinishTimer !== null) {
      clearTimeout(this.progressFinishTimer)
      this.progressFinishTimer = null
    }
    if (this.findOpen && this.tab?.id) {
      void window.ipc?.tabs.stopFindInPage(this.tab.id)
    }
    if (this.isEditingUrl || this.findOpen) {
      void window.ipc?.focus.setInputActive(false)
    }
  }

  private clearWindowMouseUpListener() {
    if (this.windowMouseUpCleanup) {
      this.windowMouseUpCleanup()
      this.windowMouseUpCleanup = null
    }
  }

  /** Whether the browser toolbar strip itself is currently visible (full or minimal on a url tab). */
  isToolbarVisible(): boolean {
    return this.tab?.type === 'url' && this.mode !== 'hidden'
  }

  setState(tab: TabData | null, mode: BrowserBarMode) {
    const prevTabId = this.tab?.id ?? null
    const nextTabId = tab?.id ?? null
    const tabChanged = prevTabId !== nextTabId

    if (tabChanged) {
      if (this.findOpen && prevTabId) {
        void window.ipc?.tabs.stopFindInPage(prevTabId)
      }
      if (this.isEditingUrl) {
        this.exitUrlEdit({ restoreFocusToPage: false })
      }
      if (this.findOpen) {
        this.findOpen = false
        this.findQuery = ''
        this.findActiveMatch = 0
        this.findTotalMatches = 0
        this.findHasResult = false
        void window.ipc?.focus.setInputActive(false)
      }
      this.dismissedErrorKey = null
      this.clearProgressFinishTimer()
      this.progressEl?.classList.remove('active', 'finishing')
      this.isLoading = Boolean(tab?.type === 'url' && tab.loading)
    } else if (tab?.type === 'url') {
      if (tab.loading !== undefined) {
        this.setLoadingState(Boolean(tab.loading))
      }
      if (!tab.loadError) {
        this.dismissedErrorKey = null
      }
    }

    if (mode === 'hidden' && this.isEditingUrl) {
      this.exitUrlEdit({ restoreFocusToPage: false })
    }

    this.tab = tab
    this.mode = mode
    this.syncDom()
  }

  handleViewEvent(detail: TabViewEvent) {
    if (!this.tab || this.tab.type !== 'url' || detail.tabId !== this.tab.id) return

    if (detail.type === 'did-start-loading') {
      this.dismissedErrorKey = null
      this.setLoadingState(true)
      this.syncDom()
    } else if (detail.type === 'did-stop-loading') {
      this.setLoadingState(false)
      this.syncDom()
    } else if (detail.type === 'did-fail-load' && detail.errorCode !== -3) {
      this.setLoadingState(false)
      this.syncDom()
    } else if (detail.type === 'found-in-page') {
      if (!this.findOpen) return
      this.findActiveMatch = detail.activeMatchOrdinal ?? 0
      this.findTotalMatches = detail.matches ?? 0
      if (detail.finalUpdate) {
        this.findHasResult = true
      }
      this.syncFindCount()
    }
  }

  focusUrlInput() {
    if (!this.tab || this.tab.type !== 'url' || this.mode === 'hidden') return
    if (this.isEditingUrl) {
      this.enteringUrlEdit = true
      this.urlInputEl.focus()
      this.urlInputEl.select()
      const setActive = window.ipc?.focus.setInputActive(true)
      const done = () => {
        this.enteringUrlEdit = false
        if (!this.isEditingUrl) return
        this.urlInputEl.focus()
        this.urlInputEl.select()
      }
      if (setActive) void setActive.then(done, done)
      else done()
      return
    }
    this.enterUrlEdit({ fromShortcut: true })
  }

  openFindBar() {
    if (!this.tab || this.tab.type !== 'url') return
    if (this.isEditingUrl) {
      this.exitUrlEdit({ restoreFocusToPage: false, keepInputActive: true })
    }
    this.findOpen = true
    this.enteringFind = true
    this.syncDom()
    this.findInputEl.value = this.findQuery
    this.findInputEl.focus()
    this.findInputEl.select()
    if (this.findQuery) {
      this.findHasResult = false
      void window.ipc?.tabs.findInPage({
        tabId: this.tab.id,
        text: this.findQuery,
        forward: true,
        findNext: false,
      })
    }
    const initialQuery = this.findQuery
    const finishFindEnter = () => {
      this.enteringFind = false
      if (!this.findOpen) return
      if (document.activeElement !== this.findInputEl) {
        this.findInputEl.focus()
      }
      if (this.findInputEl.value === initialQuery) {
        this.findInputEl.select()
      }
    }
    const setActive = window.ipc?.focus.setInputActive(true)
    if (setActive) {
      void setActive.then(finishFindEnter, finishFindEnter)
    } else {
      finishFindEnter()
    }
  }

  private closeFindBar(restoreFocusToPage: boolean) {
    if (!this.findOpen) return
    const tabId = this.tab?.id
    this.findOpen = false
    this.findActiveMatch = 0
    this.findTotalMatches = 0
    this.findHasResult = false
    if (tabId) {
      void window.ipc?.tabs.stopFindInPage(tabId)
    }
    this.syncDom()
    void window.ipc?.focus.setInputActive(false)
    if (restoreFocusToPage) {
      void window.ipc?.focus.page()
    }
  }

  private clearProgressFinishTimer() {
    if (this.progressFinishTimer !== null) {
      clearTimeout(this.progressFinishTimer)
      this.progressFinishTimer = null
    }
  }

  private setLoadingState(loading: boolean) {
    if (loading === this.isLoading) return
    this.clearProgressFinishTimer()
    this.isLoading = loading
    if (!this.progressEl) return
    if (loading) {
      this.progressEl.classList.remove('finishing')
      this.progressEl.classList.add('active')
    } else if (this.progressEl.classList.contains('active')) {
      this.progressEl.classList.add('finishing')
      this.progressFinishTimer = window.setTimeout(() => {
        this.progressFinishTimer = null
        this.progressEl?.classList.remove('active', 'finishing')
      }, 220)
    }
  }

  private buildToolbar() {
    this.toolbarEl = document.createElement('div')
    this.toolbarEl.className = 'bb-toolbar'

    const navEl = document.createElement('div')
    navEl.className = 'bb-nav'

    this.backBtnEl = this.createIconButton(BACK_SVG, `Back (${MOD_LABEL}[)`, () => {
      if (!this.tab) return
      this.exitUrlEdit({ restoreFocusToPage: false })
      void window.ipc?.tabs.goBack(this.tab.id)
      void window.ipc?.focus.page()
    })
    this.forwardBtnEl = this.createIconButton(FORWARD_SVG, `Forward (${MOD_LABEL}])`, () => {
      if (!this.tab) return
      this.exitUrlEdit({ restoreFocusToPage: false })
      void window.ipc?.tabs.goForward(this.tab.id)
      void window.ipc?.focus.page()
    })
    this.reloadBtnEl = this.createIconButton(RELOAD_SVG, `Reload (${MOD_LABEL}R)`, () => {
      if (!this.tab) return
      this.exitUrlEdit({ restoreFocusToPage: false })
      if (this.isLoading) {
        void window.ipc?.tabs.stopLoading(this.tab.id)
      } else {
        void window.ipc?.pages.reloadPage({ pageId: this.tab.id })
      }
      void window.ipc?.focus.page()
    })

    navEl.appendChild(this.backBtnEl)
    navEl.appendChild(this.forwardBtnEl)
    navEl.appendChild(this.reloadBtnEl)

    // URL display + inline editable input
    this.urlWrapEl = document.createElement('div')
    this.urlWrapEl.className = 'bb-url-wrap'
    this.urlWrapEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return
      if ((e.target as HTMLElement).closest('.bb-zoom-badge')) return
      if (this.isEditingUrl) {
        // Clicking the status icon or padding inside the URL box while editing
        // should keep focus in the input instead of blurring out of edit mode.
        if (e.target !== this.urlInputEl) {
          e.preventDefault()
          this.urlInputEl.focus()
        }
        return
      }
      e.preventDefault()
      this.suppressNextUrlMouseUp = true
      this.clearWindowMouseUpListener()
      const onWinMouseUp = () => {
        this.suppressNextUrlMouseUp = false
        this.windowMouseUpCleanup = null
      }
      window.addEventListener('mouseup', onWinMouseUp, { once: true })
      this.windowMouseUpCleanup = () => window.removeEventListener('mouseup', onWinMouseUp)
      this.enterUrlEdit({ fromShortcut: false })
    })
    this.urlWrapEl.addEventListener('mouseup', (e) => {
      if (!this.suppressNextUrlMouseUp) return
      this.suppressNextUrlMouseUp = false
      e.preventDefault()
      if (this.isEditingUrl && document.activeElement === this.urlInputEl) {
        this.urlInputEl.select()
      }
    })

    this.urlIconEl = document.createElement('span')
    this.urlIconEl.className = 'bb-url-icon'

    this.urlDisplayEl = document.createElement('div')
    this.urlDisplayEl.className = 'bb-url-display'
    const urlTextEl = document.createElement('span')
    urlTextEl.className = 'bb-url-text'
    this.urlHostEl = document.createElement('span')
    this.urlHostEl.className = 'bb-url-host'
    this.urlPathEl = document.createElement('span')
    this.urlPathEl.className = 'bb-url-path'
    urlTextEl.appendChild(this.urlHostEl)
    urlTextEl.appendChild(this.urlPathEl)
    this.urlDisplayEl.appendChild(urlTextEl)

    this.urlInputEl = document.createElement('input')
    this.urlInputEl.type = 'text'
    this.urlInputEl.className = 'bb-url-input'
    this.urlInputEl.spellcheck = false
    this.urlInputEl.autocomplete = 'off'
    this.urlInputEl.setAttribute('autocapitalize', 'off')
    this.urlInputEl.setAttribute('aria-label', 'Address bar')
    this.urlInputEl.addEventListener('input', () => {
      this.urlWrapEl.classList.remove('input-invalid')
    })
    this.urlInputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        this.submitUrlEdit(e.altKey)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        this.exitUrlEdit({ restoreFocusToPage: true })
      }
    })
    this.urlInputEl.addEventListener('blur', (e) => {
      if (this.enteringUrlEdit) return
      if (this.isEditingUrl) {
        const movingToFind = e.relatedTarget === this.findInputEl
        this.exitUrlEdit({ restoreFocusToPage: false, keepInputActive: movingToFind })
      }
    })

    this.zoomBadgeEl = document.createElement('button')
    this.zoomBadgeEl.type = 'button'
    this.zoomBadgeEl.className = 'bb-zoom-badge'
    this.zoomBadgeEl.title = `Reset zoom (${MOD_LABEL}0)`
    this.zoomBadgeEl.addEventListener('mousedown', (e) => e.preventDefault())
    this.zoomBadgeEl.addEventListener('click', (e) => {
      e.stopPropagation()
      if (!this.tab) return
      void window.ipc?.tabs.zoomReset(this.tab.id)
      void window.ipc?.focus.page()
    })

    this.urlWrapEl.appendChild(this.urlIconEl)
    this.urlWrapEl.appendChild(this.urlDisplayEl)
    this.urlWrapEl.appendChild(this.urlInputEl)
    this.urlWrapEl.appendChild(this.zoomBadgeEl)

    // Right actions (Open in Default Browser + Overflow menu; no Copy button)
    const actionsEl = document.createElement('div')
    actionsEl.className = 'bb-actions'

    this.externalBtnEl = this.createIconButton(EXTERNAL_SVG, 'Open in default browser', () => {
      if (!this.tab?.target) return
      this.exitUrlEdit({ restoreFocusToPage: false })
      void window.ipc?.dialog.openExternal(this.tab.target)
      void window.ipc?.focus.page()
    })

    this.moreBtnEl = this.createIconButton(MORE_SVG, 'More actions', () => {
      if (!this.tab) return
      this.exitUrlEdit({ restoreFocusToPage: false })
      const rect = this.moreBtnEl.getBoundingClientRect()
      void window.ipc?.tabs.showBrowserMenu({
        x: Math.round(rect.left),
        y: Math.round(rect.bottom + 2),
        tabId: this.tab.id,
      }).then((action) => {
        if (
          action !== 'find-in-page'
          && action !== 'toggle-devtools'
          && action !== 'clear-site-data'
          && action !== 'clear-browser-data'
          && !this.isEditingUrl
          && !this.findOpen
        ) {
          void window.ipc?.focus.page()
        }
      }).catch(() => null)
    })

    actionsEl.appendChild(this.externalBtnEl)
    actionsEl.appendChild(this.moreBtnEl)

    // 2px hairline loading progress bar along the bottom edge
    this.progressEl = document.createElement('div')
    this.progressEl.className = 'bb-progress'
    this.progressBarEl = document.createElement('div')
    this.progressBarEl.className = 'bb-progress-bar'
    this.progressEl.appendChild(this.progressBarEl)

    this.toolbarEl.appendChild(navEl)
    this.toolbarEl.appendChild(this.urlWrapEl)
    this.toolbarEl.appendChild(actionsEl)
    this.toolbarEl.appendChild(this.progressEl)
    this.rootEl.appendChild(this.toolbarEl)
  }

  private buildErrorStrip() {
    this.errorStripEl = document.createElement('div')
    this.errorStripEl.className = 'bb-error-strip'

    const icon = document.createElement('span')
    icon.className = 'bb-error-icon'
    icon.innerHTML = WARN_SVG

    this.errorTextEl = document.createElement('span')
    this.errorTextEl.className = 'bb-error-text'

    this.errorRetryBtnEl = document.createElement('button')
    this.errorRetryBtnEl.type = 'button'
    this.errorRetryBtnEl.className = 'bb-error-retry'
    this.errorRetryBtnEl.textContent = 'Retry'
    this.errorRetryBtnEl.addEventListener('mousedown', (e) => e.preventDefault())
    this.errorRetryBtnEl.addEventListener('click', () => {
      if (!this.tab) return
      this.dismissedErrorKey = null
      void window.ipc?.pages.reloadPage({ pageId: this.tab.id })
      void window.ipc?.focus.page()
    })

    this.errorDismissBtnEl = this.createIconButton(CLOSE_SM_SVG, 'Dismiss', () => {
      if (this.tab?.loadError) {
        this.dismissedErrorKey = this.makeErrorKey(this.tab)
        this.syncDom()
      }
    })
    this.errorDismissBtnEl.classList.add('bb-btn-sm')

    this.errorStripEl.appendChild(icon)
    this.errorStripEl.appendChild(this.errorTextEl)
    this.errorStripEl.appendChild(this.errorRetryBtnEl)
    this.errorStripEl.appendChild(this.errorDismissBtnEl)
    this.rootEl.appendChild(this.errorStripEl)
  }

  private buildFindStrip() {
    this.findStripEl = document.createElement('div')
    this.findStripEl.className = 'bb-find-strip'

    const icon = document.createElement('span')
    icon.className = 'bb-find-icon'
    icon.innerHTML = SEARCH_SVG

    this.findInputEl = document.createElement('input')
    this.findInputEl.type = 'text'
    this.findInputEl.className = 'bb-find-input'
    this.findInputEl.placeholder = 'Find in page'
    this.findInputEl.spellcheck = false
    this.findInputEl.autocomplete = 'off'
    this.findInputEl.setAttribute('aria-label', 'Find in page')
    this.findInputEl.addEventListener('mousedown', () => {
      void window.ipc?.focus.setInputActive(true)
    })
    this.findInputEl.addEventListener('focus', () => {
      void window.ipc?.focus.setInputActive(true)
    })
    this.findInputEl.addEventListener('blur', (e) => {
      if (this.enteringFind) return
      if (!this.isEditingUrl && e.relatedTarget !== this.urlInputEl) {
        void window.ipc?.focus.setInputActive(false)
      }
    })
    this.findInputEl.addEventListener('input', () => {
      this.findQuery = this.findInputEl.value
      this.findHasResult = false
      if (!this.findQuery) {
        this.findActiveMatch = 0
        this.findTotalMatches = 0
        this.syncFindCount()
        if (this.tab) void window.ipc?.tabs.stopFindInPage(this.tab.id)
        return
      }
      if (this.tab) {
        void window.ipc?.tabs.findInPage({
          tabId: this.tab.id,
          text: this.findQuery,
          forward: true,
          findNext: false,
        })
      }
    })
    this.findInputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        this.stepFind(!e.shiftKey)
      } else if (e.key === 'Escape') {
        e.preventDefault()
        this.closeFindBar(true)
      }
    })

    this.findCountEl = document.createElement('span')
    this.findCountEl.className = 'bb-find-count'

    this.findPrevBtnEl = this.createIconButton(UP_SVG, 'Previous match (Shift+Enter)', () => {
      this.stepFind(false)
    })
    this.findPrevBtnEl.classList.add('bb-btn-sm')

    this.findNextBtnEl = this.createIconButton(DOWN_SVG, 'Next match (Enter)', () => {
      this.stepFind(true)
    })
    this.findNextBtnEl.classList.add('bb-btn-sm')

    this.findCloseBtnEl = this.createIconButton(CLOSE_SM_SVG, 'Close (Esc)', () => {
      this.closeFindBar(true)
    })
    this.findCloseBtnEl.classList.add('bb-btn-sm')

    this.findStripEl.appendChild(icon)
    this.findStripEl.appendChild(this.findInputEl)
    this.findStripEl.appendChild(this.findCountEl)
    this.findStripEl.appendChild(this.findPrevBtnEl)
    this.findStripEl.appendChild(this.findNextBtnEl)
    this.findStripEl.appendChild(this.findCloseBtnEl)
    this.rootEl.appendChild(this.findStripEl)
  }

  private createIconButton(svg: string, title: string, onClick: () => void): HTMLButtonElement {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'bb-btn'
    btn.title = title
    btn.setAttribute('aria-label', title)
    btn.innerHTML = svg
    btn.addEventListener('mousedown', (e) => e.preventDefault())
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      if (btn.disabled) return
      onClick()
    })
    return btn
  }

  private enterUrlEdit(opts: { fromShortcut: boolean }) {
    if (!this.tab || this.tab.type !== 'url') return
    const initialValue = this.tab.target || ''
    this.isEditingUrl = true
    this.enteringUrlEdit = true
    this.urlWrapEl.classList.add('editing')
    this.urlWrapEl.classList.remove('input-invalid')
    this.urlInputEl.value = initialValue
    // Focus and select synchronously so there is no rAF gap between mousedown
    // and mouseup where the input is visible yet unfocused.
    this.urlInputEl.focus()
    this.urlInputEl.select()

    const finishEnter = () => {
      this.enteringUrlEdit = false
      if (!this.isEditingUrl) return
      if (document.activeElement !== this.urlInputEl) {
        this.urlInputEl.focus()
      }
      if (
        this.urlInputEl.value === initialValue
        && (opts.fromShortcut || this.suppressNextUrlMouseUp || this.urlInputEl.selectionStart === this.urlInputEl.selectionEnd)
      ) {
        this.urlInputEl.select()
      }
    }

    const setActive = window.ipc?.focus.setInputActive(true)
    if (setActive) {
      void setActive.then(finishEnter, finishEnter)
    } else {
      finishEnter()
    }
  }

  private exitUrlEdit(opts: { restoreFocusToPage: boolean; keepInputActive?: boolean }) {
    if (!this.isEditingUrl) return
    this.isEditingUrl = false
    this.enteringUrlEdit = false
    this.suppressNextUrlMouseUp = false
    this.clearWindowMouseUpListener()
    this.urlWrapEl.classList.remove('editing', 'input-invalid')
    if (document.activeElement === this.urlInputEl) {
      this.urlInputEl.blur()
    }
    if (!opts.keepInputActive && (!this.findOpen || document.activeElement !== this.findInputEl)) {
      void window.ipc?.focus.setInputActive(false)
    }
    if (opts.restoreFocusToPage) {
      void window.ipc?.focus.page()
    }
  }

  private submitUrlEdit(openInNewTab: boolean) {
    if (!this.tab) return
    const raw = this.urlInputEl.value.trim()
    if (!raw) {
      this.exitUrlEdit({ restoreFocusToPage: true })
      return
    }
    const normalized = normalizeUserUrl(raw)
    if (!normalized) {
      this.urlWrapEl.classList.add('input-invalid')
      this.urlInputEl.select()
      return
    }
    const tabId = this.tab.id
    this.exitUrlEdit({ restoreFocusToPage: true })
    if (openInNewTab) {
      void window.ipc?.pages.openClientPage({
        source: { type: 'url', url: normalized },
      }).catch(() => {})
    } else {
      void window.ipc?.tabs.navigate(tabId, normalized).catch(() => {})
    }
  }

  private stepFind(forward: boolean) {
    if (!this.tab || !this.findQuery) return
    void window.ipc?.tabs.findInPage({
      tabId: this.tab.id,
      text: this.findQuery,
      forward,
      findNext: true,
    })
  }

  private makeErrorKey(tab: TabData): string {
    const err = tab.loadError
    return err ? `${tab.id}:${err.code}:${tab.target || ''}` : ''
  }

  private syncFindCount() {
    if (!this.findCountEl) return
    if (!this.findQuery) {
      this.findCountEl.textContent = ''
      this.findCountEl.classList.remove('no-matches')
      return
    }
    if (this.findTotalMatches > 0) {
      this.findCountEl.textContent = `${this.findActiveMatch} / ${this.findTotalMatches}`
      this.findCountEl.classList.remove('no-matches')
    } else if (this.findHasResult) {
      this.findCountEl.textContent = 'No matches'
      this.findCountEl.classList.add('no-matches')
    } else {
      this.findCountEl.textContent = ''
      this.findCountEl.classList.remove('no-matches')
    }
  }

  private syncDom() {
    if (!this.rootEl) return

    const tab = this.tab
    const isUrl = tab?.type === 'url'
    const showToolbar = Boolean(isUrl && this.mode !== 'hidden')
    const errorKey = isUrl && tab?.loadError ? this.makeErrorKey(tab) : ''
    const showError = Boolean(showToolbar && tab?.loadError && errorKey !== this.dismissedErrorKey)
    const showFind = Boolean(isUrl && this.findOpen)
    const showAny = showToolbar || showError || showFind

    this.style.display = showAny ? 'block' : 'none'

    this.rootEl.classList.toggle('mode-full', this.mode === 'full')
    this.rootEl.classList.toggle('mode-minimal', this.mode === 'minimal')
    this.rootEl.classList.toggle('mode-hidden', this.mode === 'hidden')

    this.toolbarEl.style.display = showToolbar ? 'flex' : 'none'
    this.errorStripEl.style.display = showError ? 'flex' : 'none'
    this.findStripEl.style.display = showFind ? 'flex' : 'none'

    if (isUrl && tab) {
      // Nav buttons
      this.backBtnEl.disabled = !tab.canGoBack
      this.forwardBtnEl.disabled = !tab.canGoForward
      if (this.isLoading) {
        this.reloadBtnEl.innerHTML = STOP_SVG
        this.reloadBtnEl.title = 'Stop loading'
        this.reloadBtnEl.setAttribute('aria-label', 'Stop loading')
      } else {
        this.reloadBtnEl.innerHTML = RELOAD_SVG
        this.reloadBtnEl.title = `Reload (${MOD_LABEL}R)`
        this.reloadBtnEl.setAttribute('aria-label', `Reload (${MOD_LABEL}R)`)
      }

      // URL display
      const formatted = formatUrlDisplay(tab.target || '')
      this.urlHostEl.textContent = formatted.host
      this.urlPathEl.textContent = formatted.path
      this.urlWrapEl.title = this.isEditingUrl ? '' : (tab.target || '')

      const hasError = Boolean(tab.loadError)
      this.urlWrapEl.classList.toggle('has-error', hasError)

      if (hasError) {
        this.urlIconEl.innerHTML = WARN_SVG
        this.urlIconEl.className = 'bb-url-icon state-error'
        this.urlIconEl.title = tab.loadError?.description || 'Failed to load'
      } else if (formatted.protocol === 'https') {
        this.urlIconEl.innerHTML = LOCK_SVG
        this.urlIconEl.className = 'bb-url-icon state-https'
        this.urlIconEl.title = 'Connection is secure (HTTPS)'
      } else if (formatted.protocol === 'http' && !formatted.isLocal) {
        this.urlIconEl.innerHTML = WARN_SVG
        this.urlIconEl.className = 'bb-url-icon state-http'
        this.urlIconEl.title = 'Not secure (HTTP)'
      } else {
        this.urlIconEl.innerHTML = GLOBE_SVG
        this.urlIconEl.className = 'bb-url-icon state-neutral'
        this.urlIconEl.title = formatted.isLocal ? 'Local address' : ''
      }

      // Zoom badge (only when zoomed != 100%)
      const zoomPct = tab.zoomPercent ?? 100
      if (zoomPct !== 100) {
        this.zoomBadgeEl.textContent = `${zoomPct}%`
        this.zoomBadgeEl.style.display = ''
      } else {
        this.zoomBadgeEl.style.display = 'none'
      }

      this.externalBtnEl.disabled = !tab.target

      if (showError && tab.loadError) {
        const desc = tab.loadError.description
        this.errorTextEl.textContent = desc
          ? `Failed to load page (${desc})`
          : 'Failed to load page'
      }

      if (this.isLoading) {
        this.progressEl.classList.remove('finishing')
        this.progressEl.classList.add('active')
      } else if (this.progressFinishTimer === null) {
        this.progressEl.classList.remove('active', 'finishing')
      }
    }

    this.syncFindCount()

    // Notify tab-view bounds whenever bar height configuration changes.
    const heightKey = `${showToolbar ? this.mode : 'none'}|${showError ? '1' : '0'}|${showFind ? '1' : '0'}`
    if (heightKey !== this.lastLayoutHeightKey) {
      this.lastLayoutHeightKey = heightKey
      window.dispatchEvent(new Event('resize'))
    }
  }

  private getStyles(): string {
    return `
      .bb-root {
        display: flex;
        flex-direction: column;
        flex-shrink: 0;
        user-select: none;
        -webkit-app-region: no-drag;
      }

      .bb-toolbar {
        position: relative;
        display: flex;
        align-items: center;
        gap: 6px;
        height: ${BROWSER_BAR_HEIGHT.full}px;
        padding: 0 8px;
        box-sizing: border-box;
        background: var(--color-bg1);
        border-bottom: 1px solid var(--color-border);
      }
      .bb-root.mode-minimal .bb-toolbar {
        height: ${BROWSER_BAR_HEIGHT.minimal}px;
        padding: 0 6px;
        gap: 4px;
      }

      .bb-nav,
      .bb-actions {
        display: flex;
        align-items: center;
        gap: 2px;
        flex-shrink: 0;
      }
      .bb-root.mode-minimal .bb-actions {
        display: none;
      }

      .bb-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 24px;
        height: 24px;
        padding: 0;
        border: none;
        border-radius: var(--radius-sm);
        background: transparent;
        color: var(--color-text3);
        cursor: pointer;
        flex-shrink: 0;
        transition: background var(--transition-fast), color var(--transition-fast), opacity var(--transition-fast);
      }
      .bb-root.mode-minimal .bb-btn,
      .bb-btn.bb-btn-sm {
        width: 20px;
        height: 20px;
        color: var(--color-text2);
      }
      .bb-btn:hover:not(:disabled) {
        background: var(--color-item-hover);
        color: var(--color-text4);
      }
      .bb-btn:active:not(:disabled) {
        background: var(--color-item-active);
      }
      .bb-btn:disabled {
        opacity: 0.32;
        cursor: default;
        pointer-events: none;
      }
      .bb-btn svg {
        display: block;
      }

      .bb-url-wrap {
        flex: 1;
        min-width: 0;
        height: 26px;
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 0 8px;
        box-sizing: border-box;
        border-radius: var(--radius-sm);
        background: var(--color-bg2);
        border: 1px solid var(--color-border);
        cursor: text;
        transition: border-color var(--transition-fast), background var(--transition-fast);
      }
      .bb-url-wrap:hover:not(.editing) {
        border-color: var(--color-divider);
      }
      .bb-url-wrap.editing {
        background: var(--color-input-bg);
        border-color: var(--color-focus-border);
      }
      .bb-url-wrap.has-error:not(.editing) {
        border-color: color-mix(in srgb, var(--color-red-fg) 45%, var(--color-border));
        background: color-mix(in srgb, var(--color-red-bg) 55%, var(--color-bg2));
      }
      .bb-url-wrap.input-invalid {
        border-color: var(--color-red-fg);
      }

      .bb-root.mode-minimal .bb-url-wrap {
        height: 22px;
        padding: 0 5px;
        background: transparent;
        border-color: transparent;
      }
      .bb-root.mode-minimal .bb-url-wrap:hover:not(.editing) {
        background: var(--color-item-hover);
        border-color: transparent;
      }
      .bb-root.mode-minimal .bb-url-wrap.editing {
        background: var(--color-input-bg);
        border-color: var(--color-focus-border);
      }

      .bb-url-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        color: var(--color-text2);
      }
      .bb-url-icon.state-https,
      .bb-url-icon.state-neutral {
        opacity: 0.72;
      }
      .bb-url-icon.state-http {
        color: var(--color-yellow-fg);
      }
      .bb-url-icon.state-error {
        color: var(--color-red-fg);
      }
      .bb-url-icon svg {
        display: block;
      }
      .bb-root.mode-minimal .bb-url-wrap:not(.has-error) .bb-url-icon {
        display: none;
      }

      .bb-url-display {
        flex: 1;
        min-width: 0;
        height: 100%;
        display: flex;
        align-items: center;
        overflow: hidden;
        font-size: 12px;
        line-height: 1.2;
      }
      .bb-url-text {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        min-width: 0;
      }
      .bb-root.mode-minimal .bb-url-display {
        font-size: 11.5px;
      }
      .bb-url-host {
        color: var(--color-text4);
        font-weight: 500;
      }
      .bb-root.mode-minimal .bb-url-host {
        color: var(--color-text3);
        font-weight: 400;
      }
      .bb-url-path {
        color: var(--color-text2);
      }

      .bb-url-wrap.editing .bb-url-display,
      .bb-url-wrap.editing .bb-zoom-badge {
        display: none;
      }

      input.bb-url-input {
        display: none;
        flex: 1;
        min-width: 0;
        width: 100%;
        height: 100%;
        padding: 0;
        margin: 0;
        border: none;
        border-radius: 0;
        background: transparent;
        color: var(--color-text4);
        font-family: var(--font-family);
        font-size: 12px;
        line-height: 1;
        outline: none;
        user-select: text;
        -webkit-user-select: text;
      }
      input.bb-url-input:focus {
        border: none;
        outline: none;
      }
      .bb-root.mode-minimal input.bb-url-input {
        font-size: 11.5px;
      }
      .bb-url-wrap.editing input.bb-url-input {
        display: block;
      }

      .bb-zoom-badge {
        flex-shrink: 0;
        padding: 1px 5px;
        border-radius: 3px;
        border: 1px solid var(--color-divider);
        background: var(--color-bg1);
        color: var(--color-text2);
        font-family: var(--font-mono);
        font-size: 10px;
        line-height: 1.3;
        cursor: pointer;
        transition: color var(--transition-fast), border-color var(--transition-fast);
      }
      .bb-zoom-badge:hover {
        color: var(--color-text4);
        border-color: var(--color-text2);
      }

      /* 2px hairline loading progress bar along the bottom edge */
      .bb-progress {
        position: absolute;
        left: 0;
        right: 0;
        bottom: 0;
        height: 2px;
        overflow: hidden;
        pointer-events: none;
        opacity: 0;
        transition: opacity 180ms ease;
      }
      .bb-progress.active {
        opacity: 1;
      }
      .bb-progress.finishing {
        opacity: 0;
      }
      .bb-progress-bar {
        position: absolute;
        top: 0;
        left: 0;
        height: 100%;
        width: 35%;
        background: var(--color-accent);
        transform: translateX(-100%);
      }
      .bb-progress.active:not(.finishing) .bb-progress-bar {
        animation: bb-progress-slide 1.2s ease-in-out infinite;
      }
      .bb-progress.finishing .bb-progress-bar {
        width: 100%;
        transform: translateX(0);
        animation: none;
        transition: width 120ms ease-out;
      }
      @keyframes bb-progress-slide {
        0% { transform: translateX(-100%); width: 28%; }
        50% { transform: translateX(120%); width: 42%; }
        100% { transform: translateX(360%); width: 28%; }
      }

      /* Load failure strip */
      .bb-error-strip {
        display: none;
        align-items: center;
        gap: 6px;
        height: 26px;
        padding: 0 8px 0 10px;
        box-sizing: border-box;
        background: var(--color-red-bg);
        border-bottom: 1px solid var(--color-border);
        color: var(--color-red-fg);
        font-size: 11.5px;
      }
      .bb-error-icon {
        display: inline-flex;
        align-items: center;
        flex-shrink: 0;
      }
      .bb-error-text {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .bb-error-retry {
        flex-shrink: 0;
        height: 19px;
        padding: 0 8px;
        border: 1px solid color-mix(in srgb, var(--color-red-fg) 40%, transparent);
        border-radius: var(--radius-sm);
        background: transparent;
        color: var(--color-red-fg);
        font-family: var(--font-family);
        font-size: 11px;
        font-weight: 500;
        cursor: pointer;
        transition: background var(--transition-fast);
      }
      .bb-error-retry:hover {
        background: color-mix(in srgb, var(--color-red-fg) 12%, transparent);
      }

      /* Inline Find-in-Page strip */
      .bb-find-strip {
        display: none;
        align-items: center;
        gap: 6px;
        height: 30px;
        padding: 0 8px 0 10px;
        box-sizing: border-box;
        background: var(--color-bg2);
        border-bottom: 1px solid var(--color-border);
      }
      .bb-find-icon {
        display: inline-flex;
        align-items: center;
        color: var(--color-text2);
        flex-shrink: 0;
      }
      input.bb-find-input {
        width: 220px;
        max-width: 45%;
        height: 22px;
        padding: 0 7px;
        font-size: 12px;
        border-radius: var(--radius-sm);
        background: var(--color-input-bg);
        border: 1px solid var(--color-input-border);
        color: var(--color-text4);
        user-select: text;
        -webkit-user-select: text;
      }
      input.bb-find-input:focus {
        border-color: var(--color-focus-border);
      }
      .bb-find-count {
        font-family: var(--font-mono);
        font-size: 11px;
        color: var(--color-text2);
        white-space: nowrap;
        padding: 0 2px;
      }
      .bb-find-count:empty {
        display: none;
      }
      .bb-find-count.no-matches {
        color: var(--color-red-fg);
      }
    `
  }
}
