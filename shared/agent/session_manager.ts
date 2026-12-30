import { AgentWFYAgent } from './create_agent.js'
import type { DisplayMessage, UserInput } from './provider_types.js'
import type { FileStore } from '../storage/file-store.js'
import type { FileContent, QueuedMessage } from './types.js'
import type { AgentSnapshot, AgentState } from './types.js'
import { EXECJS_TOOL_DEFINITION } from './provider_types.js'
import type { ProviderRegistry } from '../providers/registry.js'
import type { JsRuntime } from '../runtime/js_runtime.js'
import { getConfigValue } from '../settings/config.js'
import { SystemConfigKeys } from '../system-config/keys.js'
import {
  readSessionFile,
  readSessionMeta,
  listSessionFiles,
  parseStoredSession,
  deleteSessionFile,
  displayMessagesToSearchText,
  stripBlockBinaries,
  type StoredSession,
} from './session_persistence.js'
import type { AgentWFYAgentEvent } from './create_agent.js'
import { escapeRegex, makeSnippet } from '../runtime/functions/text_utils.js'
import type { NotificationHost } from '../runtime/hosts.js'

const DEFAULT_PROVIDER_ID = 'openai-compatible'

function getTextFromDisplayMessage(msg: DisplayMessage): string {
  return msg.blocks
    .filter(b => b.type === 'text')
    .map(b => (b as { type: 'text'; text: string }).text)
    .join('\n')
}

function getLastAssistantMessage(messages: DisplayMessage[]): DisplayMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') return messages[i]
  }
  return undefined
}

function extractFirstUserMessage(messages: DisplayMessage[], maxLen: number): string | null {
  for (const msg of messages) {
    if (msg.role !== 'user') continue
    const text = getTextFromDisplayMessage(msg).trim()
    if (text) return text.slice(0, maxLen)
  }
  return null
}

export function sanitizeStreamingMessage(message: DisplayMessage | null): DisplayMessage | null {
  if (!message) return null
  return stripBlockBinaries([message])[0] ?? null
}

function sanitizeAgentState(state: AgentState): AgentState {
  return {
    systemPrompt: '',
    tools: [],
    messages: stripBlockBinaries(state.messages),
    isStreaming: state.isStreaming,
    streamingMessage: sanitizeStreamingMessage(state.streamingMessage),
    statusLine: state.statusLine,
    retryState: state.retryState ?? null,
    stalledSince: state.stalledSince ?? null,
    ...(state.error ? { error: state.error } : {}),
  }
}

interface SessionEntry {
  agent: AgentWFYAgent
  label: string
  unsubscribe: () => void
  /** Forwards typed AgentWFYAgentEvent into agentEventListeners. */
  agentEventUnsubscribe: () => void
  wasStreaming?: boolean
  notifyOnFinish?: boolean
  autoPublishResponse?: boolean
  disposeOnFinish?: boolean
}

export type AgentEventListener = (sessionId: string, event: AgentWFYAgentEvent) => void
export interface SessionLifecycleEvent {
  sessionId: string
}
export interface SessionLifecycleHandlers {
  onDisposed?: (event: SessionLifecycleEvent) => void
  onRemoved?: (event: SessionLifecycleEvent) => void
}

interface SessionHistoryItem {
  sessionId: string
  updatedAt: number
  title: string
}

export interface SessionListItem {
  label: string
  updatedAt: number
  isActive: boolean
  isStreaming: boolean
  sessionId: string
}

export interface SessionSummary {
  sessionId: string
  title: string
  providerId: string
  updatedAt: number
}

export interface SessionMatch {
  sessionId: string
  title: string
  updatedAt: number
  matches: Array<{
    messageIndex: number
    role: 'user' | 'assistant'
    snippet: string
  }>
}

export interface SessionRead {
  sessionId: string
  title: string
  providerId: string
  updatedAt: number
  messages: DisplayMessage[]
  /** See {@link AgentSnapshot.canContinue}. */
  canContinue: boolean
  /** See {@link AgentSnapshot.canRewind}. */
  canRewind: boolean
}

export interface SessionStateRead extends SessionRead {
  state: AgentState | null
}

export interface ListSessionsRequest {
  limit?: number
  offset?: number
  since?: number
  until?: number
}

export interface SearchSessionsRequest {
  pattern: string
  ignoreCase?: boolean
  literal?: boolean
  limit?: number
  matchesPerSession?: number
  since?: number
  until?: number
}

interface AgentSessionManagerDeps {
  runtimeRoot: string
  store: FileStore
  providerRegistry: ProviderRegistry
  getJsRuntime: () => JsRuntime
  busPublish: (topic: string, data: unknown) => void
  /** Optional — when absent, completion notifications are silently skipped. */
  notificationHost?: NotificationHost
}

export class AgentSessionManager {
  private sessions = new Map<string, SessionEntry>()
  private listeners = new Set<() => void>()
  private agentEventListeners = new Set<AgentEventListener>()
  private sessionLifecycleListeners = new Set<SessionLifecycleHandlers>()
  private readonly deps: AgentSessionManagerDeps
  private readonly store: FileStore

  // Cached state for the active (displayed) session
  private _activeSessionId: string | null = null
  private _activeMessages: DisplayMessage[] = []
  private _activeLabel: string = ''
  private _activeNotifyOnFinish = false
  private _activeProviderId: string = ''
  // Mirrors of the active agent's rewind flags for when it isn't in memory —
  // read off the session file so the chat panel can still offer the actions.
  private _activeCanContinue = false
  private _activeCanRewind = false

  constructor(deps: AgentSessionManagerDeps) {
    this.deps = deps
    this.store = deps.store
  }

  get activeAgent(): AgentWFYAgent | null {
    if (!this._activeSessionId) return null
    return this.sessions.get(this._activeSessionId)?.agent ?? null
  }

  get activeMessages(): DisplayMessage[] {
    const agent = this.activeAgent
    if (agent) return agent.messages
    return this._activeMessages
  }

  get activeIsStreaming(): boolean {
    const agent = this.activeAgent
    return agent?.isStreaming ?? false
  }

  get activeLabel(): string {
    return this._activeLabel
  }

  get activeNotifyOnFinish(): boolean {
    return this._activeNotifyOnFinish
  }

  get streamingSessionsCount(): number {
    let count = 0
    for (const [, entry] of this.sessions) {
      if (entry.agent.isStreaming) count++
    }
    return count
  }

  async createSession(opts: {
    label?: string
    prompt: string
    providerId?: string
    providerOptions?: Record<string, unknown>
    files?: FileContent[]
  }): Promise<string> {
    await this.newSession(opts.providerId)

    if (opts.label) {
      this._activeLabel = opts.label
      const entry = this._activeSessionId ? this.sessions.get(this._activeSessionId) : null
      if (entry) entry.label = opts.label
    }

    const agent = this.activeAgent!
    agent.prompt(opts.prompt, { files: opts.files, providerOptions: opts.providerOptions }).catch((err) => {
      console.error('[AgentSessionManager] auto-prompt failed', err)
    })

    return agent.sessionId
  }

  resetActive(): void {
    this._activeSessionId = null
    this._activeMessages = []
    this._activeLabel = ''
    this._activeNotifyOnFinish = false
    this._activeProviderId = ''
    this._activeCanContinue = false
    this._activeCanRewind = false
    this.notify()
  }

  async sendMessage(text: string, options?: { streamingBehavior?: 'followUp'; files?: FileContent[] }): Promise<void> {
    // If the active session has an agent in memory, send directly
    const activeAgent = this.activeAgent
    if (activeAgent) {
      const behavior = options?.streamingBehavior ?? (activeAgent.isStreaming ? 'followUp' : undefined)
      await activeAgent.prompt(text, { streamingBehavior: behavior, files: options?.files })
      return
    }

    const agent = await this.materializeActiveAgent()
    await agent.prompt(text, { files: options?.files })
  }

  /** Continue the active session's unfinished turn without sending anything. */
  async continueActive(): Promise<void> {
    const agent = await this.materializeActiveAgent()
    await agent.continueTurn()
  }

  /** Drop the active session's last user message and the reply to it. */
  async deleteLastMessage(): Promise<void> {
    const agent = await this.materializeActiveAgent()
    await agent.deleteLastMessage()
  }

  /** Rewrite the active session's last user message and run it again. */
  async replaceLastMessage(text: string, addFiles?: FileContent[]): Promise<void> {
    const agent = await this.materializeActiveAgent()
    await agent.replaceLastMessage(text, addFiles)
  }

  /** Send the active session's last user message again, unchanged. */
  async resendLastMessage(): Promise<void> {
    const agent = await this.materializeActiveAgent()
    await agent.resendLastMessage()
  }

  /** The active session's agent, loading it from disk when it isn't in memory
   *  (the chat panel can display a session whose agent was never woken). */
  private async materializeActiveAgent(): Promise<AgentWFYAgent> {
    const existing = this.activeAgent
    if (existing) return existing

    if (!this._activeSessionId) {
      throw new Error('No active session')
    }

    const hasExistingSession = this._activeMessages.length > 0
    const activeSessionFile = hasExistingSession
      ? await this.findSessionFileById(this._activeSessionId)
      : null
    if (hasExistingSession && !activeSessionFile) {
      throw new Error(`Session '${this._activeSessionId}' not found`)
    }

    const agent = await this.createAgentInstance(
      activeSessionFile
        ? { sessionFile: activeSessionFile, providerId: this._activeProviderId || undefined }
        : { providerId: this._activeProviderId || undefined }
    )
    const sessionId = agent.sessionId
    this.deps.getJsRuntime().ensureWorker(sessionId)

    const entry = this.trackSession(sessionId, agent, this._activeLabel)
    entry.notifyOnFinish = this._activeNotifyOnFinish
    this._activeSessionId = sessionId

    this.notify()

    return agent
  }

  async abortActive(): Promise<UserInput[]> {
    const agent = this.activeAgent
    if (!agent || !agent.isStreaming) return []
    return agent.abort()
  }

  skipRetryDelay(): void {
    const agent = this.activeAgent
    if (agent) agent.agent.skipRetryDelay()
  }

  private async loadSessionFromFile(file: string): Promise<void> {
    const raw = await readSessionFile(this.store, file)
    const stored = parseStoredSession(raw, file)

    const providerId = stored.providerId || await this.readDefaultProviderId()
    const messages = this.restoreMessages(stored, providerId)

    this._activeSessionId = stored.sessionId || null
    this._activeMessages = messages
    this._activeLabel = stored.title || 'Session'
    this._activeNotifyOnFinish = false
    this._activeProviderId = providerId
    this._activeCanContinue = (stored.lastTurnInterrupted ?? false) && messages.length > 0
    this._activeCanRewind = !!stored.rewind

    this.notify()
  }

  async loadSession(sessionId: string): Promise<void> {
    const sessionFile = await this.findSessionFileById(sessionId)
    if (!sessionFile) throw new Error(`Session '${sessionId}' not found`)
    await this.loadSessionFromFile(sessionFile)
  }

  async closeActiveSession(): Promise<void> {
    if (this._activeSessionId) {
      await this.disposeSession(this._activeSessionId)
    }
    this.resetActive()
  }

  setNotifyOnFinish(value: boolean): void {
    this._activeNotifyOnFinish = value
    if (this._activeSessionId) {
      const entry = this.sessions.get(this._activeSessionId)
      if (entry) {
        entry.notifyOnFinish = value
      }
    }
    this.notify()
  }

  switchTo(sessionId: string): void {
    const entry = this.sessions.get(sessionId)
    if (!entry) return
    // Adopting a live session into the chat panel keeps it alive like any other
    // chat session instead of auto-disposing it when its turn ends.
    entry.disposeOnFinish = false
    this._activeSessionId = sessionId
    this._activeMessages = []
    this._activeLabel = entry.label
    this._activeNotifyOnFinish = entry.notifyOnFinish ?? false
    this._activeProviderId = entry.agent.providerId
    this._activeCanContinue = false
    this._activeCanRewind = false
    this.notify()
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Subscribe to typed agent events from every tracked session (current and future). */
  subscribeToAgentEvents(listener: AgentEventListener): () => void {
    this.agentEventListeners.add(listener)
    return () => this.agentEventListeners.delete(listener)
  }

  /** Subscribe to in-memory disposal and persisted-session removal events. */
  subscribeToSessionLifecycle(handlers: SessionLifecycleHandlers): () => void {
    this.sessionLifecycleListeners.add(handlers)
    return () => this.sessionLifecycleListeners.delete(handlers)
  }

  /** Abort a specific session by id, returning any unsent queued messages.
   *  No-op (returns `[]`) if the session isn't tracked or isn't streaming. */
  async abortSession(sessionId: string): Promise<UserInput[]> {
    const entry = this.sessions.get(sessionId)
    if (!entry || !entry.agent.isStreaming) return []
    return entry.agent.abort()
  }

  /** Dispose the in-memory session (if any) and delete its on-disk file. */
  async removeSession(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId)
    const sessionFile = entry?.agent.sessionFile ?? await this.findSessionFileById(sessionId)
    if (entry) {
      await this.disposeSession(sessionId)
    }
    if (sessionFile) {
      await deleteSessionFile(this.store, sessionFile)
    }
    if (this._activeSessionId === sessionId) {
      this.resetActive()
    }
    this.emitSessionRemoved({ sessionId })
  }

  async spawnSession(prompt: string, providerId?: string, providerOptions?: Record<string, unknown>): Promise<{ sessionId: string }> {
    const agent = await this.createAgentInstance({ providerId })
    const sessionId = agent.sessionId
    this.deps.getJsRuntime().ensureWorker(sessionId)

    const entry = this.trackSession(sessionId, agent, 'Spawned session')
    entry.autoPublishResponse = true
    entry.disposeOnFinish = true
    this.notify()

    agent.prompt(prompt, { providerOptions }).catch((err) => {
      console.error('[AgentSessionManager] spawn-prompt failed', err)
    })

    return { sessionId }
  }

  async sendToSession(
    sessionId: string,
    message: string,
    opts: { autoPublishResponse?: boolean; files?: FileContent[] } = {},
  ): Promise<void> {
    const autoPublish = opts.autoPublishResponse ?? true

    // Check if this session is already in memory (streaming or idle)
    const existing = this.sessions.get(sessionId)
    if (existing) {
      if (autoPublish) {
        existing.autoPublishResponse = true
      }
      await existing.agent.prompt(message, { streamingBehavior: 'followUp', files: opts.files })
      return
    }

    // Load from disk and send
    const sessionFile = await this.findSessionFileById(sessionId)
    if (!sessionFile) throw new Error(`Session '${sessionId}' not found`)
    const agent = await this.createAgentInstance({ sessionFile })
    this.deps.getJsRuntime().ensureWorker(agent.sessionId)

    const label = agent.agent.getProviderTitle()
      || (agent.sessionId === this._activeSessionId ? this._activeLabel : '')
      || 'sendToSession'
    const entry = this.trackSession(agent.sessionId, agent, label)
    entry.autoPublishResponse = autoPublish
    entry.disposeOnFinish = autoPublish && agent.sessionId !== this._activeSessionId
    this.notify()

    await agent.prompt(message, { files: opts.files })
  }

  async openSessionInChat(sessionId: string): Promise<{ label: string }> {
    // If it's currently in memory, switch to it (and keep it alive in chat)
    const entry = this.sessions.get(sessionId)
    if (entry) {
      this.switchTo(sessionId)
      return { label: entry.label }
    }
    // Otherwise load from disk
    await this.loadSession(sessionId)
    return { label: this._activeLabel }
  }

  private async newSession(providerId?: string): Promise<string> {
    const pid = providerId || await this.readDefaultProviderId()

    const agent = await this.createAgentInstance({ providerId: pid })
    const sessionId = agent.sessionId
    this.deps.getJsRuntime().ensureWorker(sessionId)

    this.trackSession(sessionId, agent, 'New session')
    this._activeSessionId = sessionId
    this._activeMessages = []
    this._activeLabel = 'New session'
    this._activeNotifyOnFinish = false
    this._activeProviderId = pid
    this._activeCanContinue = false
    this._activeCanRewind = false

    this.notify()
    return sessionId
  }

  /** Returns true if the current active session has no messages (is empty/fresh). */
  get activeIsEmpty(): boolean {
    const agent = this.activeAgent
    if (agent) return agent.messages.length === 0 && !agent.isStreaming
    return this._activeMessages.length === 0
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.sessions.keys()]
    for (const id of ids) {
      await this.disposeSession(id)
    }
    this.resetActive()
    this.listeners.clear()
  }

  async getSessionList(): Promise<SessionListItem[]> {
    let history: SessionHistoryItem[] = []
    try {
      history = await this.listSessionHistory()
    } catch {
      history = []
    }

    const activeSessionId = this._activeSessionId
    const streamingSessionIds = new Set<string>()
    for (const [id, entry] of this.sessions) {
      if (entry.agent.isStreaming) streamingSessionIds.add(id)
    }

    const items: SessionListItem[] = []

    for (const h of history) {
      const isStreaming = streamingSessionIds.has(h.sessionId)
      items.push({
        label: h.title,
        updatedAt: h.updatedAt,
        isActive: h.sessionId === activeSessionId,
        isStreaming,
        sessionId: h.sessionId,
      })
    }

    // Streaming sessions not yet saved to disk
    for (const [id, entry] of this.sessions) {
      if (entry.agent.isStreaming && !history.some(h => h.sessionId === id)) {
        items.push({
          label: entry.label || 'New session',
          updatedAt: Date.now(),
          isActive: id === activeSessionId,
          isStreaming: true,
          sessionId: id,
        })
      }
    }

    items.sort((a, b) => b.updatedAt - a.updatedAt)
    return items
  }

  // --- Snapshot for IPC ---

  getSnapshot(): AgentSnapshot {
    const agent = this.activeAgent
    const streamingSessionIds: string[] = []
    for (const [id, entry] of this.sessions) {
      if (entry.agent.isStreaming) {
        streamingSessionIds.push(id)
      }
    }
    return {
      messages: this.activeMessages,
      isStreaming: this.activeIsStreaming,
      label: this._activeLabel,
      streamingSessionsCount: this.streamingSessionsCount,
      notifyOnFinish: this._activeNotifyOnFinish,
      streamingMessage: agent?.state.streamingMessage ?? null,
      statusLine: agent?.state.statusLine,
      providerId: this._activeProviderId,
      activeSessionId: agent?.sessionId ?? this._activeSessionId,
      streamingSessionIds,
      retryState: agent?.state.retryState ?? null,
      stalledSince: agent?.state.stalledSince ?? null,
      queuedMessages: agent?.queuedMessages ?? [],
      canContinue: agent ? agent.canContinue : this._activeCanContinue,
      canRewind: agent ? agent.canRewind : this._activeCanRewind,
    }
  }

  /** Remove a queued message from the active session by index and return it. */
  removeQueuedMessage(index: number): UserInput | null {
    return this.activeAgent?.removeQueuedMessage(index) ?? null
  }

  /** Remove a queued message from a specific session (used by the backend
   *  RPC surface, where the target is addressed by id rather than "active"). */
  removeQueuedMessageForSession(sessionId: string, index: number): UserInput | null {
    return this.findSessionEntry(sessionId)?.agent.removeQueuedMessage(index) ?? null
  }

  /** Serializable follow-up queue for a specific session (empty if unknown). */
  getSessionQueuedMessages(sessionId: string): QueuedMessage[] {
    return this.findSessionEntry(sessionId)?.agent.queuedMessages ?? []
  }

  /** Rewind/continue availability for a specific session, for the per-session
   *  backend stream. A session that isn't in memory reports neither. */
  getSessionRewindFlags(sessionId: string): { canContinue: boolean; canRewind: boolean } {
    const agent = this.findSessionEntry(sessionId)?.agent
    return {
      canContinue: agent?.canContinue ?? false,
      canRewind: agent?.canRewind ?? false,
    }
  }

  /** Continue a specific session's unfinished turn (backend RPC surface). */
  async continueSession(sessionId: string): Promise<void> {
    const agent = await this.materializeSessionAgent(sessionId)
    await agent.continueTurn()
  }

  /** Rewind a specific session's last user message (backend RPC surface). */
  async rewindSessionLastMessage(
    sessionId: string,
    action: 'delete' | 'resend' | 'replace',
    opts: { text?: string; files?: FileContent[] } = {},
  ): Promise<void> {
    const agent = await this.materializeSessionAgent(sessionId)
    if (action === 'delete') {
      await agent.deleteLastMessage()
      return
    }
    if (action === 'resend') {
      await agent.resendLastMessage()
      return
    }
    await agent.replaceLastMessage(opts.text ?? '', opts.files)
  }

  /** Load a specific session's agent into memory if it isn't already. */
  private async materializeSessionAgent(sessionId: string): Promise<AgentWFYAgent> {
    const existing = this.findSessionEntry(sessionId)?.agent
    if (existing) return existing

    const sessionFile = await this.findSessionFileById(sessionId)
    if (!sessionFile) throw new Error(`Session '${sessionId}' not found`)
    const agent = await this.createAgentInstance({ sessionFile })
    this.deps.getJsRuntime().ensureWorker(agent.sessionId)
    this.trackSession(agent.sessionId, agent, agent.agent.getProviderTitle() || 'Session')
    this.notify()
    return agent
  }

  private async readDefaultProviderId(): Promise<string> {
    const value = getConfigValue(this.deps.runtimeRoot, SystemConfigKeys.provider, DEFAULT_PROVIDER_ID)
    return typeof value === 'string' && value.length > 0 ? value : DEFAULT_PROVIDER_ID
  }

  private async createAgentInstance(opts: { sessionFile?: string; providerId?: string }): Promise<AgentWFYAgent> {
    const { runtimeRoot, providerRegistry, getJsRuntime } = this.deps
    let providerId = opts.providerId || await this.readDefaultProviderId()

    // When restoring a session, read the file once and use the provider that created it
    let storedSession: ReturnType<typeof parseStoredSession> | undefined
    if (opts.sessionFile) {
      try {
        const raw = await readSessionFile(this.store, opts.sessionFile)
        storedSession = parseStoredSession(raw, opts.sessionFile)
        if (storedSession.providerId && providerRegistry.get(storedSession.providerId)) {
          providerId = storedSession.providerId
        }
      } catch (err) {
        console.warn('[AgentSessionManager] failed to read stored session for provider:', err)
      }
    }

    const factory = providerRegistry.get(providerId)
    if (!factory) throw new Error(`Provider '${providerId}' not found`)

    return AgentWFYAgent.create({
      createProviderSession: (config) => {
        return factory.createSession({ ...config, tools: [EXECJS_TOOL_DEFINITION] })
      },
      restoreProviderSession: (config, state) => {
        return factory.restoreSession({ ...config, tools: [EXECJS_TOOL_DEFINITION] }, state)
      },
      providerId,
      runtimeRoot,
      store: this.store,
      getJsRuntime,
      ...(opts.sessionFile ? { sessionFile: opts.sessionFile, storedSession } : {}),
    })
  }

  private trackSession(sessionId: string, agent: AgentWFYAgent, label: string): SessionEntry {
    const entry: SessionEntry = {
      agent,
      label,
      unsubscribe: () => {},
      agentEventUnsubscribe: () => {},
      wasStreaming: false,
    }
    entry.agentEventUnsubscribe = agent.subscribe((event) => {
      for (const fn of this.agentEventListeners) {
        try {
          fn(sessionId, event)
        } catch (err) {
          console.error('[AgentSessionManager] agent event listener threw:', err)
        }
      }
    })
    entry.unsubscribe = agent.subscribe(() => {
      if (entry.label === 'New session' || entry.label === 'Spawned session' || entry.label === 'sendToSession') {
        const userLabel = extractFirstUserMessage(agent.messages, 60)
        if (userLabel) {
          entry.label = userLabel
          if (sessionId === this._activeSessionId) {
            this._activeLabel = userLabel
          }
        }
      }
      // Update label when the provider generates a title (e.g. via summarization)
      const providerTitle = agent.agent.getProviderTitle()
      if (providerTitle && providerTitle !== entry.label) {
        const userLabel = extractFirstUserMessage(agent.messages, 60)
        // Only update if the provider title differs from the first-message fallback
        if (providerTitle !== userLabel) {
          entry.label = providerTitle
          if (sessionId === this._activeSessionId) {
            this._activeLabel = providerTitle
          }
        }
      }
      const wasStreaming = entry.wasStreaming
      entry.wasStreaming = agent.isStreaming
      if (wasStreaming && !agent.isStreaming) {
        this.handleStreamingFinished(sessionId, entry)
      }
      this.notify()
    })

    this.sessions.set(sessionId, entry)
    return entry
  }

  private handleStreamingFinished(sessionId: string, entry: SessionEntry): void {
    if (entry.notifyOnFinish && this.deps.notificationHost) {
      try {
        this.deps.notificationHost.show({ title: 'Agent finished', body: entry.label })
      } catch {
        // Notifications may not be supported
      }
      this.deps.notificationHost.bounce?.()
    }

    // Auto-publish response / dispose for spawned & sendToSession turns
    const shouldPublish = entry.autoPublishResponse === true
    const shouldDispose = entry.disposeOnFinish === true
    if (shouldPublish) {
      entry.autoPublishResponse = false
    }
    if (!shouldPublish && !shouldDispose) {
      return
    }

    const lastMsg = shouldPublish ? getLastAssistantMessage(entry.agent.messages) : undefined
    const lastText = lastMsg ? getTextFromDisplayMessage(lastMsg) : ''
    void this.finalizeBackgroundTurn(sessionId, entry, shouldPublish, lastText, shouldDispose).catch((err) => {
      console.error('[AgentSessionManager] finalizeBackgroundTurn failed:', err)
    })
  }

  private async finalizeBackgroundTurn(
    sessionId: string,
    entry: SessionEntry,
    shouldPublish: boolean,
    responseText: string,
    shouldDispose: boolean,
  ): Promise<void> {
    // Flush the settled transcript to disk before announcing completion or
    // disposing: subscribers reacting to `session:response:<id>` (e.g.
    // sendToSession, openSessionInChat, readSession) expect the file on disk.
    await entry.agent.flushPersist()

    if (this.sessions.get(sessionId) !== entry) return

    if (shouldPublish) {
      this.deps.busPublish(`session:response:${sessionId}`, { sessionId, response: responseText })
    }

    // Re-check after flushing & publishing: the session may have been opened
    // in chat, received a follow-up, or already been disposed.
    if (
      shouldDispose
      && entry.disposeOnFinish
      && this.sessions.get(sessionId) === entry
      && !entry.agent.isStreaming
      && sessionId !== this._activeSessionId
    ) {
      await this.disposeSession(sessionId)
    }
  }

  private async disposeSession(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId)
    if (!entry) return

    if (entry.agent.isStreaming) {
      await entry.agent.abort()
      await entry.agent.flushPersist()
      if (this.sessions.get(sessionId) !== entry) return
    }

    if (sessionId === this._activeSessionId) {
      // Keep `_activeSessionId` so the displayed session stays active and can
      // be lazy-reloaded from disk on the next message (matching loadSessionFromFile).
      this._activeMessages = [...entry.agent.messages]
      this._activeLabel = entry.label
      this._activeProviderId = entry.agent.providerId
      this._activeCanContinue = entry.agent.canContinue
      // Only interrupted turns persist their rewind point to disk — see AgentWFYAgent.persistSession.
      this._activeCanRewind = entry.agent.agent.lastTurnInterrupted && entry.agent.canRewind
    }

    this.deps.getJsRuntime().terminateWorker(sessionId)
    entry.unsubscribe()
    entry.agentEventUnsubscribe()
    entry.agent.dispose()
    this.sessions.delete(sessionId)
    this.emitSessionDisposed({ sessionId })

    this.notify()
  }

  private emitSessionDisposed(event: SessionLifecycleEvent): void {
    for (const handlers of this.sessionLifecycleListeners) {
      try {
        handlers.onDisposed?.(event)
      } catch (err) {
        console.error('[AgentSessionManager] session dispose listener threw:', err)
      }
    }
  }

  private emitSessionRemoved(event: SessionLifecycleEvent): void {
    for (const handlers of this.sessionLifecycleListeners) {
      try {
        handlers.onRemoved?.(event)
      } catch (err) {
        console.error('[AgentSessionManager] session remove listener threw:', err)
      }
    }
  }

  async listSessions(request: ListSessionsRequest = {}): Promise<SessionSummary[]> {
    const limit = request.limit ?? 20
    const offset = request.offset ?? 0
    if (!Number.isFinite(limit) || limit < 1) throw new Error('listSessions limit must be >= 1')
    if (!Number.isFinite(offset) || offset < 0) throw new Error('listSessions offset must be >= 0')

    const all = await listSessionFiles(this.store)
    const filtered = (request.since === undefined && request.until === undefined)
      ? all
      : all.filter((s) =>
          (request.since === undefined || s.updatedAt >= request.since) &&
          (request.until === undefined || s.updatedAt <= request.until))
    const page = filtered.slice(offset, offset + limit)

    return Promise.all(page.map(async (session) => {
      const meta = await readSessionMeta(this.store, session.name)
      return {
        sessionId: meta.sessionId || session.name,
        title: meta.title,
        providerId: meta.providerId,
        updatedAt: session.updatedAt,
      }
    }))
  }

  async searchSessions(request: SearchSessionsRequest): Promise<SessionMatch[]> {
    const limit = request.limit ?? 10
    const matchesPerSession = request.matchesPerSession ?? 5
    if (!Number.isFinite(limit) || limit < 1) throw new Error('searchSessions limit must be >= 1')
    if (!Number.isFinite(matchesPerSession) || matchesPerSession < 1) {
      throw new Error('searchSessions matchesPerSession must be >= 1')
    }

    const source = request.literal ? escapeRegex(request.pattern) : request.pattern
    let regex: RegExp
    try {
      regex = new RegExp(source, request.ignoreCase ? 'i' : '')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(`Invalid regex: ${msg}`)
    }

    const all = await listSessionFiles(this.store)
    const results: SessionMatch[] = []

    for (const session of all) {
      if (request.since !== undefined && session.updatedAt < request.since) continue
      if (request.until !== undefined && session.updatedAt > request.until) continue
      const match = await this.searchSessionFile(session.name, session.updatedAt, regex, matchesPerSession)
      if (match) results.push(match)
      if (results.length >= limit) break
    }

    return results
  }

  private async searchSessionFile(
    file: string,
    updatedAt: number,
    regex: RegExp,
    matchesPerSession: number,
  ): Promise<SessionMatch | null> {
    let stored: StoredSession
    try {
      const raw = await readSessionFile(this.store, file)
      stored = parseStoredSession(raw, file)
    } catch (err) {
      console.warn('[AgentSessionManager] searchSessions: skipping', file, err)
      return null
    }

    const messages = this.restoreMessages(stored, stored.providerId)
    if (messages.length === 0) return null

    const matches: SessionMatch['matches'] = []
    for (const item of displayMessagesToSearchText(messages)) {
      if (matches.length >= matchesPerSession) break
      const m = regex.exec(item.text)
      if (!m) continue
      matches.push({
        messageIndex: item.messageIndex,
        role: item.role,
        snippet: makeSnippet(item.text, m.index, m[0].length),
      })
    }
    if (matches.length === 0) return null

    return { sessionId: stored.sessionId || file, title: stored.title, updatedAt, matches }
  }

  async readSession(sessionId: string): Promise<SessionRead> {
    const sessionFile = await this.findSessionFileById(sessionId)
    if (!sessionFile) throw new Error(`Session '${sessionId}' not found`)
    const raw = await readSessionFile(this.store, sessionFile)
    const stored = parseStoredSession(raw, sessionFile)
    const providerId = stored.providerId || await this.readDefaultProviderId()
    const messages = stripBlockBinaries(this.restoreMessages(stored, providerId))
    return {
      sessionId: stored.sessionId || sessionId,
      title: stored.title,
      providerId,
      updatedAt: stored.updatedAt,
      messages,
      canContinue: (stored.lastTurnInterrupted ?? false) && messages.length > 0,
      canRewind: !!stored.rewind,
    }
  }

  async readSessionState(sessionId: string): Promise<SessionStateRead> {
    const live = this.getLiveSessionState(sessionId)
    if (live) return live
    return {
      ...await this.readSession(sessionId),
      state: null,
    }
  }

  /** Returns the live agent state reference (not a clone). Callers that
   *  serialize this must apply `stripBlockBinaries` / `sanitizeStreamingMessage`
   *  themselves. Used by the hot streaming path which needs reference identity
   *  on `state.messages` to detect when the committed-message array changed. */
  getSessionAgentState(sessionId: string): AgentState | null {
    const entry = this.findSessionEntry(sessionId)
    return entry?.agent.state ?? null
  }

  getSessionTitle(sessionId: string): string | null {
    const entry = this.findSessionEntry(sessionId)
    return entry?.label ?? null
  }

  private getLiveSessionState(sessionId: string): SessionStateRead | null {
    const entry = this.findSessionEntry(sessionId)
    if (!entry) return null
    const agentState = sanitizeAgentState(entry.agent.state)
    return {
      sessionId,
      title: entry.label || extractFirstUserMessage(entry.agent.messages, 60) || 'New session',
      providerId: entry.agent.providerId,
      updatedAt: Date.now(),
      messages: agentState.messages,
      canContinue: entry.agent.canContinue,
      canRewind: entry.agent.canRewind,
      state: agentState,
    }
  }

  private findSessionEntry(sessionId: string): SessionEntry | null {
    return this.sessions.get(sessionId) ?? null
  }

  private restoreMessages(stored: StoredSession, providerId: string): DisplayMessage[] {
    const factory = this.deps.providerRegistry.get(providerId)
    if (!factory || !stored.providerState) return []
    const session = factory.restoreSession(
      { sessionId: stored.sessionId, systemPrompt: '', tools: [] },
      stored.providerState,
    )
    try {
      return session.getDisplayMessages()
    } finally {
      session.dispose()
    }
  }

  async unloadSession(sessionId: string): Promise<void> {
    await this.disposeSession(sessionId)
  }

  private _notifyScheduled = false

  private notify(): void {
    if (this._notifyScheduled) return
    this._notifyScheduled = true
    setTimeout(() => {
      this._notifyScheduled = false
      for (const listener of this.listeners) {
        try {
          listener()
        } catch (err) {
          console.error('[AgentSessionManager] listener error', err)
        }
      }
    }, 0)
  }

  private async listSessionHistory(): Promise<SessionHistoryItem[]> {
    try {
      const sessions = await listSessionFiles(this.store)
      if (sessions.length === 0) return []

      const results = await Promise.all(sessions.map(async (session) => {
        if (!session.name.endsWith('.json')) return null
        const meta = await readSessionMeta(this.store, session.name)
        if (!meta.sessionId || !meta.title) return null
        return {
          sessionId: meta.sessionId,
          updatedAt: session.updatedAt,
          title: meta.title,
        }
      }))

      const items: SessionHistoryItem[] = results.filter((r): r is SessionHistoryItem => r !== null)
      items.sort((a, b) => b.updatedAt - a.updatedAt)
      return items
    } catch {
      return []
    }
  }

  private async findSessionFileById(sessionId: string): Promise<string | null> {
    const active = this.sessions.get(sessionId)
    if (active?.agent.sessionFile) return active.agent.sessionFile

    const sessions = await listSessionFiles(this.store)
    for (const session of sessions) {
      const meta = await readSessionMeta(this.store, session.name)
      if (meta.sessionId === sessionId) return session.name
    }
    return null
  }
}
