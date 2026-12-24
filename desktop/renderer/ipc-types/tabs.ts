export type {
  BrowserMenuAction,
  RecentTabEntry,
  TabContextMenuAction,
  TabDataType,
  TabData,
  TabState,
  TabViewEvent,
} from '../../tab-view-manager.js'
import type {
  BrowserMenuAction,
  TabContextMenuAction,
  TabState,
  TabViewEvent,
} from '../../tab-view-manager.js'

export interface TabViewBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface UpdateTabViewBoundsRequest {
  tabId: string
  bounds: TabViewBounds
  baseBounds?: TabViewBounds
  visible: boolean
}

export interface TabContextMenuRequest {
  x: number
  y: number
  tabId: string
}

export interface FindInPageRequest {
  tabId: string
  text: string
  forward?: boolean
  findNext?: boolean
}

export interface TabsApi {
  updateViewBounds(request: UpdateTabViewBoundsRequest): Promise<void>
  showContextMenu(request: TabContextMenuRequest): Promise<TabContextMenuAction>
  showBrowserMenu(request: TabContextMenuRequest): Promise<BrowserMenuAction>
  onViewEvent(callback: (detail: TabViewEvent) => void): () => void
  onStateChanged(callback: (state: TabState) => void): () => void
  getTabState(): Promise<TabState>
  selectTab(tabId: string): Promise<void>
  reorderTabs(fromIndex: number, toIndex: number): Promise<void>
  togglePin(tabId: string): Promise<void>
  toggleDevTools(tabId: string): Promise<void>
  navigate(tabId: string, url: string): Promise<void>
  goBack(tabId: string): Promise<void>
  goForward(tabId: string): Promise<void>
  stopLoading(tabId: string): Promise<void>
  zoomIn(tabId: string): Promise<void>
  zoomOut(tabId: string): Promise<void>
  zoomReset(tabId: string): Promise<void>
  findInPage(request: FindInPageRequest): Promise<void>
  stopFindInPage(tabId: string): Promise<void>
  describe(): Promise<unknown>
}
