/**
 * Built-in OpenAI-compatible provider.
 * Handles OpenRouter, DeepSeek, Groq, and any OpenAI-compatible API.
 * Runs in the main process with Node.js fetch().
 */
import type {
  ProviderFactory,
  ProviderSession,
  ProviderSessionConfig,
  DisplayMessage,
  Block,
  TextContent,
  FileContent,
  UserInput,
  ToolExecutor,
  StreamEvent,
} from '../agent/provider_types.js'
import { ProviderError } from '../agent/provider_types.js'
import { parseSSE } from '../agent/streaming/sse.js'
import { OPENAI_COMPATIBLE_PREFIX, SystemConfigKeys } from '../system-config/keys.js'

// ── Context compaction ──

const COMPACTION_SYSTEM_PROMPT = 'You are a conversation summarizer. Produce a concise, structured summary that another LLM will use to continue the work. Never refuse, never add commentary.'

const COMPACTION_PROMPT = `Summarize the conversation above into a structured context checkpoint. Use this format:

## Goal
[What the user is trying to accomplish]

## Progress
- [x] [Completed tasks]
- [ ] [In-progress tasks]

## Key Decisions
- [Important decisions and rationale]

## Next Steps
1. [What should happen next]

## Critical Context
- [File paths, function names, data, or references needed to continue]

Be concise. Preserve exact file paths, function names, and error messages.`

const COMPACTION_UPDATE_PROMPT = `The messages above are NEW conversation messages since the last summary. Update the existing summary provided in <previous-summary> tags.

RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from in-progress to completed when done
- UPDATE Next Steps based on what was accomplished
- If something is no longer relevant, remove it

Use the same format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Progress
- [x] [Include previously done items AND newly completed items]
- [ ] [Current work — update based on progress]

## Key Decisions
- [Preserve all previous, add new]

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Be concise. Preserve exact file paths, function names, and error messages.`

function serializeMessages(messages: InternalMessage[]): string {
  const parts: string[] = []
  for (const msg of messages) {
    if (msg.role === 'system') continue
    const role = msg.role === 'assistant' ? 'Assistant' : msg.role === 'tool' ? 'Tool Result' : 'User'
    const content = typeof msg.content === 'string' ? msg.content
      : Array.isArray(msg.content)
        ? (msg.content as Array<{ type?: string; text?: string }>).filter(c => c.type === 'text' || c.text).map(c => c.text ?? '').join('\n')
        : String(msg.content ?? '')
    if (content) parts.push(`${role}: ${content.slice(0, 2000)}`)
  }
  return parts.join('\n\n')
}

// ── Context overflow detection ──

function isContextOverflow(responseText: string): boolean {
  try {
    const body = JSON.parse(responseText)
    const err = body?.error
    return err?.code === 'context_length_exceeded'
  } catch {
    return false
  }
}

// ── Retry ──

const MAX_RETRIES = 2
const INITIAL_DELAY_MS = 500

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status === 529 || status >= 500
}

function getRetryDelay(attempt: number): number {
  const base = INITIAL_DELAY_MS * Math.pow(2, attempt)
  return base + Math.random() * base * 0.5
}

function retrySleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    if (!signal) return
    if (signal.aborted) { clearTimeout(timer); reject(new Error('aborted')); return }
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')) }, { once: true })
  })
}

// ── Thinking display ──

/** With thinking hidden there are no per-token updates to display, so the
 *  status line carries a running estimate instead. Emitted on a timer, not per
 *  token — and far enough apart to stay under the agent's stall watchdog. */
const THINKING_KEEPALIVE_MS = 30_000

function formatTokenCount(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(tokens)
}

// ── Token usage ──

/** Usage reported by the most recent completed request. Kept per session (not
 *  per process) so the status line describes the conversation being viewed. */
interface SessionUsage {
  inputTokens: number
  outputTokens: number
  cachedTokens: number
}

function emptyUsage(): SessionUsage {
  return { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }
}

function readTokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

/** Read the OpenAI-compatible `usage` object. Besides `prompt_tokens` and
 *  `completion_tokens`, accept the cache counters some backends use instead of
 *  `prompt_tokens_details.cached_tokens` (DeepSeek reports
 *  `prompt_cache_hit_tokens`). `prompt_tokens` already includes cached input,
 *  so the cached count is a subset to display, not an addition to the context
 *  size. */
function parseUsage(raw: unknown): SessionUsage | null {
  if (!raw || typeof raw !== 'object') return null
  const usage = raw as Record<string, unknown>
  const completionTokens = readTokenCount(usage.completion_tokens)
  let inputTokens = readTokenCount(usage.prompt_tokens)
  if (inputTokens === 0) {
    const totalTokens = readTokenCount(usage.total_tokens)
    if (totalTokens > completionTokens) inputTokens = totalTokens - completionTokens
  }
  if (inputTokens === 0 && completionTokens === 0) return null

  const details = usage.prompt_tokens_details
  const cachedTokens =
    (details && typeof details === 'object'
      ? readTokenCount((details as Record<string, unknown>).cached_tokens)
      : 0)
    || readTokenCount(usage.prompt_cache_hit_tokens)
    || readTokenCount(usage.cached_tokens)

  return {
    inputTokens,
    outputTokens: completionTokens,
    // Defensive: a cache counter larger than the prompt would make the status
    // line look wrong, and every backend reports it as a subset anyway.
    cachedTokens: inputTokens > 0 ? Math.min(cachedTokens, inputTokens) : 0,
  }
}

// ── Internal message types (OpenAI format) ──

interface InternalMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content?: unknown
  reasoning_content?: string
  tool_calls?: unknown[]
  tool_call_id?: string
}

interface ToolCallEntry {
  id: string
  name: string
  arguments: string
}

interface PendingToolCall {
  id: string
  name: string
  description: string
  code: string
  timeoutMs?: number
}

/** Repair a message array the API will refuse to accept.
 *
 *  Every assistant message that carries `tool_calls` must be followed by one
 *  `tool` message per id, before any other message — otherwise the request fails
 *  with "An assistant message with 'tool_calls' must be followed by tool messages
 *  responding to each 'tool_call_id'". Two things can put a session in that
 *  shape: an older build of `addToolResult` interleaved a synthesized image
 *  message between two tool replies, and a process that dies mid-round can
 *  persist a block whose replies never arrived. Either way the bad history is
 *  permanent — every later request resends it — so repair it on restore and
 *  again when building a request body.
 *
 *  A well-formed array comes back with the same messages in the same order. */
export function sanitizeToolCallSequence(messages: InternalMessage[]): InternalMessage[] {
  const out: InternalMessage[] = []
  // Replies this walk has already placed, either because they followed their
  // block or because they were pulled forward to it.
  const placed = new Set<number>()

  for (let i = 0; i < messages.length; i++) {
    if (placed.has(i)) continue
    const msg = messages[i]

    // A tool reply with no tool_calls block of its own can never be sent.
    if (msg.role === 'tool') {
      console.warn('[openai-compatible] dropping orphan tool message', msg.tool_call_id)
      continue
    }

    out.push(msg)
    const calls = msg.role === 'assistant' && Array.isArray(msg.tool_calls) ? msg.tool_calls : null
    if (!calls || calls.length === 0) continue

    const ids = (calls as Array<{ id?: string }>).map(tc => tc.id ?? '')
    // Collect this block's replies from wherever they ended up: the contiguous
    // run first, then anything further ahead that answers one of these ids.
    // Stop at the next tool_calls block so its replies stay its own.
    const replies = new Map<string, InternalMessage>()
    for (let j = i + 1; j < messages.length && replies.size < ids.length; j++) {
      if (placed.has(j)) continue
      const candidate = messages[j]
      if (candidate.role === 'assistant' && Array.isArray(candidate.tool_calls) && candidate.tool_calls.length > 0) break
      if (candidate.role !== 'tool') continue
      const id = candidate.tool_call_id ?? ''
      if (!ids.includes(id) || replies.has(id)) continue
      replies.set(id, candidate)
      placed.add(j)
    }

    for (const id of ids) {
      const reply = replies.get(id)
      if (reply) out.push(reply)
      else {
        console.warn('[openai-compatible] tool call never got a result; sending a placeholder', id)
        out.push({ role: 'tool', tool_call_id: id, content: '(tool result missing)' })
      }
    }
  }

  return out
}

// ── OpenAI-compatible provider session ──


interface ProviderConfigSnapshot {
  baseUrl: string
  modelId: string
  apiKey: string
  reasoning: string | undefined
  /** Display-only: thinking stays in the API history and in `getState()`, it is
   *  just left out of `getDisplayMessages()`. */
  hideThinking: boolean
}

class OpenAICompatibleSession implements ProviderSession {
  private messages: InternalMessage[] = []
  private displayMessages: DisplayMessage[] = []
  private abortController: AbortController | null = null
  private config: ProviderSessionConfig
  private providerConfig: ProviderConfigSnapshot
  private _partialDisplayMessage: DisplayMessage | null = null
  /** How much of `messages` belongs to a completed round trip. Everything past
   *  it is an assistant turn whose tool calls never got answered — a shape the
   *  API rejects — so that is exactly what an interrupted stream discards. */
  private _committedLength = 0
  /** Survives across round trips, unlike `abortController` — each round builds
   *  a fresh one, so a stop that lands between rounds would otherwise be lost. */
  private _abortRequested = false
  /** Set by `steer()` during a `state_changed` yield so a turn that was about
   *  to finish continues into a new round to answer the steered message. */
  private _steered = false
  /** Usage from the most recently completed request, shown in the status line. */
  private usage: SessionUsage = emptyUsage()

  constructor(
    config: ProviderSessionConfig,
    providerConfig: ProviderConfigSnapshot,
    initialMessages?: InternalMessage[],
    initialDisplayMessages?: DisplayMessage[],
  ) {
    this.config = config
    this.providerConfig = providerConfig
    if (initialMessages) {
      this.messages = [{ role: 'system', content: config.systemPrompt }, ...initialMessages]
    } else {
      this.messages.push({ role: 'system', content: config.systemPrompt })
    }
    if (initialDisplayMessages) {
      this.displayMessages = initialDisplayMessages.slice()
    }
    // Repair history saved by a build that could interleave files between tool
    // replies, or by a process that died mid-round. Doing it here means the
    // healed shape is what this session persists from now on.
    this.messages = sanitizeToolCallSequence(this.messages)
    this._committedLength = this.messages.length
  }

  async *stream(input: UserInput, executeTool: ToolExecutor): AsyncIterable<StreamEvent> {
    this._abortRequested = false
    this._steered = false
    this.addUserMessage(input.text, input.files)
    this._committedLength = this.messages.length
    yield* this.doStream(executeTool)
  }

  async *retry(executeTool: ToolExecutor): AsyncIterable<StreamEvent> {
    this._abortRequested = false
    this._steered = false
    this.discardPartialResponse()
    yield* this.doStream(executeTool)
  }

  steer(input: UserInput): void {
    this.addUserMessage(input.text, input.files)
    this._committedLength = this.messages.length
    this._steered = true
  }

  abort(): void {
    this._abortRequested = true
    this._steered = false
    this.abortController?.abort()
  }

  getDisplayMessages(): DisplayMessage[] {
    if (!this.providerConfig.hideThinking) return this.displayMessages.slice()
    // Filter on the way out, never in `displayMessages` itself: the raw blocks
    // are what `getState()` persists and what the retry/abort bookkeeping
    // indexes, so the stored transcript stays complete either way. Messages
    // without thinking pass through untouched instead of being cloned.
    return this.displayMessages.map((msg) => {
      if (msg.role !== 'assistant' || !msg.blocks.some(b => b.type === 'thinking')) return msg
      return { ...msg, blocks: msg.blocks.filter(b => b.type !== 'thinking') }
    })
  }

  getState(): unknown {
    // Exclude the system prompt (first message) — it's re-added on restore
    return {
      messages: this.messages.slice(1),
      displayMessages: this.displayMessages.slice(),
    }
  }

  dispose(): void {
    this.abort()
  }

  // ── Private helpers ──

  private getEffectiveModelId(): string {
    return this.providerConfig.modelId
  }

  private buildStatusLine(): string {
    const parts: string[] = [this.getEffectiveModelId()]
    if (this.providerConfig.reasoning) {
      parts.push(this.providerConfig.reasoning)
    }
    // Same shape as the Anthropic provider's status line: context size for the
    // last request, how much of its input was cached, and output tokens. The
    // usage object only arrives at the end of a stream, so these fields stay
    // at the previous turn's values while the next one is in flight.
    if (this.usage.inputTokens > 0) {
      parts.push(`ctx: ${formatTokenCount(this.usage.inputTokens + this.usage.outputTokens)}`)
      if (this.usage.cachedTokens > 0) {
        parts.push(`cache: ${formatTokenCount(this.usage.cachedTokens)}`)
      }
      if (this.usage.outputTokens > 0) {
        parts.push(`+${formatTokenCount(this.usage.outputTokens)}`)
      }
    }
    return parts.join(' · ')
  }

  private addUserMessage(text: string, files?: FileContent[]): void {
    // Build user content
    const content: unknown[] = [{ type: 'text', text }]
    if (files) {
      for (const f of files) {
        if (f.mimeType.startsWith('image/')) {
          content.push({
            type: 'image_url',
            image_url: { url: `data:${f.mimeType};base64,${f.data}` },
          })
        }
      }
    }
    this.messages.push({ role: 'user', content })

    // Add to display messages
    const blocks: Block[] = [{ type: 'text', text }]
    if (files) {
      for (const f of files) {
        blocks.push({ type: 'file', mimeType: f.mimeType, data: f.data })
      }
    }
    this.displayMessages.push({ role: 'user', blocks, timestamp: Date.now() })
  }

  private discardPartialResponse(): void {
    // Remove partial display message from failed attempt
    if (this._partialDisplayMessage) {
      const idx = this.displayMessages.indexOf(this._partialDisplayMessage)
      if (idx !== -1) this.displayMessages.splice(idx, 1)
      this._partialDisplayMessage = null
    }
    // Rewind to the last completed round trip. Tool calls that already ran keep
    // their results, so resuming continues the turn rather than re-executing
    // side effects — which also makes the automatic error retry cheaper.
    const floor = Math.max(1, Math.min(this._committedLength, this.messages.length))
    if (this.messages.length > floor) {
      this.messages.length = floor
    }
  }

  /** Append one tool reply and show it on the assistant message that asked for
   *  it. Files from the result are *not* handled here — see
   *  {@link addFilesAsUserMessage} for why they have to wait until the whole
   *  block is answered. */
  private addToolResult(id: string, content: (TextContent | FileContent)[], isError: boolean): void {
    const textParts = content
      .filter((c): c is TextContent => c.type === 'text')
      .map(c => c.text)
    this.messages.push({
      role: 'tool',
      tool_call_id: id,
      content: textParts.join('\n'),
    })

    // Add exec_js_result block to last assistant display message
    const lastAssistant = this.displayMessages.length > 0
      ? this.displayMessages[this.displayMessages.length - 1]
      : null
    if (lastAssistant && lastAssistant.role === 'assistant') {
      lastAssistant.blocks.push({ type: 'exec_js_result', id, content, isError })
    }
  }

  /** Files a tool produced ride in a user message, because the tool role only
   *  carries text.
   *
   *  This must run after every reply in the block has been added: the API
   *  requires a `tool_calls` message to be followed by its tool replies and
   *  nothing else, so a file message pushed between two replies makes the
   *  request — and every later request that resends the history — invalid. */
  private addFilesAsUserMessage(files: FileContent[]): void {
    const fileBlocks: unknown[] = []
    for (const f of files) {
      if (f.mimeType.startsWith('image/')) {
        fileBlocks.push({
          type: 'image_url',
          image_url: { url: `data:${f.mimeType};base64,${f.data}` },
        })
      } else {
        fileBlocks.push({
          type: 'text',
          text: `[Attached file (${f.mimeType}) — not supported by this provider]`,
        })
      }
    }
    this.messages.push({ role: 'user', content: fileBlocks })
  }

  private async *doStream(executeTool: ToolExecutor): AsyncGenerator<StreamEvent> {
    if (this._abortRequested) return
    this.abortController = new AbortController()
    const signal = this.abortController.signal

    const apiKey = this.providerConfig.apiKey ?? ''
    const baseUrl = this.providerConfig.baseUrl.replace(/\/v1\/?$/, '')
    const modelId = this.getEffectiveModelId()
    const url = `${baseUrl}/v1/chat/completions`

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    }

    const body: Record<string, unknown> = {
      model: modelId,
      // Re-sanitized per request, not just at construction: a round that dies
      // between the assistant message and its replies leaves this session's
      // array invalid until the guard above sees it, and nothing else checks.
      messages: sanitizeToolCallSequence(this.messages),
      tools: this.config.tools.map(t => ({ type: 'function', function: t })),
      stream: true,
      stream_options: { include_usage: true },
    }

    if (this.providerConfig.reasoning) {
      body.reasoning = { effort: this.providerConfig.reasoning }
    }

    yield { type: 'status_line', text: this.buildStatusLine() }

    const bodyJson = JSON.stringify(body)
    let response: Response | undefined
    let lastError: string | undefined
    let lastStatus: number | undefined

    // Provider-level retry for transient HTTP errors
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (attempt > 0) {
        try {
          await retrySleep(getRetryDelay(attempt - 1), signal)
        } catch {
          return // aborted during retry sleep
        }
      }

      try {
        response = await fetch(url, { method: 'POST', headers, body: bodyJson, signal })
      } catch (err) {
        if (signal.aborted) return
        lastError = err instanceof Error ? err.message : String(err)
        continue
      }

      if (response.ok) {
        lastError = undefined
        break
      }

      lastStatus = response.status
      if (!isRetryableStatus(response.status)) {
        const text = await response.text().catch(() => '')

        // Context overflow — try compaction
        if (isContextOverflow(text)) {
          if (await this.compactMessages()) {
            yield { type: 'state_changed' }
            yield* this.doStream(executeTool)
            return
          }
          throw new ProviderError(
            `Context overflow: ${text || response.statusText}`,
            'context_overflow',
          )
        }

        // Auth errors
        if (response.status === 401 || response.status === 403) {
          throw new ProviderError(
            `API key is missing or invalid. [Open Settings](/view/${OPENAI_COMPATIBLE_PREFIX}.settings-view) to add a valid API key.`,
            'auth',
          )
        }

        // Other non-retryable
        throw new ProviderError(
          `OpenAI API error (${response.status}): ${text || response.statusText}`,
          'invalid_request',
        )
      }

      lastError = `OpenAI API error (${response.status}): ${await response.text().catch(() => response!.statusText)}`
    }

    // Provider retry exhausted
    if (lastError || !response?.ok) {
      const category = lastStatus === 429 ? 'rate_limit' as const
        : lastStatus && lastStatus >= 500 ? 'server' as const
        : 'network' as const
      throw new ProviderError(lastError ?? 'Request failed', category)
    }

    // Parse SSE stream
    let assistantText = ''
    let thinkingText = ''
    const toolCalls = new Map<number, ToolCallEntry>()
    const pendingTools: PendingToolCall[] = []
    // The final chunk of an OpenAI stream carries usage, usually with an empty
    // `choices` array. Keep the last well-formed one this request reported.
    let requestUsage: SessionUsage | null = null
    const hideThinking = this.providerConfig.hideThinking
    let lastThinkingKeepaliveAt = Date.now()

    try {
      for await (const sseEvent of parseSSE(response)) {
        if (sseEvent.data === '[DONE]') break

        let chunk: Record<string, unknown>
        try {
          chunk = JSON.parse(sseEvent.data)
        } catch {
          continue
        }

        // Usage
        if (chunk.usage) {
          requestUsage = parseUsage(chunk.usage) ?? requestUsage
        }

        const choices = chunk.choices as Array<{ delta: Record<string, unknown>; finish_reason?: string }> | undefined
        const choice = choices?.[0]
        if (!choice) continue

        const delta = choice.delta

        // Text content
        if (delta.content && typeof delta.content === 'string') {
          assistantText += delta.content
          yield { type: 'text_delta', delta: delta.content }
        }

        // Reasoning content
        if (delta.reasoning_content && typeof delta.reasoning_content === 'string') {
          thinkingText += delta.reasoning_content
          if (!hideThinking) {
            yield { type: 'thinking_delta', delta: delta.reasoning_content }
          } else if (Date.now() - lastThinkingKeepaliveAt >= THINKING_KEEPALIVE_MS) {
            // Nothing is displayed per token, so report progress instead of
            // letting the turn look stalled.
            lastThinkingKeepaliveAt = Date.now()
            const estimatedTokens = Math.round(thinkingText.length / 4)
            yield {
              type: 'status_line',
              text: `${this.buildStatusLine()} · +~${formatTokenCount(estimatedTokens)} thinking`,
            }
          }
        }

        // Tool calls
        const tcDeltas = delta.tool_calls as Array<{
          index: number
          id?: string
          function?: { name?: string; arguments?: string }
        }> | undefined
        if (tcDeltas) {
          for (const tc of tcDeltas) {
            let entry = toolCalls.get(tc.index)
            if (!entry) {
              entry = { id: tc.id ?? '', name: tc.function?.name ?? '', arguments: '' }
              toolCalls.set(tc.index, entry)
            } else {
              if (tc.id) entry.id = tc.id
              if (tc.function?.name) entry.name += tc.function.name
            }
            if (tc.function?.arguments) {
              entry.arguments += tc.function.arguments
            }
          }
        }
      }
    } catch (err) {
      if (signal.aborted) return
      // SSE parse error or idle timeout — classify and throw
      const message = err instanceof Error ? err.message : String(err)
      throw new ProviderError(message, 'network')
    }

    // Keep the usage even while the turn continues with a tool round: the next
    // request's status line (and its thinking keepalives) should show it.
    if (requestUsage) this.usage = requestUsage

    // Finalize tool calls
    for (const entry of toolCalls.values()) {
      let args: Record<string, unknown> = {}
      try {
        args = JSON.parse(entry.arguments)
      } catch {
        // empty
      }

      pendingTools.push({
        id: entry.id,
        name: entry.name,
        description: typeof args.description === 'string' ? args.description : 'Executing code',
        code: typeof args.code === 'string' ? args.code : '',
        ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
      })
    }

    // Build and push assistant internal message
    const assistantMsg: InternalMessage = { role: 'assistant' }
    if (assistantText) {
      assistantMsg.content = assistantText
    }
    // Some providers (e.g. DeepSeek thinking mode) require reasoning_content
    // to be echoed back on subsequent requests.
    if (thinkingText) {
      assistantMsg.reasoning_content = thinkingText
    }
    if (toolCalls.size > 0) {
      assistantMsg.tool_calls = Array.from(toolCalls.values()).map(tc => ({
        id: tc.id,
        type: 'function',
        function: {
          name: tc.name,
          arguments: tc.arguments,
        },
      }))
    }
    this.messages.push(assistantMsg)

    // Build assistant display message
    const blocks: Block[] = []
    if (thinkingText) {
      blocks.push({ type: 'thinking', text: thinkingText })
    }
    if (assistantText) {
      blocks.push({ type: 'text', text: assistantText })
    }
    for (const pt of pendingTools) {
      blocks.push({ type: 'exec_js', id: pt.id, description: pt.description, code: pt.code })
    }
    const displayMsg: DisplayMessage = { role: 'assistant', blocks, timestamp: Date.now() }
    this.displayMessages.push(displayMsg)
    this._partialDisplayMessage = pendingTools.length > 0 ? displayMsg : null

    // Update status line with the usage this request reported
    if (this.usage.inputTokens > 0) {
      yield { type: 'status_line', text: this.buildStatusLine() }
    }

    // Execute tools if any
    if (pendingTools.length > 0) {
      // Yield exec_js for all tools (so UI shows them)
      for (const pt of pendingTools) {
        yield { type: 'exec_js', id: pt.id, description: pt.description, code: pt.code }
      }

      // Execute tools in parallel
      const results = await Promise.all(
        pendingTools.map(pt => executeTool(pt)),
      )

      if (signal.aborted) {
        this.discardPartialResponse()
        return
      }

      // Process results. Every tool reply for the block goes in first — the API
      // rejects a block that has anything other than tool replies before its
      // last reply — and only then do any files become a user message.
      const carriedFiles: FileContent[] = []
      for (let i = 0; i < pendingTools.length; i++) {
        const result = results[i]
        this.addToolResult(pendingTools[i].id, result.content, result.isError)
        for (const c of result.content) {
          if (c.type === 'file') carriedFiles.push(c)
        }
      }
      if (carriedFiles.length > 0) {
        this.addFilesAsUserMessage(carriedFiles)
      }
      this._partialDisplayMessage = null
      this._committedLength = this.messages.length
      this._steered = false

      yield { type: 'state_changed' }
      this._steered = false

      // Continue streaming with tool results (and any steered user messages)
      yield* this.doStream(executeTool)
      return
    }

    // No pending tools — done unless a user message steered in on `state_changed`.
    this._partialDisplayMessage = null
    this._committedLength = this.messages.length
    this._steered = false
    yield { type: 'state_changed' }
    if (this._steered && !this._abortRequested) {
      this._steered = false
      yield* this.doStream(executeTool)
    }
  }

  private async compactMessages(): Promise<boolean> {
    // messages[0] is always the system prompt
    if (this.messages.length <= 7) return false

    const keepFromEnd = Math.max(6, Math.ceil((this.messages.length - 1) / 2))
    let splitIdx = this.messages.length - keepFromEnd
    if (splitIdx < 2) return false
    // Find a user message that starts a new turn
    while (splitIdx < this.messages.length) {
      const msg = this.messages[splitIdx]
      if (msg.role === 'user') break
      splitIdx++
    }
    // Don't split right after an assistant with tool_calls
    while (splitIdx > 1 && this.messages[splitIdx - 1]?.role === 'tool') {
      splitIdx--
    }
    if (splitIdx > 1 && this.messages[splitIdx - 1]?.role === 'assistant') {
      splitIdx--
    }
    if (splitIdx < 2 || splitIdx >= this.messages.length - 2) return false

    const oldMessages = this.messages.slice(1, splitIdx)
    const keptMessages = this.messages.slice(splitIdx)

    let previousSummary: string | undefined
    if (oldMessages.length > 0 && typeof oldMessages[0].content === 'string'
      && oldMessages[0].content.startsWith('[Context compacted')) {
      previousSummary = oldMessages[0].content
    }

    let summary: string
    try {
      const apiKey = this.providerConfig.apiKey ?? ''
      const baseUrl = this.providerConfig.baseUrl.replace(/\/v1\/?$/, '')
      const conversationText = serializeMessages(oldMessages)
      let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`
      if (previousSummary) {
        promptText += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`
        promptText += COMPACTION_UPDATE_PROMPT
      } else {
        promptText += COMPACTION_PROMPT
      }

      const response = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: this.providerConfig.modelId,
          messages: [
            { role: 'system', content: COMPACTION_SYSTEM_PROMPT },
            { role: 'user', content: promptText },
          ],
          max_tokens: 4096,
        }),
      })

      if (!response.ok) {
        console.error('[openai-compatible] Compaction summarization failed:', response.status)
        return false
      }

      const result = await response.json() as { choices?: Array<{ message?: { content?: string } }> }
      summary = result.choices?.[0]?.message?.content ?? ''
    } catch (err) {
      console.error('[openai-compatible] Compaction summarization error:', err)
      return false
    }

    if (!summary) return false

    const compactionText = `[Context compacted — ${oldMessages.length} earlier messages summarized]\n\n${summary}`
    this.messages = [
      this.messages[0], // system prompt
      { role: 'user', content: compactionText },
      { role: 'assistant', content: 'Understood, I have the context from the summary. Continuing.' },
      ...keptMessages,
    ]
    this._committedLength = this.messages.length
    this.displayMessages.push({
      role: 'assistant',
      blocks: [{ type: 'text', text: compactionText }],
      timestamp: Date.now(),
    })
    return true
  }


}

// ── Provider config and factory ──

const OPENAI_COMPATIBLE_PROVIDER_ID = 'openai-compatible'
const DEFAULT_MODEL_ID = 'deepseek/deepseek-v3.2'
const DEFAULT_BASE_URL = 'https://openrouter.ai/api'

interface ConfigAccessors {
  getConfig(key: string, fallback?: unknown): unknown
  setConfig(key: string, value: unknown): void
}

export function createOpenAICompatibleFactory(
  configAccessors: ConfigAccessors,
): ProviderFactory {
  const { getConfig } = configAccessors

  function readProviderConfig(): { baseUrl: string; modelId: string; apiKey: string; reasoning: string | undefined; hideThinking: boolean } {
    const hideThinking = getConfig(SystemConfigKeys.openaiCompatibleProviderHideThinking, 'false')
    return {
      baseUrl: (getConfig(SystemConfigKeys.openaiCompatibleProviderBaseUrl, DEFAULT_BASE_URL) as string),
      modelId: (getConfig(SystemConfigKeys.openaiCompatibleProviderModelId, DEFAULT_MODEL_ID) as string),
      apiKey: (getConfig(SystemConfigKeys.openaiCompatibleProviderApiKey, '') as string),
      reasoning: getConfig(SystemConfigKeys.openaiCompatibleProviderReasoning, undefined) as string | undefined,
      // Stored as a string in the config table; boolean-tolerant so a value set
      // through the global config JSON works too.
      hideThinking: hideThinking === true || hideThinking === 'true',
    }
  }

  return {
    id: OPENAI_COMPATIBLE_PROVIDER_ID,
    name: 'OpenAI Compatible',
    settingsView: `${OPENAI_COMPATIBLE_PREFIX}.settings-view`,

    getStatusLine(): string {
      const config = readProviderConfig()
      const parts: string[] = [config.modelId]
      if (config.reasoning) parts.push(config.reasoning)
      return parts.join(' · ')
    },

    createSession(config: ProviderSessionConfig): ProviderSession {
      return new OpenAICompatibleSession(config, readProviderConfig())
    },

    restoreSession(config: ProviderSessionConfig, state: unknown): ProviderSession {
      const stateObj = state as { messages?: InternalMessage[]; displayMessages?: DisplayMessage[] } | null
      const apiMessages = stateObj?.messages && Array.isArray(stateObj.messages) ? stateObj.messages : []
      const displayMessages = stateObj?.displayMessages && Array.isArray(stateObj.displayMessages) ? stateObj.displayMessages : []
      return new OpenAICompatibleSession(config, readProviderConfig(), apiMessages, displayMessages)
    },
  }
}
