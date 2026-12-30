import type {
  AgentEvent,
  AgentState,
  FileContent,
  QueuedMessage,
  RewindPoint,
  TextContent,
} from './types.js'
import type {
  ProviderSession,
  DisplayMessage,
  Block,
  ToolResult,
  ToolCall,
  ErrorCategory,
  UserInput,
} from './provider_types.js'
import { truncateHead, TOOL_RESULT_MAX_CHARS } from './truncate.js'

// ── Constants ──

const MAX_RETRY_ATTEMPTS = 10
const RETRY_DELAYS = [5_000, 10_000, 20_000, 40_000, 60_000, 120_000, 180_000, 240_000, 300_000, 300_000]
const RETRYABLE_CATEGORIES = new Set<ErrorCategory>(['network', 'rate_limit', 'server'])
const WATCHDOG_TIMEOUT_MS = 90_000
const WATCHDOG_CHECK_INTERVAL_MS = 5_000
const DEFAULT_ABORT_GRACE_MS = 3_000
const FORCE_ABORT = Symbol('force_abort')

/** Detach a provider state snapshot from the live session.
 *
 *  Providers mutate their own message objects in place (tool results are pushed
 *  onto the assistant message they belong to), so the shallow copies `getState()`
 *  usually returns would keep changing under us. JSON is the right depth here:
 *  session files already store this value with `JSON.stringify`, so anything
 *  that survives a reload survives this, and anything that doesn't was never
 *  restorable anyway. */
function snapshotProviderState(state: unknown): unknown {
  return JSON.parse(JSON.stringify(state ?? null))
}

interface AgentOptions {
  initialState?: Partial<AgentState>
  providerSession: ProviderSession
  sessionId?: string
  rewindPoint?: RewindPoint | null
  lastTurnInterrupted?: boolean
  /** Rebuild a fresh ProviderSession from `state` if the active provider fails
   *  to exit its stream iterator within the abort grace window. */
  recoverSession?: (state: unknown) => ProviderSession | Promise<ProviderSession>
  /** Grace period after `abort()` before escalating a hung provider stream. */
  abortGraceMs?: number
}

export class Agent {
  private _state: AgentState = {
    systemPrompt: '',
    tools: [],
    messages: [],
    isStreaming: false,
    streamingMessage: null,
    error: undefined,
  }

  private listeners = new Set<(e: AgentEvent) => void>()
  providerSession: ProviderSession
  private followUpQueue: Array<{ text: string; files?: FileContent[] }> = []
  private runningPrompt?: Promise<void>
  private resolveRunningPrompt?: () => void
  private retryAbortController: AbortController | null = null
  private toolAbortController: AbortController | null = null
  private runAbortController: AbortController | null = null
  private userAbortRequested = false
  private _rewindPoint: RewindPoint | null = null
  private _lastTurnInterrupted = false
  private readonly recoverSession?: (state: unknown) => ProviderSession | Promise<ProviderSession>
  private readonly abortGraceMs: number

  sessionId?: string

  constructor(opts: AgentOptions) {
    if (opts.initialState) {
      Object.assign(this._state, opts.initialState)
    }
    this.providerSession = opts.providerSession
    this.sessionId = opts.sessionId
    this._rewindPoint = opts.rewindPoint ?? null
    this._lastTurnInterrupted = opts.lastTurnInterrupted ?? false
    this.recoverSession = opts.recoverSession
    this.abortGraceMs = opts.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS
  }

  get state(): AgentState {
    return this._state
  }

  /** Serializable view of the pending follow-up queue (for snapshots/UI). */
  get queuedMessages(): QueuedMessage[] {
    return this.followUpQueue.map((item) => ({
      text: item.text,
      fileCount: item.files?.length ?? 0,
    }))
  }

  /** The undo point for the most recent user turn, or null when there isn't
   *  one (fresh session, provider state that wouldn't clone, already rewound). */
  get rewindPoint(): RewindPoint | null {
    return this._rewindPoint
  }

  /** The last turn stopped short — aborted by the user or ended on an error. */
  get lastTurnInterrupted(): boolean {
    return this._lastTurnInterrupted
  }

  /** Whether the last user message can be edited, resent, or deleted now. */
  get canRewind(): boolean {
    return !this._state.isStreaming && this._rewindPoint !== null
  }

  /** Whether the provider can be asked to pick up the unfinished last turn. */
  get canContinue(): boolean {
    return !this._state.isStreaming && this._lastTurnInterrupted && this._state.messages.length > 0
  }

  subscribe(fn: (e: AgentEvent) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  setProviderSession(session: ProviderSession): void {
    this.providerSession = session
  }

  /** Take over a provider session rebuilt from {@link rewindPoint}, dropping
   *  everything that described the turn being undone. The caller disposes the
   *  session this replaces. */
  adoptRewoundSession(session: ProviderSession): void {
    this.providerSession = session
    this._state.messages = session.getDisplayMessages()
    this._state.streamingMessage = null
    this._state.error = undefined
    this._state.retryState = null
    this._state.stalledSince = null
    this._rewindPoint = null
    this._lastTurnInterrupted = false
  }

  getProviderTitle(): string {
    for (const msg of this._state.messages) {
      if (msg.role !== 'user') continue
      const block = msg.blocks.find(b => b.type === 'text')
      if (block && block.type === 'text' && block.text.trim()) {
        return block.text.trim().slice(0, 100)
      }
    }
    return ''
  }

  getProviderState(): unknown {
    return this.providerSession.getState()
  }

  replaceMessages(ms: DisplayMessage[]): void {
    this._state.messages = ms.slice()
  }

  clearMessages(): void {
    this._state.messages = []
  }

  followUp(text: string, files?: FileContent[]): void {
    const hasText = !!(text && text.trim())
    const hasFiles = !!(files && files.length > 0)
    if (!hasText && !hasFiles) return
    this.followUpQueue.push({ text, files })
    this.emit({ type: 'queue_changed' })
  }

  /** Remove a not-yet-started queued message by its index and return it, or
   *  null if the index is out of range (e.g. it already started processing). */
  removeFollowUp(index: number): UserInput | null {
    if (index < 0 || index >= this.followUpQueue.length) return null
    const [removed] = this.followUpQueue.splice(index, 1)
    this.emit({ type: 'queue_changed' })
    return { text: removed.text, ...(removed.files ? { files: removed.files } : {}) }
  }

  /** Abort the active run and return any unsent queued messages so the UI can
   *  restore them to the composer instead of dropping them. */
  abort(): UserInput[] {
    if (!this._state.isStreaming) return []
    this.userAbortRequested = true
    const unsent = this.followUpQueue.splice(0).map((item) => ({
      text: item.text,
      ...(item.files ? { files: item.files } : {}),
    }))
    if (unsent.length > 0) {
      this.emit({ type: 'queue_changed' })
    }
    this.retryAbortController?.abort()
    this.toolAbortController?.abort()
    this.runAbortController?.abort()
    try {
      this.providerSession.abort()
    } catch (err) {
      console.warn('[Agent] provider abort threw:', err)
    }
    return unsent
  }

  /** Skip the retry delay and retry immediately. */
  skipRetryDelay(): void {
    this.retryAbortController?.abort()
  }

  waitForIdle(): Promise<void> {
    return this.runningPrompt ?? Promise.resolve()
  }

  reset(): void {
    this._state.messages = []
    this._state.isStreaming = false
    this._state.streamingMessage = null
    this._state.error = undefined
    this._state.statusLine = undefined
    this._state.retryState = null
    this._state.stalledSince = null
    this.followUpQueue = []
    this._rewindPoint = null
    this._lastTurnInterrupted = false
  }

  async prompt(text: string, options?: { files?: FileContent[]; providerOptions?: Record<string, unknown> }): Promise<void> {
    if (this._state.isStreaming) {
      throw new Error('Agent is already processing a prompt.')
    }
    await this.runLoop({ text, ...(options?.files ? { files: options.files } : {}) }, options?.providerOptions)
  }

  /** Resume the unfinished last turn without adding a user message.
   *
   *  This is `ProviderSession.retry()` — the same call the automatic
   *  network-error retry makes — driven from the UI, so it needs nothing from a
   *  provider that the retry path didn't already need. */
  async continueTurn(options?: { providerOptions?: Record<string, unknown> }): Promise<void> {
    if (this._state.isStreaming) {
      throw new Error('Agent is already processing a prompt.')
    }
    if (this._state.messages.length === 0) {
      throw new Error('Nothing to continue — this session has no messages yet.')
    }
    await this.runLoop(null, options?.providerOptions)
  }

  /** Remember where the turn about to start began, so it can be undone. A
   *  provider whose state won't round-trip through JSON simply doesn't get the
   *  feature — `canRewind` stays false and everything else works as before. */
  private captureRewindPoint(session: ProviderSession, input: UserInput): void {
    try {
      this._rewindPoint = {
        providerState: snapshotProviderState(session.getState()),
        input: { text: input.text, ...(input.files ? { files: input.files } : {}) },
      }
    } catch (err) {
      console.warn('[Agent] provider state did not snapshot; editing the last message is unavailable for this session:', err)
      this._rewindPoint = null
    }
  }

  /** `input` is null for a continue turn: no user message is added and the
   *  first attempt resumes through `session.retry()`. */
  private async runLoop(input: UserInput | null, providerOptions?: Record<string, unknown>): Promise<void> {
    this.runningPrompt = new Promise((resolve) => {
      this.resolveRunningPrompt = resolve
    })
    this._state.isStreaming = true
    this._state.streamingMessage = null
    this._state.error = undefined
    this._state.retryState = null
    this._state.stalledSince = null

    const session = this.providerSession

    // Tool execution counter (supports parallel tool calls)
    let toolExecutionCount = 0
    let lastEventTime = Date.now()
    let detached = false

    this.toolAbortController = new AbortController()
    const toolSignal = this.toolAbortController.signal
    this.runAbortController = new AbortController()
    const runSignal = this.runAbortController.signal

    const executeTool = async (call: ToolCall): Promise<ToolResult> => {
      if (detached || toolSignal.aborted) {
        return { content: [{ type: 'text', text: 'Execution aborted' }], isError: true }
      }
      const tool = this._state.tools.find(t => t.name === 'execJs')
      if (!tool) {
        return { content: [{ type: 'text', text: 'execJs tool not available' }], isError: true }
      }

      toolExecutionCount++
      try {
        const { id, ...toolParams } = call
        const result = await tool.execute(id, toolParams, toolSignal)
        const contextContent = result.content.map(c => {
          if (c.type === 'text' && c.text.length > TOOL_RESULT_MAX_CHARS) {
            return { ...c, text: truncateHead(c.text) }
          }
          return c
        }) as (TextContent | FileContent)[]

        if (!detached) {
          // Insert result right after its matching exec_js block to preserve order
          const resultBlock: Block = { type: 'exec_js_result', id: call.id, content: contextContent, isError: false }
          const callIdx = streamingBlocks.findIndex(b => b.type === 'exec_js' && b.id === call.id)
          if (callIdx !== -1) {
            streamingBlocks.splice(callIdx + 1, 0, resultBlock)
          } else {
            streamingBlocks.push(resultBlock)
          }
          this.emit({ type: 'stream_update' })
        }

        return { content: contextContent, isError: false }
      } catch (err) {
        const errorText = err instanceof Error ? err.message : String(err)
        if (!detached) {
          const resultBlock: Block = { type: 'exec_js_result', id: call.id, content: [{ type: 'text', text: errorText }], isError: true }
          const callIdx = streamingBlocks.findIndex(b => b.type === 'exec_js' && b.id === call.id)
          if (callIdx !== -1) {
            streamingBlocks.splice(callIdx + 1, 0, resultBlock)
          } else {
            streamingBlocks.push(resultBlock)
          }
          this.emit({ type: 'stream_update' })
        }
        return { content: [{ type: 'text', text: errorText }], isError: true }
      } finally {
        toolExecutionCount--
      }
    }

    let streamingBlocks: Block[] = []
    // Tracks the outcome of the turn in flight; whatever it holds when the loop
    // leaves is what `canContinue` reports.
    let turnCompleted = false

    try {
      this.emit({ type: 'agent_start' })

      let currentInput = input

      while (true) {
        turnCompleted = false

        if (currentInput) {
          // Snapshot before the provider sees the message, so a rewind lands on
          // a session that never received it.
          this.captureRewindPoint(session, currentInput)

          // Add user message to local display
          const userBlocks: Block[] = [{ type: 'text', text: currentInput.text }]
          if (currentInput.files) {
            for (const f of currentInput.files) {
              userBlocks.push({ type: 'file', mimeType: f.mimeType, data: f.data })
            }
          }
          this._state.messages = [...this._state.messages, { role: 'user', blocks: userBlocks, timestamp: Date.now() }]
        }

        // Retry loop
        for (let attempt = 0; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
          if (this.userAbortRequested) {
            this.finalizeUserAbort()
            break
          }

          // Watchdog: check elapsed time via interval instead of resetting timers per event
          lastEventTime = Date.now()
          const watchdog = setInterval(() => {
            if (toolExecutionCount === 0 && Date.now() - lastEventTime > WATCHDOG_TIMEOUT_MS) {
              this._state.stalledSince ??= Date.now()
              this.emit({ type: 'stalled', elapsedMs: Date.now() - lastEventTime })
            }
          }, WATCHDOG_CHECK_INTERVAL_MS)

          // Safety net: if a provider does not exit its stream iterator within
          // `abortGraceMs` of `abort()`, detach and recover a fresh session so
          // the UI and session cannot stay wedged indefinitely.
          const forceAbort = this.createAbortGracePromise(runSignal)

          try {
            const iterable = attempt === 0 && currentInput
              ? session.stream(currentInput, executeTool, providerOptions)
              : session.retry(executeTool)
            const iterator = iterable[Symbol.asyncIterator]()

            streamingBlocks = []
            this._state.streamingMessage = { role: 'assistant', blocks: streamingBlocks, timestamp: Date.now() }

            // Clear retry state silently on first event (will be picked up by next snapshot)
            let retryCleared = !this._state.retryState

            while (true) {
              const nextPromise = iterator.next()
              const step = await Promise.race([nextPromise, forceAbort.promise])

              if (step === FORCE_ABORT) {
                detached = true
                // Prevent an unhandled rejection if the abandoned iterator fails later.
                nextPromise.catch(() => {})
                break
              }

              if (step.done) break
              const event = step.value

              lastEventTime = Date.now()
              this._state.stalledSince = null
              if (!retryCleared) {
                this._state.retryState = null
                retryCleared = true
              }

              switch (event.type) {
                case 'text_delta': {
                  const last = streamingBlocks[streamingBlocks.length - 1]
                  if (last && last.type === 'text') {
                    last.text += event.delta
                  } else {
                    streamingBlocks.push({ type: 'text', text: event.delta })
                  }
                  this.emit({ type: 'stream_update' })
                  break
                }

                case 'thinking_delta': {
                  const last = streamingBlocks[streamingBlocks.length - 1]
                  if (last && last.type === 'thinking') {
                    last.text += event.delta
                  } else {
                    streamingBlocks.push({ type: 'thinking', text: event.delta })
                  }
                  this.emit({ type: 'stream_update' })
                  break
                }

                case 'exec_js': {
                  streamingBlocks.push({ type: 'exec_js', id: event.id, description: event.description, code: event.code })
                  this.emit({ type: 'stream_update' })
                  break
                }

                case 'status_line':
                  this._state.statusLine = event.text
                  this.emit({ type: 'status_line', text: event.text })
                  break

                case 'state_changed': {
                  // When the provider has committed completed round(s) to its
                  // display transcript, adopt them now and reset the in-flight
                  // streaming buffer so the next round streams cleanly below.
                  const committed = session.getDisplayMessages()
                  if (committed.length > this._state.messages.length) {
                    this._state.messages = committed
                    streamingBlocks = []
                    this._state.streamingMessage = { role: 'assistant', blocks: streamingBlocks, timestamp: Date.now() }
                  }

                  // Mid-turn steering: at this committed boundary, hand any
                  // pending user messages to providers that implement `steer`.
                  if (
                    !this.userAbortRequested
                    && !detached
                    && typeof session.steer === 'function'
                    && this.followUpQueue.length > 0
                  ) {
                    const steers = this.followUpQueue.splice(0)
                    for (const item of steers) {
                      const steerInput: UserInput = {
                        text: item.text,
                        ...(item.files ? { files: item.files } : {}),
                      }
                      // Snapshot just before each steered message so editing or
                      // deleting the last user message rolls back cleanly to
                      // right before it rather than dropping earlier rounds.
                      this.captureRewindPoint(session, steerInput)
                      session.steer(steerInput)
                    }
                    this._state.messages = session.getDisplayMessages()
                    streamingBlocks = []
                    this._state.streamingMessage = { role: 'assistant', blocks: streamingBlocks, timestamp: Date.now() }
                    this.emit({ type: 'queue_changed' })
                  }

                  this.emit({ type: 'state_changed' })
                  break
                }
              }
            }

            // Iterator completed — or we detached after the abort grace period
            clearInterval(watchdog)
            forceAbort.cancel()
            this._state.streamingMessage = null

            if (detached) {
              await this.recoverHungSession(session)
              this.finalizeUserAbort()
              break
            }

            // Provider is the source of truth for committed display messages
            this._state.messages = session.getDisplayMessages()
            // Providers end an aborted stream by returning, not by throwing, so
            // a clean iterator finish alone doesn't mean the turn ran to the end.
            turnCompleted = !this.userAbortRequested
            this.emit({ type: 'agent_end' })
            break // exit retry loop

          } catch (err) {
            clearInterval(watchdog)
            forceAbort.cancel()
            this._state.streamingMessage = null

            if (this.userAbortRequested) {
              this.finalizeUserAbort()
              break
            }

            // Check if error is retryable (duck typing for plugin errors)
            const category = (err as { category?: string })?.category as ErrorCategory | undefined
            const retryAfterMs = (err as { retryAfterMs?: number })?.retryAfterMs

            if (category && RETRYABLE_CATEGORIES.has(category) && attempt < MAX_RETRY_ATTEMPTS) {
              const delay = retryAfterMs ?? RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)]
              this._state.retryState = {
                attempt: attempt + 1,
                maxAttempts: MAX_RETRY_ATTEMPTS,
                nextRetryAt: Date.now() + delay,
                lastError: (err as Error)?.message || String(err),
                category,
              }
              this.emit({
                type: 'retry_scheduled',
                attempt: attempt + 1,
                maxAttempts: MAX_RETRY_ATTEMPTS,
                delayMs: delay,
                error: (err as Error)?.message || String(err),
                category,
              })

              try {
                await this.retrySleep(delay)
              } catch {
                // skipRetryDelay or abort — userAbortRequested distinguishes them below
              }

              // Sync display with provider's committed messages so completed
              // turns remain visible during the retry instead of disappearing.
              this._state.messages = session.getDisplayMessages()

              if (this.userAbortRequested) {
                this.finalizeUserAbort()
                break
              }

              this.emit({ type: 'retry_attempt', attempt: attempt + 1, maxAttempts: MAX_RETRY_ATTEMPTS })
              continue
            }

            // Non-retryable or retries exhausted — add error to display
            const errorText = (err as Error)?.message || String(err)
            streamingBlocks.push({ type: 'error', text: errorText })
            const errorMessage: DisplayMessage = {
              role: 'assistant',
              blocks: streamingBlocks,
              timestamp: Date.now(),
            }
            // Start from provider's committed messages so completed turns are shown
            this._state.messages = [...session.getDisplayMessages(), errorMessage]
            this.emit({ type: 'agent_end' })
            break // exit retry loop
          }
        }

        // Never drain follow-ups after a user abort or forced recovery
        if (this.userAbortRequested || detached) break

        // Check for queued follow-up messages
        const nextFollowUp = this.followUpQueue.shift()
        if (!nextFollowUp) break
        this.emit({ type: 'queue_changed' })
        currentInput = {
          text: nextFollowUp.text,
          ...(nextFollowUp.files ? { files: nextFollowUp.files } : {}),
        }
      }
    } catch (err) {
      this._state.error = (err as Error)?.message || String(err)
      this.emit({ type: 'agent_end' })
    } finally {
      this._state.isStreaming = false
      this._state.streamingMessage = null
      this._state.retryState = null
      this._state.stalledSince = null
      this._lastTurnInterrupted = !turnCompleted
      this.toolAbortController = null
      this.runAbortController = null
      this.userAbortRequested = false
      this.emit({ type: 'agent_idle' })
      this.resolveRunningPrompt?.()
      this.runningPrompt = undefined
      this.resolveRunningPrompt = undefined
    }
  }

  /** Returns a promise that resolves to `FORCE_ABORT` `abortGraceMs` after
   *  `signal` aborts, plus a `cancel()` handle to clear listeners and timers. */
  private createAbortGracePromise(signal: AbortSignal): {
    promise: Promise<typeof FORCE_ABORT>
    cancel: () => void
  } {
    let timer: ReturnType<typeof setTimeout> | null = null
    let onAbort: (() => void) | null = null

    const promise = new Promise<typeof FORCE_ABORT>((resolve) => {
      const arm = () => {
        if (timer !== null) return
        timer = setTimeout(() => {
          timer = null
          resolve(FORCE_ABORT)
        }, this.abortGraceMs)
      }
      if (signal.aborted) {
        arm()
        return
      }
      onAbort = arm
      signal.addEventListener('abort', onAbort, { once: true })
    })

    const cancel = () => {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort)
        onAbort = null
      }
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }

    return { promise, cancel }
  }

  /** Tear down a provider session that did not exit after `abort()` and replace
   *  it via `recoverSession` so future turns never race with the abandoned run. */
  private async recoverHungSession(hungSession: ProviderSession): Promise<void> {
    let stateSnapshot: unknown = null
    let hasSnapshot = false
    try {
      stateSnapshot = snapshotProviderState(hungSession.getState())
      hasSnapshot = true
    } catch (err) {
      console.warn('[Agent] failed to snapshot hung provider session before dispose:', err)
    }

    if (!hasSnapshot && this._rewindPoint) {
      try {
        stateSnapshot = snapshotProviderState(this._rewindPoint.providerState)
        hasSnapshot = true
      } catch {
        // leave null
      }
    }

    try {
      hungSession.dispose()
    } catch (err) {
      console.warn('[Agent] error disposing hung provider session:', err)
    }

    if (!this.recoverSession) return

    try {
      const replacement = await this.recoverSession(hasSnapshot ? stateSnapshot : null)
      if (this.providerSession === hungSession) {
        this.providerSession = replacement
      } else {
        replacement.dispose()
      }
    } catch (err) {
      console.error('[Agent] failed to restore replacement provider session after hung abort:', err)
    }
  }

  private finalizeUserAbort(): void {
    this._state.messages = this.providerSession.getDisplayMessages()
    this._state.retryState = null
    this.emit({ type: 'agent_end' })
  }

  private retrySleep(ms: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.retryAbortController = new AbortController()
      const signal = this.retryAbortController.signal
      const timer = setTimeout(() => { this.retryAbortController = null; resolve() }, ms)
      signal.addEventListener('abort', () => {
        clearTimeout(timer)
        this.retryAbortController = null
        reject(new Error('retry sleep aborted'))
      }, { once: true })
    })
  }

  private emit(e: AgentEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(e)
      } catch (err) {
        console.error('[Agent] listener error:', err)
      }
    }
  }
}
