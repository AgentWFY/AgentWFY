import type { BrowserWindow, WebContents, WebContentsView } from 'electron';
import type { PageCloseAfterIdleMs, PageViewport } from '#shared/page/types.js';

export type TabDataType = 'view' | 'file' | 'url'

export interface TabLoadError {
  code: number
  description: string
}

export interface TabData {
  id: string
  tabId: string
  type: TabDataType
  title: string
  target: string | null
  headless: boolean
  viewport: PageViewport | null
  viewUpdatedAt: number | null
  viewChanged: boolean
  loading?: boolean
  canGoBack?: boolean
  canGoForward?: boolean
  zoomPercent?: number
  loadError?: TabLoadError | null
  pinned: boolean
  selected: boolean
  params: Record<string, string> | null
  openedAt?: number
  lastUsedAt?: number
  closeAfterIdleMs?: PageCloseAfterIdleMs | null
  expiresAt?: number | null
}

export interface RecentTabEntry {
  type: 'url' | 'view'
  title: string
  target: string
  kind?: 'view' | 'system' | 'plugin'
  visitedAt: number
}

export interface TabState {
  tabs: TabData[]
  selectedTabId: string | null
}

export interface TabViewEvent {
  tabId: string
  type: 'did-start-loading' | 'did-stop-loading' | 'did-fail-load' | 'found-in-page'
  errorCode?: number
  errorDescription?: string
  activeMatchOrdinal?: number
  matches?: number
  finalUpdate?: boolean
}

export interface ViewConsoleLogEntry {
  level: string
  message: string
  timestamp: number
}

export interface TabViewState {
  tabId: string
  viewName: string
  headless: boolean
  /** Client tab WebContentsView hosted in mainWindow (null for headless OSR pages). */
  view: WebContentsView | null
  /** Dedicated offscreen BrowserWindow for headless pages (null for client tabs). */
  headlessWindow: BrowserWindow | null
  /** Underlying WebContents for both client tabs and headless OSR pages. */
  webContents: WebContents
  logs: ViewConsoleLogEntry[]
  /** Resolves once the latest loadURL / reload navigation settles. */
  loadPromise: Promise<void> | null
  loadSeq: number
  loading: boolean
}

export type TabType = TabDataType

export interface TabViewBoundsPayload {
  x: number
  y: number
  width: number
  height: number
}

export interface TabViewSetBoundsPayload {
  tabId: string
  bounds: TabViewBoundsPayload
  baseBounds?: TabViewBoundsPayload
  visible: boolean
}

export interface TabContextMenuPayload {
  x: number
  y: number
  tabId?: string
}

export type TabContextMenuAction =
  | 'toggle-pin'
  | 'reload'
  | 'toggle-devtools'
  | 'back'
  | 'forward'
  | 'copy-url'
  | 'open-external'
  | 'duplicate-tab'
  | null;

export type BrowserMenuAction =
  | 'zoom-in'
  | 'zoom-out'
  | 'zoom-reset'
  | 'find-in-page'
  | 'toggle-devtools'
  | 'clear-site-data'
  | 'clear-browser-data'
  | null;
