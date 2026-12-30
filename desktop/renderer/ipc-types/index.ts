export type { SqlApi } from './sql.js'
export type { TabsApi, TabViewBounds, UpdateTabViewBoundsRequest, TabContextMenuAction, BrowserMenuAction, TabContextMenuRequest, FindInPageRequest, TabViewEvent, TabData, TabDataType, TabState, RecentTabEntry } from './tabs.js'
export type { PagesApi } from './pages.js'
export type { StoreApi } from './store.js'
export type { DialogApi } from './dialog.js'
export type { DbApi, AgentDbChange } from './db.js'
export type { TasksApi } from './tasks.js'
export type { TracesApi, TraceEvent, TraceExecEvent, TraceCallEvent } from './traces.js'

import type { SqlApi } from './sql.js'
import type { TabsApi } from './tabs.js'
import type { PagesApi } from './pages.js'
import type { StoreApi } from './store.js'
import type { DialogApi } from './dialog.js'
import type { DbApi } from './db.js'
import type { TasksApi } from './tasks.js'
import type { TracesApi } from './traces.js'
import type { FileContent } from '#shared/agent/types.js'
import type { UserInput } from '#shared/agent/provider_types.js'
import type {
  AgentSnapshot,
  ChatStreamingPatch,
  InstalledAgent,
  ProviderState,
  SessionLivePatch,
  SettingChangedPayload,
  SidebarPanel,
  SidebarSwitchedPayload,
  TaskRunFinishedPayload,
  TaskRunLogPayload,
  TaskRunRead,
  TaskRunStartedPayload,
} from '../../ipc/schema.js'

export type {
  ProviderState,
  AgentSnapshot,
  ChatStreamingPatch,
  SessionLivePatch,
  InstalledAgent,
  SettingChangedPayload,
  SidebarPanel,
  SidebarSwitchedPayload,
  TaskRunFinishedPayload,
  TaskRunLogPayload,
  TaskRunRead,
  TaskRunStartedPayload,
}

export interface CommandPaletteApi {
  show(options?: { screen?: string; params?: Record<string, unknown> }): Promise<void>
  showFiltered(query: string): Promise<void>
}

export interface ProvidersApi {
  list(): Promise<Array<{ id: string; name: string; settingsView?: string }>>
  getStatusLine(providerId: string): Promise<string>
  setDefault(providerId: string): Promise<void>
  onStateChanged(callback: (state: ProviderState) => void): () => void
}

export interface AgentApi {
  createSession(opts?: { label?: string; prompt?: string; providerId?: string; providerOptions?: Record<string, unknown>; files?: FileContent[] }): Promise<string>
  sendMessage(text: string, options?: { streamingBehavior?: 'followUp'; files?: FileContent[] }): Promise<void>
  abort(): Promise<UserInput[]>
  closeSession(): Promise<void>
  loadSession(sessionId: string): Promise<void>
  switchTo(sessionId: string): Promise<void>
  getSessionList(): Promise<unknown[]>
  setNotifyOnFinish(value: boolean): Promise<void>
  reconnect(): Promise<void>
  getSnapshot(): Promise<AgentSnapshot>
  onSnapshot(callback: (snapshot: AgentSnapshot) => void): () => void
  onStreaming(callback: (data: ChatStreamingPatch) => void): () => void
  unloadSession(sessionId: string): Promise<void>
  retryNow(): Promise<void>
  removeQueuedMessage(index: number): Promise<UserInput | null>
  continueTurn(): Promise<void>
  deleteLastMessage(): Promise<void>
  resendLastMessage(): Promise<void>
  replaceLastMessage(text: string, addFiles?: FileContent[]): Promise<void>
}

export interface ZenModeApi {
  toggle(): Promise<void>
  set(value: boolean): Promise<void>
  onChanged(callback: (isZen: boolean) => void): () => void
}

/** Every page is its own WebContents, so only one of them or the app's UI gets
 *  the keyboard — and an element.focus() here does nothing while a page has it. */
export interface FocusApi {
  /** Give the keyboard to the page on screen (no-op when there is none). */
  page(): Promise<void>
  /** Take the keyboard for the app's UI, e.g. to type into the chat input. */
  app(): Promise<void>
  /** With the sidebar closed the page owns the keyboard, whatever was clicked. */
  setSidebarOpen(open: boolean): Promise<void>
  /** True while an inline renderer input (URL bar / Find bar) holds focus. */
  setInputActive(active: boolean): Promise<void>
}

export interface PreviewCursorApi {
  setPos(x: number, y: number): Promise<void>
  setVisible(visible: boolean): Promise<void>
  flash(): Promise<void>
}

export interface AgentSidebarApi {
  initialPanel: SidebarPanel
  getInstalled(): Promise<InstalledAgent[]>
  switch(agentId: string): Promise<void>
  add(): Promise<string | null>
  addFromFile(): Promise<string | null>
  remove(agentId: string): Promise<void>
  stop(agentId: string): Promise<void>
  showContextMenu(agentId: string): Promise<void>
  reorder(fromIndex: number, toIndex: number): Promise<void>
  getPanel(): Promise<SidebarPanel>
  setPanel(agentId: string, panel: SidebarPanel): Promise<void>
  onSwitched(callback: (data: SidebarSwitchedPayload) => void): () => void
}

export interface AppIpc {
  sql: SqlApi
  agentId: string | null
  tabs: TabsApi
  pages: PagesApi
  store: StoreApi
  dialog: DialogApi
  db: DbApi
  tasks: TasksApi
  providers: ProvidersApi
  commandPalette: CommandPaletteApi
  agent: AgentApi
  traces: TracesApi
  zenMode: ZenModeApi
  focus: FocusApi
  previewCursor: PreviewCursorApi
  agentSidebar: AgentSidebarApi
  restart(): Promise<void>
  stop(): Promise<void>
  reloadRenderer(): Promise<void>
  getAgentId(): Promise<string | null>
  openAgentDir(): Promise<void>
  getAgentDisplayPath(): Promise<string | null>
  getHttpApiPort(): Promise<number | null>
  getBackupStatus(): Promise<{ currentVersion: number | null; modified: boolean; latestBackup: { version: number; timestamp: string } | null } | null>
  getDefaultView(): Promise<{ viewName: string; title: string; viewUpdatedAt: number } | null>
  getSetting(key: string, fallback?: unknown): Promise<unknown>
  onSettingChanged(callback: (data: SettingChangedPayload) => void): () => void
}

declare global {
  interface Window {
    ipc?: AppIpc
  }
}
