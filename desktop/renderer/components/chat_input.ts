import { escapeHtml, imageDataUrl } from './chat_utils.js'
import { listen, type DesktopEventMap } from '../events.js'
import { agentSession } from '../services/agent-session.js'
import type { FileContent } from '#shared/agent/types.js'
import type { UserInput } from '#shared/agent/provider_types.js'

type PendingAttachment = FileContent & { name: string }

const STYLES = `
  awfy-chat-input {
    display: block;
    flex-shrink: 0;
  }
  .input-container {
    position: relative;
    background: transparent;
  }
  .input-container textarea {
    display: block;
    width: 100%;
    resize: none;
    min-height: 34px;
    max-height: 120px;
    line-height: 1.4;
    overflow-y: auto;
    border: none;
    background: transparent;
    padding: 7px 10px 3px 10px;
    outline: none;
    box-sizing: border-box;
    font-size: 13px;
    color: var(--color-text3);
  }
  .input-container textarea::placeholder {
    color: var(--color-placeholder, var(--color-text2));
  }
  .paste-attachment {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 6px 8px 0;
    padding: 4px 8px;
    background: var(--color-bg3);
    border-radius: var(--radius-sm);
    font-size: 12px;
    color: var(--color-text3);
    cursor: pointer;
    user-select: none;
  }
  .paste-attachment:hover {
    background: var(--color-item-hover);
  }
  .paste-attachment-icon {
    flex-shrink: 0;
    color: var(--color-text2);
  }
  .paste-attachment-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .paste-attachment-remove {
    flex-shrink: 0;
    background: none;
    border: none;
    cursor: pointer;
    padding: 0 2px;
    color: var(--color-text2);
    font-size: 14px;
    line-height: 1;
    display: flex;
    align-items: center;
  }
  .paste-attachment-remove:hover {
    color: var(--color-red-fg);
  }
  .paste-attachment-preview {
    margin: 0 8px 6px;
    padding: 6px 8px;
    background: var(--color-bg3);
    border-radius: 0 0 var(--radius-sm) var(--radius-sm);
    font-family: var(--font-mono);
    font-size: 11px;
    line-height: 1.4;
    color: var(--color-text2);
    white-space: pre-wrap;
    word-break: break-all;
    max-height: 150px;
    overflow-y: auto;
  }
  .edit-banner {
    display: none;
    align-items: center;
    gap: 6px;
    margin: 6px 8px 0;
    padding: 4px 8px;
    background: var(--color-bg3);
    border-left: 2px solid var(--color-accent);
    border-radius: var(--radius-sm);
    font-size: 12px;
    color: var(--color-text2);
    user-select: none;
  }
  .edit-banner.visible {
    display: flex;
  }
  .edit-banner-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .edit-banner-cancel {
    flex-shrink: 0;
    background: none;
    border: none;
    cursor: pointer;
    padding: 0 2px;
    color: var(--color-text2);
    display: flex;
    align-items: center;
  }
  .edit-banner-cancel:hover {
    color: var(--color-red-fg);
  }
  .attachment-strip {
    display: none;
    flex-wrap: wrap;
    gap: 6px;
    padding: 6px 8px 0;
  }
  .attachment-strip.has-items {
    display: flex;
  }
  .attachment-item {
    position: relative;
    width: 52px;
    height: 52px;
    border-radius: var(--radius-sm);
    overflow: hidden;
    border: 1px solid var(--color-border);
    background: var(--color-bg3);
    flex-shrink: 0;
  }
  .attachment-item img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .attachment-item-remove {
    position: absolute;
    top: 2px;
    right: 2px;
    background: rgba(0, 0, 0, 0.65);
    color: #fff;
    border: none;
    border-radius: 50%;
    width: 16px;
    height: 16px;
    padding: 0;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    line-height: 0;
  }
  .attachment-item-remove:hover {
    background: var(--color-red-fg);
  }
  .input-container.drag-over {
    background: color-mix(in srgb, var(--color-accent) 8%, transparent);
  }
`

const PASTE_THRESHOLD = 500

interface InputStateCache {
  inputValue: string
  pastedText: string | null
  pastedLineCount: number
  pasteExpanded: boolean
  pendingAttachments: PendingAttachment[]
}

export class TlChatInput extends HTMLElement {
  private _styleEl: HTMLStyleElement | null = null
  private _containerEl: HTMLElement | null = null
  private _textarea: HTMLTextAreaElement | null = null
  private _inputValue = ''
  private _pastedText: string | null = null
  private _pastedLineCount = 0
  private _pasteExpanded = false
  private _pendingAttachments: PendingAttachment[] = []
  private _pasteAttachmentEl: HTMLElement | null = null
  private _pasteLabelEl: HTMLElement | null = null
  private _pastePreviewEl: HTMLElement | null = null
  private _attachmentStripEl: HTMLElement | null = null
  private _fileInputEl: HTMLInputElement | null = null
  private _editBannerEl: HTMLElement | null = null
  private _editBannerLabelEl: HTMLElement | null = null
  private _unsubs: Array<() => void> = []
  /** Editing the last user message rather than composing a new one. What the
   *  composer holds replaces it; the message stays in the transcript until the
   *  replacement is sent, so cancelling costs nothing. */
  private _editingLastMessage = false
  /** Composer contents set aside while editing, restored on cancel. */
  private _draftBeforeEdit: { inputValue: string; attachments: PendingAttachment[] } | null = null

  // Per-agent state cache
  private _inputStateCache = new Map<string, InputStateCache>()
  private _currentAgentId: string | null = null

  connectedCallback() {
    this._styleEl = document.createElement('style')
    this._styleEl.textContent = STYLES
    this.appendChild(this._styleEl)

    this._currentAgentId = window.ipc?.agentId ?? null
    this.buildLayout()

    this._unsubs.push(
      listen('agent-state-changed', ({ state, changedKeys }) => {
        // Switching sessions, or losing the rewind point to something else,
        // leaves an edit with nothing to apply to.
        if (this._editingLastMessage
          && (changedKeys.includes('activeSessionId') || (changedKeys.includes('canRewind') && !state.canRewind))) {
          this.cancelEdit()
        }
        if (!changedKeys.includes('isStreaming')) return
        if (this._textarea) {
          const p = state.isStreaming ? 'Send a message...' : 'Type your message here...'
          if (this._textarea.placeholder !== p) this._textarea.placeholder = p
        }
      }),
      listen('agent-switched', this._onAgentSwitched),
    )
  }

  disconnectedCallback() {
    for (const off of this._unsubs) off()
    this._unsubs.length = 0
  }

  focusInput() {
    this._textarea?.focus()
  }

  triggerFileSelect() {
    this._fileInputEl?.click()
  }

  /** Load the last user message into the composer for editing. The transcript
   *  is left alone until the replacement is actually sent. */
  beginEditLastMessage() {
    const state = agentSession.state
    if (state.isStreaming || !state.canRewind) return
    if (!this._editingLastMessage) {
      this._draftBeforeEdit = {
        inputValue: this._inputValue,
        attachments: [...this._pendingAttachments],
      }
    }
    this._editingLastMessage = true
    this._inputValue = agentSession.lastUserMessageText()
    this._pendingAttachments = []
    this._pastedText = null
    this._pastedLineCount = 0
    this._pasteExpanded = false
    if (this._textarea) {
      this._textarea.value = this._inputValue
      this._textarea.style.height = 'auto'
      this.autoResizeTextarea(this._textarea)
    }
    this.renderPasteAttachment()
    this.renderAttachmentStrip()
    this.renderEditBanner()
    this._textarea?.focus()
    this._textarea?.setSelectionRange(this._inputValue.length, this._inputValue.length)
  }

  /** Leave edit mode, putting back whatever was in the composer before. */
  cancelEdit() {
    if (!this._editingLastMessage) return
    this._editingLastMessage = false
    const draft = this._draftBeforeEdit
    this._draftBeforeEdit = null
    this._inputValue = draft?.inputValue ?? ''
    this._pendingAttachments = draft ? [...draft.attachments] : []
    if (this._textarea) {
      this._textarea.value = this._inputValue
      this._textarea.style.height = 'auto'
      this.autoResizeTextarea(this._textarea)
    }
    this.renderAttachmentStrip()
    this.renderEditBanner()
    this._textarea?.focus()
  }

  isEditing(): boolean {
    return this._editingLastMessage
  }

  /** Put unsent or pulled queued message(s) back into the composer without
   *  discarding anything the user is already typing. */
  restoreDraft(items: UserInput[]): void {
    if (items.length === 0) return
    this.cancelEdit()

    const restoredParts: string[] = []
    const restoredFiles: PendingAttachment[] = []
    for (const item of items) {
      const trimmed = item.text.trim()
      if (trimmed) restoredParts.push(trimmed)
      if (item.files) {
        for (const f of item.files) {
          if (f.mimeType.startsWith('image/') && f.data) {
            restoredFiles.push({ ...f, name: 'image' })
          }
        }
      }
    }

    const restoredText = restoredParts.join('\n\n')
    if (restoredText) {
      const current = this._inputValue.trim()
      this._inputValue = current ? `${restoredText}\n\n${this._inputValue}` : restoredText
    }
    if (restoredFiles.length > 0) {
      this._pendingAttachments = [...restoredFiles, ...this._pendingAttachments]
      this.renderAttachmentStrip()
    }
    if (this._textarea) {
      this._textarea.value = this._inputValue
      this.autoResizeTextarea(this._textarea)
      this._textarea.focus()
      const end = this._inputValue.length
      this._textarea.setSelectionRange(end, end)
    }
  }

  private renderEditBanner() {
    if (!this._editBannerEl || !this._editBannerLabelEl) return
    this._editBannerEl.classList.toggle('visible', this._editingLastMessage)
    // The chat sidebar is narrow; anything longer truncates. The cancel button
    // next to it carries the Esc hint in its tooltip.
    this._editBannerLabelEl.textContent = 'Editing last message'
    this.dispatchEvent(new CustomEvent('chat-edit-mode', {
      bubbles: true,
      detail: { editing: this._editingLastMessage },
    }))
  }

  private _onAgentSwitched = (detail: DesktopEventMap['agent-switched']) => {
    const newAgentId = detail.agentId
    const agents = detail.agents

    if (newAgentId === this._currentAgentId) return

    // Restores the pre-edit draft first, so that is what gets cached.
    this.cancelEdit()

    if (this._currentAgentId) {
      this._inputStateCache.set(this._currentAgentId, {
        inputValue: this._inputValue,
        pastedText: this._pastedText,
        pastedLineCount: this._pastedLineCount,
        pasteExpanded: this._pasteExpanded,
        pendingAttachments: [...this._pendingAttachments],
      })
    }

    const cached = newAgentId ? this._inputStateCache.get(newAgentId) : null
    if (cached) {
      this._inputValue = cached.inputValue
      this._pastedText = cached.pastedText
      this._pastedLineCount = cached.pastedLineCount
      this._pasteExpanded = cached.pasteExpanded
      this._pendingAttachments = [...cached.pendingAttachments]
    } else {
      this._inputValue = ''
      this._pastedText = null
      this._pastedLineCount = 0
      this._pasteExpanded = false
      this._pendingAttachments = []
    }

    if (agents) {
      const activeIds = new Set(agents.map(a => a.agentId))
      for (const key of this._inputStateCache.keys()) {
        if (!activeIds.has(key)) this._inputStateCache.delete(key)
      }
    }

    if (this._textarea) {
      this._textarea.value = this._inputValue
      this._textarea.style.height = 'auto'
    }
    this.renderPasteAttachment()
    this.renderAttachmentStrip()

    this._currentAgentId = newAgentId
  }

  private buildLayout() {
    this._containerEl = document.createElement('div')
    this._containerEl.className = 'input-container'

    // Drag-and-drop
    let dragDepth = 0
    this._containerEl.addEventListener('dragenter', (e) => {
      if (!e.dataTransfer?.types.includes('Files')) return
      e.preventDefault()
      dragDepth++
      this._containerEl!.classList.add('drag-over')
    })
    this._containerEl.addEventListener('dragover', (e) => {
      if (!e.dataTransfer?.types.includes('Files')) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
    })
    this._containerEl.addEventListener('dragleave', (e) => {
      if (!e.dataTransfer?.types.includes('Files')) return
      dragDepth = Math.max(0, dragDepth - 1)
      if (dragDepth === 0) this._containerEl!.classList.remove('drag-over')
    })
    this._containerEl.addEventListener('drop', (e) => {
      if (!e.dataTransfer?.files.length) return
      e.preventDefault()
      dragDepth = 0
      this._containerEl!.classList.remove('drag-over')
      void this.addImageFiles(e.dataTransfer.files)
    })

    // "Editing last message" banner
    this._editBannerEl = document.createElement('div')
    this._editBannerEl.className = 'edit-banner'
    const editIcon = document.createElement('span')
    editIcon.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11.5 2.5a1.6 1.6 0 0 1 2.3 2.3L5.5 13 2 14l1-3.5z"/></svg>'
    this._editBannerEl.appendChild(editIcon)
    this._editBannerLabelEl = document.createElement('span')
    this._editBannerLabelEl.className = 'edit-banner-label'
    this._editBannerEl.appendChild(this._editBannerLabelEl)
    const editCancelBtn = document.createElement('button')
    editCancelBtn.className = 'edit-banner-cancel'
    editCancelBtn.title = 'Cancel edit (Esc)'
    editCancelBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="4" x2="12" y2="12"/><line x1="12" y1="4" x2="4" y2="12"/></svg>'
    editCancelBtn.addEventListener('mousedown', (ev) => {
      ev.preventDefault()
      this.cancelEdit()
    })
    this._editBannerEl.appendChild(editCancelBtn)
    this._containerEl.appendChild(this._editBannerEl)

    // Attachment strip
    this._attachmentStripEl = document.createElement('div')
    this._attachmentStripEl.className = 'attachment-strip'
    this._attachmentStripEl.addEventListener('mousedown', (ev) => {
      const removeBtn = (ev.target as HTMLElement).closest('.attachment-item-remove') as HTMLElement | null
      if (!removeBtn) return
      ev.preventDefault()
      ev.stopPropagation()
      const idx = parseInt(removeBtn.dataset.removeIdx ?? '-1', 10)
      this.removeAttachment(idx)
      this._textarea?.focus()
    })
    this._containerEl.appendChild(this._attachmentStripEl)

    // Paste attachment
    this._pasteAttachmentEl = document.createElement('div')
    this._pasteAttachmentEl.className = 'paste-attachment'
    this._pasteAttachmentEl.style.display = 'none'

    const pasteIcon = document.createElement('span')
    pasteIcon.className = 'paste-attachment-icon'
    pasteIcon.innerHTML = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 2H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V3a1 1 0 0 0-1-1h-1.5"/><rect x="5" y="1" width="6" height="3" rx="1"/></svg>'
    this._pasteAttachmentEl.appendChild(pasteIcon)

    this._pasteLabelEl = document.createElement('span')
    this._pasteLabelEl.className = 'paste-attachment-label'
    this._pasteAttachmentEl.appendChild(this._pasteLabelEl)

    const pasteRemoveBtn = document.createElement('button')
    pasteRemoveBtn.className = 'paste-attachment-remove'
    pasteRemoveBtn.title = 'Remove pasted text'
    pasteRemoveBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="4" x2="12" y2="12"/><line x1="12" y1="4" x2="4" y2="12"/></svg>'
    pasteRemoveBtn.addEventListener('mousedown', (ev) => {
      ev.preventDefault()
      ev.stopPropagation()
      this.removePasteAttachment()
      this._textarea?.focus()
    })
    this._pasteAttachmentEl.appendChild(pasteRemoveBtn)

    this._pasteAttachmentEl.addEventListener('click', (ev) => {
      if ((ev.target as HTMLElement).closest('.paste-attachment-remove')) return
      this._pasteExpanded = !this._pasteExpanded
      this.renderPasteAttachment()
    })
    this._containerEl.appendChild(this._pasteAttachmentEl)

    this._pastePreviewEl = document.createElement('div')
    this._pastePreviewEl.className = 'paste-attachment-preview'
    this._pastePreviewEl.style.display = 'none'
    this._containerEl.appendChild(this._pastePreviewEl)

    // Textarea
    this._textarea = document.createElement('textarea')
    this._textarea.id = 'msg-input'
    this._textarea.rows = 1
    this._textarea.placeholder = agentSession.state.isStreaming
      ? 'Send a message...'
      : 'Type your message here...'
    this._textarea.value = this._inputValue
    this._textarea.addEventListener('keydown', (e) => this.handleKeydown(e))
    this._textarea.addEventListener('input', (e) => this.handleInput(e))
    this._textarea.addEventListener('paste', (e) => this.handlePaste(e))
    this._containerEl.appendChild(this._textarea)

    this.renderPasteAttachment()

    // Hidden file input
    this._fileInputEl = document.createElement('input')
    this._fileInputEl.type = 'file'
    this._fileInputEl.accept = 'image/*'
    this._fileInputEl.multiple = true
    this._fileInputEl.style.display = 'none'
    this._fileInputEl.addEventListener('change', () => {
      const files = this._fileInputEl?.files
      if (files && files.length > 0) {
        void this.addImageFiles(files)
      }
      if (this._fileInputEl) this._fileInputEl.value = ''
    })
    this.appendChild(this._fileInputEl)

    this.appendChild(this._containerEl)
  }

  private async sendMessage() {
    const typed = this._inputValue.trim()
    const pasted = this._pastedText
    const attachments = this._pendingAttachments
    if (!typed && !pasted && attachments.length === 0) return

    let text: string
    if (pasted && typed) {
      text = typed + '\n\n<context>\n' + pasted + '\n</context>'
    } else if (pasted) {
      text = pasted
    } else {
      text = typed
    }

    const files: FileContent[] | undefined = attachments.length > 0
      ? attachments.map(({ type, data, mimeType }) => ({ type, data, mimeType }))
      : undefined

    const editing = this._editingLastMessage

    this._inputValue = ''
    this._pastedText = null
    this._pastedLineCount = 0
    this._pasteExpanded = false
    this._pendingAttachments = []
    this._editingLastMessage = false
    this._draftBeforeEdit = null
    if (this._textarea) {
      this._textarea.value = ''
      this._textarea.style.height = 'auto'
    }
    this.renderPasteAttachment()
    this.renderAttachmentStrip()
    this.renderEditBanner()

    this.dispatchEvent(new CustomEvent('chat-send', { bubbles: true }))

    try {
      if (editing) {
        await agentSession.replaceLastMessage(text, files)
      } else {
        await agentSession.sendMessage(text, files)
      }
    } catch (e) {
      this.dispatchEvent(new CustomEvent('chat-error', {
        bubbles: true,
        detail: { message: e instanceof Error ? e.message : String(e) }
      }))
    }
  }

  private handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape' && this._editingLastMessage) {
      e.preventDefault()
      e.stopPropagation()
      this.cancelEdit()
      return
    }
    // Up arrow in an empty composer opens the last message for editing — the
    // shortcut most chat apps use, and the fastest path to fixing a typo.
    if (e.key === 'ArrowUp' && !this._editingLastMessage && this._inputValue.length === 0
      && this._pendingAttachments.length === 0 && !this._pastedText
      && !agentSession.state.isStreaming && agentSession.state.canRewind) {
      e.preventDefault()
      this.beginEditLastMessage()
      return
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      this.sendMessage()
    } else if (e.key === 'Enter' && e.shiftKey) {
      requestAnimationFrame(() => this.autoResizeTextarea(e.target as HTMLTextAreaElement))
    }
  }

  private handleInput(e: Event) {
    const textarea = e.target as HTMLTextAreaElement
    this._inputValue = textarea.value
    this.autoResizeTextarea(textarea)
  }

  private autoResizeTextarea(textarea: HTMLTextAreaElement) {
    textarea.style.height = 'auto'
    textarea.style.height = textarea.scrollHeight + 'px'
  }

  private handlePaste(e: ClipboardEvent) {
    const items = e.clipboardData?.items
    if (items) {
      const imageFiles: File[] = []
      for (let i = 0; i < items.length; i++) {
        const item = items[i]
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile()
          if (file) imageFiles.push(file)
        }
      }
      if (imageFiles.length > 0) {
        e.preventDefault()
        void this.addImageFiles(imageFiles)
        return
      }
    }

    const text = e.clipboardData?.getData('text/plain')
    if (!text || text.length < PASTE_THRESHOLD) return

    e.preventDefault()
    this._pastedText = text
    this._pastedLineCount = 1
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) this._pastedLineCount++
    }
    this._pasteExpanded = false
    this.renderPasteAttachment()
  }

  private async addImageFiles(files: File[] | FileList): Promise<void> {
    const images = Array.from(files).filter(f => f.type.startsWith('image/'))
    if (images.length === 0) return
    const results = await Promise.all(images.map(async (file) => {
      try {
        const data = await this.readFileAsBase64(file)
        return { type: 'file' as const, data, mimeType: file.type, name: file.name || 'image' }
      } catch (err) {
        console.warn('[chat-input] failed to read attachment', err)
        return null
      }
    }))
    const added = results.filter((a): a is PendingAttachment => a !== null)
    if (added.length === 0) return
    this._pendingAttachments = [...this._pendingAttachments, ...added]
    this.renderAttachmentStrip()
  }

  private readFileAsBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => {
        const result = reader.result
        if (typeof result !== 'string') {
          reject(new Error('FileReader result was not a string'))
          return
        }
        const comma = result.indexOf(',')
        resolve(comma >= 0 ? result.slice(comma + 1) : result)
      }
      reader.onerror = () => reject(reader.error ?? new Error('FileReader error'))
      reader.readAsDataURL(file)
    })
  }

  private removeAttachment(index: number): void {
    if (index < 0 || index >= this._pendingAttachments.length) return
    this._pendingAttachments.splice(index, 1)
    this.renderAttachmentStrip()
  }

  private renderAttachmentStrip(): void {
    if (!this._attachmentStripEl) return
    const items = this._pendingAttachments
    if (items.length === 0) {
      this._attachmentStripEl.classList.remove('has-items')
      this._attachmentStripEl.innerHTML = ''
      return
    }
    this._attachmentStripEl.classList.add('has-items')
    this._attachmentStripEl.innerHTML = items.map((att, i) => {
      const name = escapeHtml(att.name)
      return `<div class="attachment-item" data-idx="${i}" title="${name}">
        <img src="${imageDataUrl(att.mimeType, att.data)}" alt="${name}">
        <button class="attachment-item-remove" data-remove-idx="${i}" title="Remove">
          <svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="4" y1="4" x2="12" y2="12"/><line x1="12" y1="4" x2="4" y2="12"/></svg>
        </button>
      </div>`
    }).join('')
  }

  private removePasteAttachment() {
    this._pastedText = null
    this._pastedLineCount = 0
    this._pasteExpanded = false
    this.renderPasteAttachment()
  }

  private renderPasteAttachment() {
    if (!this._pasteAttachmentEl || !this._pastePreviewEl) return

    if (!this._pastedText) {
      this._pasteAttachmentEl.style.display = 'none'
      this._pastePreviewEl.style.display = 'none'
      this._pastePreviewEl.textContent = ''
      return
    }

    const lines = this._pastedLineCount
    const chars = this._pastedText.length
    if (this._pasteLabelEl) {
      this._pasteLabelEl.textContent = `Pasted text \u2014 ${lines} line${lines !== 1 ? 's' : ''}, ${chars.toLocaleString()} chars`
    }

    this._pasteAttachmentEl.style.display = 'flex'

    if (this._pasteExpanded) {
      this._pastePreviewEl.style.display = 'block'
      this._pastePreviewEl.textContent = this._pastedText
    } else {
      this._pastePreviewEl.style.display = 'none'
      this._pastePreviewEl.textContent = ''
    }
  }

}
