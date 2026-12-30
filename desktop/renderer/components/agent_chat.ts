import {
  buildRenderBlocks,
  updateMessagesEl,
  findToolPair,
  renderToolDetailsHtml,
  renderToolStatusPillHtml,
  resolveToolCopyText,
  parseToolResult,
  type ToolPair,
} from './chat_message_renderer.js'
import { parseTabLink, copyToButton, CLOSE_ICON_SVG, escapeHtml } from './chat_utils.js'
import { dispatch, listen, type DesktopEventMap } from '../events.js'
import { agentSession, type AgentSessionState } from '../services/agent-session.js'
import type { DisplayMessage } from '#shared/agent/provider_types.js'
import type { TlChatInput } from './chat_input.js'
import type { TlTracePanel } from './trace_panel.js'

const ATTACH_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 1 1-8.49-8.49l9.19-9.19a4 4 0 1 1 5.66 5.66l-9.2 9.19a2 2 0 1 1-2.83-2.83l8.49-8.48"/></svg>'
const NOTIFY_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>'
const HISTORY_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v5h5"/><path d="M3.05 13A9 9 0 1 0 6 5.3L3 8"/><path d="M12 7v5l4 2"/></svg>'
const GEAR_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>'
const TRACE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h3l3-8 4 16 3-8h5"/></svg>'
const QUEUE_CLOCK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>'
const QUEUE_PAPERCLIP_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 1 1-8.49-8.49l9.19-9.19a4 4 0 1 1 5.66 5.66l-9.2 9.19a2 2 0 1 1-2.83-2.83l8.49-8.48"/></svg>'
const CONTINUE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4l10 8-10 8z"/><path d="M19 4v16"/></svg>'
const EDIT_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.5 2.5 0 0 1 3.5 3.5L8 19l-5 2 2-5z"/></svg>'
const RESEND_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>'
const TRASH_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16"/><path d="M9 6V4h6v2"/><path d="M6 6l1 14h10l1-14"/></svg>'
const QUEUE_CANCEL_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="4" x2="12" y2="12"/><line x1="12" y1="4" x2="4" y2="12"/></svg>'

function makeIconBtn(title: string, html: string, onClick: () => void): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.className = 'icon-btn'
  btn.title = title
  btn.innerHTML = html
  btn.addEventListener('mousedown', (e) => {
    e.preventDefault()
    onClick()
  })
  return btn
}

const STYLES = `
  awfy-agent-chat {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
  }
  .container {
    display: flex;
    flex-direction: column;
    flex: 1;
    height: 100%;
    min-height: 0;
    overflow: hidden;
    padding: 10px;
    box-sizing: border-box;
    position: relative;
  }
  .messages {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overflow-anchor: none;
    padding-top: 12px;
  }
  .messages * { overflow-anchor: none; }
  .messages #anchor { height: 1px; }
  .block {
    user-select: text;
    word-break: break-word;
  }
  .messages > [data-msg-idx] {
    content-visibility: auto;
    contain-intrinsic-size: auto 80px;
  }
  .block-user {
    margin: 8px 0;
  }
  .block p { margin: 0.4em 0; }
  .block p:last-child { margin-bottom: 0; }
  .block p:first-child { margin-top: 0; }

  /* Inline code */
  .block code {
    font-family: var(--font-mono);
    font-size: 0.9em;
    padding: 1px 5px;
    border-radius: 3px;
    background: var(--color-code-bg);
    word-break: break-all;
  }

  /* Code blocks */
  .block pre {
    margin: 6px 0;
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    background: var(--color-code-bg);
    overflow-x: auto;
    line-height: 1.45;
  }
  .block pre code {
    padding: 0;
    background: none;
    font-size: 12px;
    white-space: pre;
    word-break: normal;
  }

  /* Headings */
  .block h1, .block h2, .block h3,
  .block h4, .block h5, .block h6 {
    margin: 0.6em 0 0.3em;
    line-height: 1.3;
    color: var(--color-text4);
  }
  .block h1 { font-size: 1.3em; }
  .block h2 { font-size: 1.15em; }
  .block h3 { font-size: 1.05em; }
  .block h4, .block h5, .block h6 { font-size: 1em; }
  .block h1:first-child, .block h2:first-child, .block h3:first-child { margin-top: 0; }

  /* Lists */
  .block ul, .block ol {
    margin: 0.3em 0;
    padding-left: 1.5em;
  }
  .block li { margin: 2px 0; }
  .block li > ul, .block li > ol { margin: 2px 0; }
  .block li input[type="checkbox"] {
    margin: 0 4px 0 0;
    vertical-align: middle;
    pointer-events: none;
  }

  /* Blockquotes */
  .block blockquote {
    margin: 0.4em 0;
    padding: 2px 0 2px 10px;
    border-left: 3px solid var(--color-divider);
    color: var(--color-text1);
  }
  .block blockquote p:first-child { margin-top: 0; }
  .block blockquote p:last-child { margin-bottom: 0; }

  /* Tables */
  .block table {
    border-collapse: collapse;
    margin: 0.5em 0;
    font-size: 12px;
    width: 100%;
    display: block;
    overflow-x: auto;
  }
  .block th, .block td {
    padding: 5px 10px;
    border: 1px solid var(--color-border);
    text-align: left;
  }
  .block th {
    background: var(--color-bg3);
    font-weight: 600;
    color: var(--color-text4);
    white-space: nowrap;
  }
  .block tr:nth-child(even) td {
    background: var(--color-bg2);
  }

  /* Horizontal rule */
  .block hr {
    border: none;
    border-top: 1px solid var(--color-divider);
    margin: 0.6em 0;
  }

  /* Links */
  .block a {
    color: var(--color-accent);
    text-decoration: none;
  }
  .block a:hover {
    text-decoration: underline;
  }

  /* Images */
  .block img {
    max-width: 100%;
    border-radius: var(--radius-sm);
    margin: 4px 0;
  }

  /* Strikethrough */
  .block del {
    color: var(--color-text2);
  }
  .block-user {
    background: #d0d0d0;
    padding: 6px 10px;
    border-radius: var(--radius-sm);
    color: var(--color-text4);
  }
  @media (prefers-color-scheme: dark) {
    .block-user { background: #3a3a3a; }
  }
  .block-user .user-files {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 6px;
  }
  .block-user .user-files:first-child {
    margin-top: 0;
  }
  .block-user .user-file-image {
    max-width: 240px;
    max-height: 200px;
    margin: 0;
    border-radius: var(--radius-sm);
    display: block;
  }
  .awfy-app-root.zen-mode .block-user .user-file-image {
    cursor: zoom-in;
  }
  .assistant-text { padding: 2px 0; }
  .thinking-text {
    padding: 2px 0;
    color: var(--color-text2);
    font-style: italic;
    font-size: 12px;
    border-left: 2px solid var(--color-border);
    padding-left: 8px;
    margin-bottom: 4px;
  }
  .tools-group {
    margin-top: 2px;
  }
  /* ── Tool row ── */
  .tool-header {
    display: flex;
    align-items: baseline;
    gap: 5px;
    padding: 1px 0;
    cursor: pointer;
    user-select: none;
    font-size: 12px;
    color: var(--color-text2);
    border-radius: 3px;
    transition: background var(--transition-fast), color var(--transition-fast);
  }
  .tool-header:hover {
    color: var(--color-text4);
    background: var(--color-item-hover);
  }
  .tool-description {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tool-error-badge {
    font-size: 10px;
    color: var(--color-red-fg);
    flex-shrink: 0;
  }
  .log-entry {
    padding: 0 8px;
    display: flex;
    gap: 6px;
  }
  .log-entry:hover { background: var(--color-item-hover); }
  .log-level {
    font-size: 9px;
    font-weight: 700;
    text-transform: uppercase;
    flex-shrink: 0;
    width: 32px;
    text-align: right;
    padding-top: 1px;
  }
  .l-log { color: var(--color-text2); }
  .l-info { color: var(--color-accent); }
  .l-warn { color: var(--color-yellow-fg); }
  .l-error { color: var(--color-red-fg); }
  .log-msg {
    color: var(--color-text3);
    word-break: break-word;
    min-width: 0;
  }
  .awfy-app-root.zen-mode .tp-img-wrap img {
    cursor: zoom-in;
  }
  .image-lightbox-overlay {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.88);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 10000;
    cursor: zoom-out;
    padding: 24px;
    box-sizing: border-box;
    animation: lightbox-fade 120ms ease-out;
  }
  .image-lightbox-overlay img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    display: block;
    border-radius: var(--radius-sm);
    box-shadow: 0 8px 40px rgba(0, 0, 0, 0.5);
  }
  @keyframes lightbox-fade {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  .file-badge {
    display: inline-block;
    padding: 2px 8px;
    margin: 4px 10px;
    font-size: 10px;
    font-weight: 600;
    color: var(--color-text2);
    background: var(--color-bg3);
    border-radius: var(--radius-sm);
  }
  .tool-popup {
    flex: 1;
    min-height: 0;
    min-width: 0;
    background: transparent;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    animation: tp-fade 140ms ease-out;
  }
  .tool-popup[hidden] { display: none; }
  @keyframes tp-fade {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  .tool-popup-header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 6px 6px 12px;
    border-bottom: 1px solid var(--color-divider);
    flex-shrink: 0;
    min-height: 28px;
  }
  .tool-popup-description {
    flex: 1;
    min-width: 0;
    font-size: 12px;
    color: var(--color-text4);
    font-weight: 600;
    letter-spacing: -0.1px;
    line-height: 1.35;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tool-popup-pills {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  /* Status: minimal text-only — no pill background */
  .tp-status {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    color: var(--color-text2);
    font-variant-numeric: tabular-nums;
    line-height: 1;
  }
  .tp-status.ok  { color: var(--color-text2); }
  .tp-status.err { color: var(--color-red-fg); }
  .tp-status .tp-status-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
    flex-shrink: 0;
  }
  .tp-status.ok .tp-status-dot { background: var(--color-green-fg); }
  .tp-status.running .tp-status-dot {
    background: var(--color-text2);
    animation: tp-pulse 1.4s ease-in-out infinite;
  }
  @keyframes tp-pulse {
    0%, 100% { opacity: 0.35; }
    50%      { opacity: 1; }
  }
  .tool-popup-close {
    width: 22px;
    height: 22px;
    border: none;
    background: transparent;
    color: var(--color-text2);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    line-height: 1;
    padding: 0;
    border-radius: 4px;
    flex-shrink: 0;
    transition: background var(--transition-fast), color var(--transition-fast);
  }
  .tool-popup-close:hover {
    background: var(--color-item-hover);
    color: var(--color-text4);
  }
  .tool-popup-close svg { display: block; }
  .tool-popup-body {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: 10px 12px 14px;
    scrollbar-gutter: stable;
    user-select: text;
  }
  /* Error: subtle, text-led — no card */
  .tp-error-card {
    margin: 0 0 12px;
    padding: 6px 10px;
    background: var(--color-red-bg);
    border-left: 2px solid var(--color-red-fg);
    border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  }
  .tp-error-card .tp-error-name {
    font-size: 11px;
    font-weight: 600;
    color: var(--color-red-fg);
    margin-bottom: 2px;
  }
  .tp-error-card .tp-error-msg {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--color-red-fg);
    line-height: 1.45;
    word-break: break-word;
    white-space: pre-wrap;
    opacity: 0.9;
  }
  .tp-section {
    margin-bottom: 12px;
  }
  .tp-section:last-child { margin-bottom: 0; }
  .tp-section-label {
    display: flex;
    align-items: baseline;
    gap: 6px;
    margin-bottom: 4px;
    font-size: 11px;
    font-weight: 500;
    color: var(--color-text2);
    line-height: 1.3;
  }
  .tp-section-side {
    margin-left: auto;
    display: inline-flex;
    align-items: baseline;
    gap: 8px;
    opacity: 0;
    transition: opacity var(--transition-fast);
  }
  .tp-section:hover .tp-section-side,
  .tp-section:focus-within .tp-section-side {
    opacity: 1;
  }
  .tp-section-side .tp-trunc-pill { opacity: 1; }
  .tp-section-meta {
    font-weight: 400;
    font-size: 11px;
    color: var(--color-text2);
    font-variant-numeric: tabular-nums;
    opacity: 1;
  }
  .tp-block {
    margin: 0;
    padding: 8px 10px;
    font-family: var(--font-mono);
    font-size: 11.5px;
    line-height: 1.5;
    white-space: pre-wrap;
    word-break: break-word;
    background: var(--color-bg2);
    color: var(--color-text4);
    border: none;
    border-radius: var(--radius-sm);
    overflow: auto;
    max-height: 280px;
  }
  .tp-block.tp-value { color: var(--color-text3); }
  .tp-trunc-pill {
    font-size: 10px;
    font-weight: 400;
    color: var(--color-text2);
    background: transparent;
    padding: 0;
    border-radius: 0;
    font-style: italic;
  }
  .tp-copy {
    font-size: 11px;
    color: var(--color-text2);
    background: transparent;
    border: none;
    border-radius: 0;
    padding: 0;
    cursor: pointer;
    font-family: var(--font-family);
    line-height: 1.3;
    transition: color var(--transition-fast);
  }
  .tp-copy:hover { color: var(--color-text4); }
  .tp-copy.copied { color: var(--color-green-fg); }
  .tp-logs {
    background: var(--color-bg2);
    border: none;
    border-radius: var(--radius-sm);
    padding: 5px 0;
    font-family: var(--font-mono);
    font-size: 11px;
    line-height: 1.55;
    max-height: 240px;
    overflow: auto;
  }
  .tp-logs .log-entry {
    padding: 0 10px;
  }
  .tp-logs .log-level {
    width: 32px;
  }
  .tp-images {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .tp-img-wrap {
    margin: 0;
    border: none;
    border-radius: var(--radius-sm);
    overflow: hidden;
    background: var(--color-bg2);
  }
  .tp-img-wrap img {
    display: block;
    width: 100%;
    max-width: 100%;
  }
  .tp-img-meta {
    padding: 5px 9px;
    font-size: 10px;
    color: var(--color-text2);
    background: var(--color-bg3);
    display: flex;
    gap: 6px;
  }
  .tp-img-pill {
    padding: 1px 6px;
    border-radius: 4px;
    font-size: 9px;
    font-weight: 600;
    background: var(--color-bg1);
    color: var(--color-text2);
  }
  .tp-files {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .tp-file-badge {
    display: inline-block;
    padding: 2px 7px;
    font-size: 11px;
    color: var(--color-text2);
    background: var(--color-bg2);
    border: none;
    border-radius: var(--radius-sm);
  }
  .tp-empty {
    padding: 32px 16px;
    text-align: center;
    color: var(--color-text2);
    font-size: 12px;
  }
  .tp-empty-inline {
    padding: 8px 10px;
    background: var(--color-bg2);
    color: var(--color-text2);
    border: none;
    border-radius: var(--radius-sm);
    font-size: 11px;
  }
  .block-custom {
    font-size: 12px;
    color: var(--color-text2);
    padding: 2px 0;
  }
  .block-compaction {
    background: var(--color-bg2);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    padding: 6px 10px;
  }
  .compaction-label {
    font-size: 11px;
    font-weight: 600;
    color: var(--color-text2);
    margin-bottom: 4px;
    text-transform: uppercase;
    letter-spacing: 0.4px;
  }
  .compaction-meta {
    font-size: 11px;
    color: var(--color-text2);
    margin-bottom: 6px;
  }
  .input-area {
    margin-top: 10px;
    flex-shrink: 0;
    position: relative;
  }
  /* ── Hover actions on the last message you sent ──
     Floats over the bubble's top edge and is invisible until that message is
     hovered (or a button in it is focused), so the transcript stays clean. */
  .messages > [data-msg-idx] { position: relative; }
  /* The transcript's blocks use content-visibility for long histories, which
     also clips anything drawn outside them. The one block holding the toolbar
     opts out; it is the last message, so it is always on screen anyway. */
  .messages > [data-msg-idx].has-msg-actions {
    content-visibility: visible;
    contain: none;
    overflow: visible;
  }
  .msg-actions {
    position: absolute;
    top: -10px;
    right: 4px;
    display: flex;
    align-items: center;
    gap: 1px;
    padding: 2px;
    background: var(--color-bg1);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    box-shadow: 0 1px 5px rgba(0, 0, 0, 0.16);
    opacity: 0;
    pointer-events: none;
    transition: opacity 90ms ease-out;
    z-index: 5;
  }
  [data-msg-idx]:hover > .msg-actions,
  .msg-actions:focus-within {
    opacity: 1;
    pointer-events: auto;
  }
  .msg-actions button {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border: none;
    border-radius: 3px;
    background: none;
    color: var(--color-text3);
    cursor: pointer;
  }
  .msg-actions button:hover { background: var(--color-item-hover); color: var(--color-text4); }
  .msg-actions button:focus-visible { outline: 1px solid var(--color-accent); outline-offset: -1px; }
  .msg-actions button[data-action="delete-last"]:hover { color: var(--color-red-fg); }
  .msg-actions svg { width: 13px; height: 13px; display: block; }

  /* ── "You stopped this response" ── shown only after an interrupted turn. */
  .stopped-banner {
    display: none;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    margin: 6px 0 0;
    background: var(--color-bg2);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    font-size: 12px;
    color: var(--color-text2);
  }
  .stopped-banner.visible { display: flex; }
  .stopped-banner .stopped-text { flex: 1; min-width: 0; }
  .stopped-banner button {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-shrink: 0;
    font-size: 11px;
    padding: 3px 10px;
    cursor: pointer;
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    background: var(--color-bg1);
    color: var(--color-text3);
  }
  .stopped-banner button:hover { background: var(--color-item-hover); }
  .stopped-banner svg { width: 11px; height: 11px; display: block; }
  /* ── Queued follow-up messages ── */
  .queue-stack {
    display: none;
    flex-direction: column;
    gap: 4px;
    margin-bottom: 6px;
    max-height: 168px;
    overflow-y: auto;
  }
  .queue-stack.has-items { display: flex; }
  .queue-header {
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 0 2px 1px;
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: var(--color-text2);
  }
  .queue-header svg { width: 11px; height: 11px; display: block; flex-shrink: 0; }
  .queue-header .queue-sub {
    font-weight: 500;
    letter-spacing: 0;
    text-transform: none;
    color: var(--color-text2);
    opacity: 0.85;
  }
  .queue-item {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 6px 6px 6px 11px;
    background: var(--color-bg2);
    border: 1px dashed var(--color-border);
    border-radius: var(--radius-sm);
    position: relative;
    cursor: pointer;
    transition: background var(--transition-fast), border-color var(--transition-fast);
    animation: queue-in 160ms ease-out;
  }
  .queue-item:hover {
    background: var(--color-item-hover);
    border-color: var(--color-text2);
  }
  .queue-item::before {
    content: "";
    position: absolute;
    left: 0;
    top: 6px;
    bottom: 6px;
    width: 2px;
    border-radius: 0 2px 2px 0;
    background: var(--color-text2);
    opacity: 0.4;
  }
  .queue-item-text {
    flex: 1;
    min-width: 0;
    font-size: 12px;
    line-height: 1.4;
    color: var(--color-text3);
    white-space: pre-wrap;
    overflow: hidden;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    word-break: break-word;
  }
  .queue-item-text .queue-placeholder {
    font-style: italic;
    opacity: 0.6;
  }
  .queue-item-files {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-size: 10px;
    color: var(--color-text2);
    margin-top: 1px;
    font-variant-numeric: tabular-nums;
  }
  .queue-item-files svg { width: 11px; height: 11px; display: block; }
  .queue-item-cancel {
    flex-shrink: 0;
    width: 18px;
    height: 18px;
    border: none;
    background: transparent;
    color: var(--color-text2);
    border-radius: 4px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    transition: background var(--transition-fast), color var(--transition-fast);
  }
  .queue-item-cancel:hover { background: var(--color-item-hover); color: var(--color-red-fg); }
  .queue-item-cancel svg { width: 11px; height: 11px; display: block; }
  @keyframes queue-in {
    from { opacity: 0; transform: translateY(4px); }
    to { opacity: 1; transform: translateY(0); }
  }
  .composer {
    background: var(--color-input-bg);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    box-shadow: 0 1px 2px rgba(0,0,0,0.04);
    overflow: hidden;
    transition: border-color var(--transition-fast);
  }
  .composer:focus-within {
    border-color: var(--color-focus-border);
  }
  .composer-bar {
    display: flex;
    align-items: center;
    gap: 0;
    padding: 0 3px 2px 3px;
  }
  .composer-bar .spacer { flex: 1; }
  .composer-status {
    display: block;
    padding: 3px 10px 4px 10px;
    font-size: 10.5px;
    line-height: 1.35;
    border-top: 1px solid var(--color-divider);
    background: var(--color-bg2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--color-text2);
  }
  .composer-status .provider-name {
    color: var(--color-text4);
    font-weight: 600;
  }
  .composer-status .provider-stats {
    color: var(--color-text1);
    font-family: var(--font-mono, ui-monospace, monospace);
    font-size: 10px;
  }
  .icon-btn {
    width: 22px;
    height: 22px;
    border-radius: 4px;
    border: none;
    background: transparent;
    color: var(--color-text2);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    cursor: pointer;
    padding: 0;
    position: relative;
    transition: background var(--transition-fast), color var(--transition-fast);
  }
  .icon-btn:hover {
    background: var(--color-item-hover);
    color: var(--color-text4);
  }
  .icon-btn svg {
    width: 13px;
    height: 13px;
    display: block;
  }
  .icon-btn.active { color: var(--color-accent); }
  .icon-badge {
    position: absolute;
    top: 2px;
    right: 2px;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--color-red-fg);
    border: 2px solid var(--color-input-bg);
    display: none;
  }
  .icon-btn.active .icon-badge { display: block; }
  .composer-stop {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 20px;
    padding: 0 8px 0 6px;
    font-size: 11px;
    font-weight: 500;
    color: var(--color-text4);
    background: var(--color-bg3);
    border: 1px solid var(--color-border);
    border-radius: 5px;
    cursor: pointer;
  }
  .composer-stop:hover:not(:disabled) { background: var(--color-item-hover); }
  .composer-stop:disabled {
    opacity: 0.65;
    cursor: default;
  }
  .composer-stop-sq {
    width: 7px;
    height: 7px;
    border-radius: 1.5px;
    background: var(--color-red-fg);
    flex-shrink: 0;
  }
  .error-banner {
    color: var(--color-red-fg);
    padding: 6px 10px;
    margin: 6px 0;
    background: var(--color-red-bg);
    border-radius: var(--radius-sm);
    font-size: 13px;
  }
  .retry-banner {
    padding: 8px 12px;
    background: var(--color-yellow-bg, var(--color-bg2));
    color: var(--color-yellow-fg, var(--color-text3));
    border-radius: var(--radius-sm);
    margin: 6px 0;
    font-size: 12px;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .retry-banner .retry-text { flex: 1; }
  .retry-banner .retry-error {
    font-size: 11px;
    opacity: 0.8;
    margin-top: 2px;
  }
  .retry-banner .retry-actions {
    display: flex;
    gap: 4px;
    flex-shrink: 0;
  }
  .retry-banner button {
    font-size: 11px;
    padding: 3px 10px;
    cursor: pointer;
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    background: var(--color-bg1);
    color: var(--color-text3);
  }
  .retry-banner button:hover { background: var(--color-bg2); }
  .initializing {
    display: flex;
    align-items: center;
    justify-content: center;
    height: 100%;
    color: var(--color-text2);
  }
  .scroll-to-bottom {
    position: sticky;
    bottom: 8px;
    display: none;
    align-items: center;
    gap: 4px;
    padding: 5px 14px;
    background: var(--color-bg1);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
    cursor: pointer;
    color: var(--color-text3);
    font-size: 11px;
    font-weight: 500;
    z-index: 100;
    box-shadow: 0 2px 8px rgba(0,0,0,0.25);
    width: fit-content;
    margin: 0 auto;
  }
  .scroll-to-bottom:hover {
    background: var(--color-bg2);
    color: var(--color-text4);
  }
  .scroll-to-bottom svg {
    width: 12px;
    height: 12px;
    fill: currentColor;
  }
  .thinking-dots {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 6px 2px;
  }
  .thinking-dots span {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--color-text2);
    animation: thinking 1.4s ease-in-out infinite;
  }
  .thinking-dots span:nth-child(2) { animation-delay: 0.2s; }
  .thinking-dots span:nth-child(3) { animation-delay: 0.4s; }
  .streaming-phase-label {
    font-size: 12px;
    color: var(--color-text2);
    padding: 6px 2px;
    animation: phasePulse 2s ease-in-out infinite;
  }
  @keyframes phasePulse {
    0%, 100% { opacity: 0.55; }
    50% { opacity: 0.9; }
  }
  @keyframes thinking {
    0%, 80%, 100% { opacity: 0.25; transform: scale(0.8); }
    40% { opacity: 1; transform: scale(1); }
  }
  .retry-indicator {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 2px;
    font-size: 12px;
    color: var(--color-text2);
  }
  .retry-indicator span.retry-dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--color-text2);
    animation: thinking 1.4s ease-in-out infinite;
  }
`

/** Where the viewport sat in a session, and whether it was following the end. */
interface SessionScrollState {
  /** The transcript was pinned to the bottom (auto-follow was on). */
  stickToBottom: boolean
  /** Index of the block at the top of the viewport, for anchoring. */
  blockIndex: number | null
  /** That block's top edge, in px from the viewport's top (negative = partly
   *  scrolled past). Anchoring on a block survives layout estimates. */
  blockOffset: number
  /** Raw offset, used when no block could be identified. */
  scrollTop: number
}

type ScrollSettleTarget =
  | { mode: 'bottom' }
  | { mode: 'anchor'; blockIndex: number; blockOffset: number }

export class TlAgentChat extends HTMLElement {
  private _unsubs: (() => void)[] = []
  private error: string | null = null
  private isInitializing = true
  private messagesEl: HTMLElement | null = null
  private containerEl!: HTMLDivElement
  private styleEl!: HTMLStyleElement
  private _toolPopupEl: HTMLElement | null = null
  private _toolPopupDescription: HTMLElement | null = null
  private _toolPopupPills: HTMLElement | null = null
  private _toolPopupBody: HTMLElement | null = null
  private _activeToolId: string | null = null
  private _activeToolSig: string | null = null
  /** Single source of truth for which view owns the messages flex slot. */
  private _inlineSlot: 'messages' | 'trace' | 'tool' = 'messages'
  private static readonly SCROLL_THRESHOLD = 4
  private userScrolledUp = false
  private _programmaticScrollCount = 0
  private _scrollToBottomBtn: HTMLElement | null = null
  private _scrollBtnVisible = false
  private _renderMode: 'initializing' | 'chat' | null = null
  private _errorBanner: HTMLElement | null = null
  private _retryBanner: HTMLElement | null = null
  private _retryCountdownTimer: ReturnType<typeof setInterval> | null = null
  private _currentPhase: string | null = null
  private _phaseStartTime: number = 0
  private _phaseLabelTimer: ReturnType<typeof setInterval> | null = null
  private _lastStreamingBlockCount: number = 0
  private _lastStreamingText: string | null = null
  private _lastStreamEventTime: number = 0
  private _updateMessagesPending: number | null = null
  private static readonly STOPPING_HINT_DELAY_MS = 300
  private _notifyBtn: HTMLElement | null = null
  private _settingsBtn: HTMLElement | null = null
  private _stopBtn: HTMLButtonElement | null = null
  private _stopBtnLabel: HTMLSpanElement | null = null
  private _stopping = false
  private _showStoppingLabel = false
  private _stoppingTimer: ReturnType<typeof setTimeout> | null = null
  private _stopToken = 0
  private _statusEl: HTMLElement | null = null
  private _statusProviderEl: HTMLElement | null = null
  private _statusStatsEl: HTMLElement | null = null
  private _queueEl: HTMLElement | null = null
  private _queueSig = ''
  private _msgActionsEl: HTMLElement | null = null
  private _msgActionsHost: HTMLElement | null = null
  private _stoppedBannerEl: HTMLElement | null = null
  private _providerGridEl: HTMLElement | null = null
  private _sessionTabsEl: HTMLElement | null = null
  private _chatInputEl: TlChatInput | null = null
  private _traceBtn: HTMLElement | null = null
  private _tracePanelEl: TlTracePanel | null = null
  private _closeLightbox: (() => void) | null = null
  private _isZenMode = false
  private _unlistenZenMode: (() => void) | null = null

  private _currentAgentId: string | null = null

  // Per-session scroll cache. Every session is recorded when it stops being
  // displayed, so switching back restores both where the user was and whether
  // the transcript was following new messages.
  private _sessionScrollCache = new Map<string, SessionScrollState>()
  private _currentSessionId: string | null = null
  // A switch stores the state to restore; it is applied by the first render
  // that actually shows the new session's transcript.
  private _pendingRestore: { sessionId: string; previousMessages: DisplayMessage[] | null; state: SessionScrollState } | null = null
  /** Transcript the current DOM was built from — tells a real session change
   *  apart from a re-render of the same transcript. */
  private _renderedMessages: DisplayMessage[] | null = null
  private _scrollSettleRaf: number | null = null
  private _scrollSettleToken = 0

  connectedCallback() {
    this.style.display = 'flex'
    this.style.flexDirection = 'column'
    this.style.flex = '1 1 auto'
    this.style.height = '100%'
    this.style.minHeight = '0'

    this.styleEl = document.createElement('style')
    this.styleEl.textContent = STYLES
    this.appendChild(this.styleEl)

    this.containerEl = document.createElement('div')
    this.containerEl.style.display = 'flex'
    this.containerEl.style.flexDirection = 'column'
    this.containerEl.style.flex = '1 1 auto'
    this.containerEl.style.minHeight = '0'
    this.appendChild(this.containerEl)

    this._currentAgentId = window.ipc?.agentId ?? null
    this.render()
    this.init()
  }

  focusInput() {
    (this._chatInputEl as any)?.focusInput?.()
  }

  disconnectedCallback() {
    this._unlistenZenMode?.()
    this._unlistenZenMode = null
    document.removeEventListener('keydown', this.onPopupKeydown, true)
    this._closeLightbox?.()
    for (const unsub of this._unsubs) unsub()
    this._unsubs.length = 0
    if (this._updateMessagesPending !== null) {
      cancelAnimationFrame(this._updateMessagesPending)
      this._updateMessagesPending = null
    }
    this.cancelScrollSettle()
    this._pendingRestore = null
    this.clearChatRefs()
    this._renderMode = null
  }

  private onOpenSessionInChat = ({ sessionId, label }: DesktopEventMap['open-session-in-chat']) => {
    if (sessionId) {
      agentSession.addOpenSession(sessionId, label || 'Session')
    }
    dispatch('open-sidebar-panel', { panel: 'agent-chat' })
  }

  private onLoadSession = ({ sessionId, label }: DesktopEventMap['load-session']) => {
    if (!sessionId) return
    agentSession.addOpenSession(sessionId, label || 'Session')
    this.loadSession(sessionId)
    dispatch('open-sidebar-panel', { panel: 'agent-chat' })
  }

  private onAgentSwitched = (detail: DesktopEventMap['agent-switched']) => {
    const newAgentId = detail.agentId

    if (newAgentId === this._currentAgentId) return

    // The session cache is keyed by session id, so the agent's sessions keep
    // their parked positions; the active-session event already restored one.
    this.closeToolPopup()
    this._tracePanelEl?.close()
    this.resetStoppingState()
    this.error = null
    this._currentAgentId = newAgentId
  }

  private onCloseCurrentSession = () => {
    const s = agentSession.state
    if (s.activeSessionId) {
      agentSession.removeOpenSession(s.activeSessionId)
    }
  }

  private onSwitchToSession = ({ index }: DesktopEventMap['switch-to-session']) => {
    const open = agentSession.state.openSessions
    if (index >= 0 && index < open.length) {
      const session = open[index]
      if (session.sessionId !== agentSession.state.activeSessionId) {
        this.loadSession(session.sessionId)
      }
    }
  }

  private onCycleSession = ({ direction }: DesktopEventMap['cycle-session']) => {
    const open = agentSession.state.openSessions
    if (open.length <= 1) return
    const activeSessionId = agentSession.state.activeSessionId
    const currentIdx = open.findIndex(s => s.sessionId === activeSessionId)
    const nextIdx = (currentIdx + direction + open.length) % open.length
    const session = open[nextIdx]
    if (session && session.sessionId !== activeSessionId) {
      this.loadSession(session.sessionId)
    }
  }

  private init() {
    this._unsubs.push(
      listen('open-session-in-chat', this.onOpenSessionInChat),
      listen('load-session', this.onLoadSession),
      listen('agent-switched', this.onAgentSwitched),
      listen('close-current-session', this.onCloseCurrentSession),
      listen('switch-to-session', this.onSwitchToSession),
      listen('cycle-session', this.onCycleSession),
    )
    this._unlistenZenMode = window.ipc?.zenMode?.onChanged((isZen: boolean) => {
      this._isZenMode = isZen
    }) ?? null
    document.addEventListener('keydown', this.onPopupKeydown, true)

    if (!agentSession.hasAgentApi()) {
      this.isInitializing = false
      this.render()
      return
    }

    this.subscribeToEvents()

    if (agentSession.state.ready) {
      this.isInitializing = false
    }

    this.render()
  }

  private scheduleUpdateMessages() {
    if (this._updateMessagesPending !== null) return
    this._updateMessagesPending = requestAnimationFrame(() => {
      this._updateMessagesPending = null
      this.updateMessages()
    })
  }

  private subscribeToEvents() {
    this._unsubs.push(listen('agent-state-changed', ({ state, changedKeys }) => {
      const has = (key: keyof AgentSessionState) => changedKeys.includes(key)

      if (has('activeSessionId')) {
        this.onActiveSessionChanged(state.activeSessionId)
        this.updateTraceBtn()
      }

      if (has('streamingMessage')) {
        this.scheduleUpdateMessages()
      }

      if (has('messages')) {
        this.error = null
        this.scheduleUpdateMessages()
        this.updateProviderGridVisibility()
      }

      if (has('isStreaming')) {
        this.error = null
        this.scheduleUpdateMessages()
        this.updateProviderGridVisibility()
        this.updateNotifyBtn()
        this.updateStopBtn()
        this.updateScrollToBottomBtn()
      }

      if (has('ready') && state.ready && this.isInitializing) {
        this.isInitializing = false
        this.render()
      }

      if (has('retryState')) this.updateRetryBanner()
      if (has('notifyOnFinish')) this.updateNotifyBtn()
      if (has('queuedMessages')) this.updateQueue()
      if (has('canContinue') || has('isStreaming') || has('retryState') || has('messages')) {
        this.updateStoppedBanner()
      }
      // The toolbar rides on the transcript, so its refresh goes through the
      // same render pass the messages do.
      if (has('canRewind') || has('retryState')) this.scheduleUpdateMessages()

      const providerKeys: Array<keyof AgentSessionState> = [
        'messages',
        'isStreaming',
        'providerId',
        'selectedProviderId',
        'providerList',
        'statusLine',
        'configStatusLine',
        'providerStatusLines',
      ]
      if (providerKeys.some((key) => has(key))) this.updateStatus()
    }))
  }

  // ── Retry banner ──

  private updateRetryBanner() {
    if (!this._retryBanner) return
    const retryState = agentSession.state.retryState
    if (retryState) {
      this._retryBanner.style.display = ''
      this.renderRetryBannerContent(retryState)
    } else {
      this._retryBanner.style.display = 'none'
      if (this._retryCountdownTimer) {
        clearInterval(this._retryCountdownTimer)
        this._retryCountdownTimer = null
      }
    }
  }

  private renderRetryBannerContent(retryState: { attempt: number; maxAttempts: number; nextRetryAt: number; lastError: string; category: string }) {
    if (!this._retryBanner) return

    if (!this._retryBanner.querySelector('.retry-text')) {
      this._retryBanner.innerHTML = `
        <div class="retry-text">
          <div class="retry-countdown"></div>
          <div class="retry-error"></div>
        </div>
        <div class="retry-actions">
          <button data-action="retry-now">Retry now</button>
          <button data-action="stop-retry">Stop</button>
        </div>
      `
      this._retryBanner.onclick = (e) => {
        const target = (e.target as HTMLElement).closest('[data-action]') as HTMLElement | null
        if (!target) return
        const action = target.dataset.action
        if (action === 'retry-now') agentSession.retryNow()
        else if (action === 'stop-retry') void this.handleStop()
      }
    }

    const countdownEl = this._retryBanner.querySelector('.retry-countdown') as HTMLElement
    const errorEl = this._retryBanner.querySelector('.retry-error') as HTMLElement

    const updateCountdown = () => {
      const remaining = Math.max(0, Math.ceil((retryState.nextRetryAt - Date.now()) / 1000))
      countdownEl.textContent = `Retrying in ${remaining}s\u2026 (attempt ${retryState.attempt}/${retryState.maxAttempts})`
    }

    updateCountdown()
    errorEl.textContent = retryState.lastError

    if (this._retryCountdownTimer) clearInterval(this._retryCountdownTimer)
    this._retryCountdownTimer = setInterval(updateCountdown, 1000)
  }

  // ── Streaming phase indicator ──

  private static PHASE_THRESHOLD_MS = 30_000
  private static DOTS_HTML = '<div class="thinking-dots"><span></span><span></span><span></span></div>'

  private getCurrentPhase(s: typeof agentSession.state): string | null {
    if (!s.isStreaming || s.retryState) return null

    const blocks = s.streamingMessage?.blocks
    if (!blocks || blocks.length === 0) return 'waiting'

    const lastBlock = blocks[blocks.length - 1]
    if (lastBlock.type === 'exec_js') return 'tool'

    const lastText = lastBlock.type === 'text' ? (lastBlock as { text: string }).text : null
    if (blocks.length !== this._lastStreamingBlockCount || lastText !== this._lastStreamingText) {
      this._lastStreamingBlockCount = blocks.length
      this._lastStreamingText = lastText
      this._lastStreamEventTime = Date.now()
    }

    if (Date.now() - this._lastStreamEventTime > TlAgentChat.PHASE_THRESHOLD_MS) {
      return 'idle'
    }

    return 'streaming'
  }

  private getPhaseLabel(phase: string, elapsed: number): string {
    const secs = Math.round(elapsed / 1000)
    switch (phase) {
      case 'waiting': return `Waiting for response ${secs}s`
      case 'tool': return `Running code ${secs}s`
      case 'idle': return `Waiting for response ${secs}s`
      default: return ''
    }
  }

  private updatePhaseLabel(s: typeof agentSession.state): void {
    if (!this.messagesEl) return
    const indicator = this.messagesEl.querySelector<HTMLElement>('#streaming-indicator')
    if (!indicator) return

    const phase = this.getCurrentPhase(s)

    if (phase !== this._currentPhase) {
      this._currentPhase = phase
      this._phaseStartTime = phase === 'idle' ? this._lastStreamEventTime : Date.now()
      this.clearPhaseLabelTimer()
      indicator.innerHTML = phase ? TlAgentChat.DOTS_HTML : ''

      if (phase) {
        this.startPhaseLabelTimer(indicator)
      }
    }
  }

  private startPhaseLabelTimer(indicator: HTMLElement): void {
    this.clearPhaseLabelTimer()

    this._phaseLabelTimer = setInterval(() => {
      const phase = this.getCurrentPhase(agentSession.state)

      if (phase !== this._currentPhase) {
        this._currentPhase = phase
        this._phaseStartTime = phase === 'idle' ? this._lastStreamEventTime : Date.now()
        indicator.innerHTML = phase ? TlAgentChat.DOTS_HTML : ''
        if (!phase) { this.clearPhaseLabelTimer(); return }
        return
      }

      if (!phase || phase === 'streaming') return

      const elapsed = Date.now() - this._phaseStartTime
      if (elapsed < TlAgentChat.PHASE_THRESHOLD_MS) return

      const label = this.getPhaseLabel(phase, elapsed)
      if (!label) return
      const existing = indicator.querySelector('.streaming-phase-label')
      if (existing) {
        existing.textContent = label
      } else {
        indicator.innerHTML = `<div class="streaming-phase-label">${label}</div>`
      }
    }, 1000)
  }

  private clearPhaseLabelTimer(): void {
    if (this._phaseLabelTimer) { clearInterval(this._phaseLabelTimer); this._phaseLabelTimer = null }
  }

  // ── Session actions ──

  private loadSession(sessionId: string) {
    agentSession.loadSession(sessionId).catch(err => {
      this.error = err instanceof Error ? err.message : String(err)
      this.updateErrorBanner()
    })
  }

  // ── Image lightbox ──

  private openImageLightbox(src: string): void {
    if (!this._isZenMode) return

    this._closeLightbox?.()

    const overlay = document.createElement('div')
    overlay.className = 'image-lightbox-overlay'
    const img = document.createElement('img')
    img.src = src
    overlay.appendChild(img)

    const close = () => {
      overlay.remove()
      document.removeEventListener('keydown', onKey)
      this._closeLightbox = null
    }
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        close()
      }
    }
    overlay.addEventListener('click', close)
    document.addEventListener('keydown', onKey)
    document.body.appendChild(overlay)
    this._closeLightbox = close
  }

  // ── Scroll management ──

  private onActiveSessionChanged(newSessionId: string | null): void {
    // DOM still reflects the previous session here (messages re-render on rAF).
    // A hidden messages area has no layout to read, so leave its saved state
    // alone rather than recording a bogus zero.
    if (this._currentSessionId && this._currentSessionId !== newSessionId && this.messagesEl?.clientHeight) {
      const state = this.captureScrollState()
      this._sessionScrollCache.delete(this._currentSessionId)
      this._sessionScrollCache.set(this._currentSessionId, state)
      // Bound the cache: sessions closed long ago can never be returned to.
      while (this._sessionScrollCache.size > 100) {
        const oldest = this._sessionScrollCache.keys().next().value
        if (oldest === undefined) break
        this._sessionScrollCache.delete(oldest)
      }
    }
    this._currentSessionId = newSessionId
    this._tracePanelEl?.close()
    this.resetStoppingState()
    this.cancelScrollSettle()

    const cached = newSessionId ? this._sessionScrollCache.get(newSessionId) : null
    const state: SessionScrollState = cached ?? {
      stickToBottom: true,
      blockIndex: null,
      blockOffset: 0,
      scrollTop: 0,
    }
    this.userScrolledUp = !state.stickToBottom
    this._pendingRestore = newSessionId
      ? { sessionId: newSessionId, previousMessages: this._renderedMessages, state }
      : null
    this.updateScrollToBottomBtn()
  }

  /** Snapshot what the user is looking at right now. */
  private captureScrollState(): SessionScrollState {
    const el = this.messagesEl
    if (!el) {
      return { stickToBottom: true, blockIndex: null, blockOffset: 0, scrollTop: 0 }
    }
    // Off-screen blocks carry layout estimates, so a visible gap does not by
    // itself mean the user scrolled up — trust the explicit intent flag unless
    // the view really is at the end.
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight
    const stickToBottom = !this.userScrolledUp || gap <= TlAgentChat.SCROLL_THRESHOLD
    const elTop = el.getBoundingClientRect().top
    const blocks = el.querySelectorAll<HTMLElement>(':scope > [data-msg-idx]')
    let lo = 0
    let hi = blocks.length - 1
    let first: HTMLElement | null = null
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (blocks[mid].getBoundingClientRect().bottom <= elTop + 1) {
        lo = mid + 1
      } else {
        first = blocks[mid]
        hi = mid - 1
      }
    }
    if (!first) {
      return { stickToBottom, blockIndex: null, blockOffset: 0, scrollTop: el.scrollTop }
    }
    return {
      stickToBottom,
      blockIndex: Number(first.dataset.msgIdx),
      blockOffset: first.getBoundingClientRect().top - elTop,
      scrollTop: el.scrollTop,
    }
  }

  /** Put the viewport back where the session left it, then correct for the
   *  layout settling (skipped blocks revealing their real height). */
  private applyScrollState(state: SessionScrollState): void {
    if (!this.messagesEl) return
    if (state.stickToBottom) {
      this.scrollToBottom()
      this.startScrollSettle({ mode: 'bottom' })
      return
    }
    if (state.blockIndex !== null) {
      const anchor = this.messagesEl.querySelector(`:scope > [data-msg-idx="${state.blockIndex}"]`)
      if (anchor) {
        this.applyAnchorOnce(state.blockIndex, state.blockOffset)
        this.startScrollSettle({ mode: 'anchor', blockIndex: state.blockIndex, blockOffset: state.blockOffset })
      } else {
        // The parked message is gone (rewind, delete, truncation).
        this.setScrollTop(state.scrollTop)
      }
      return
    }
    this.setScrollTop(state.scrollTop)
  }

  private applyAnchorOnce(blockIndex: number, blockOffset: number): boolean {
    const el = this.messagesEl
    if (!el) return false
    const block = el.querySelector<HTMLElement>(`:scope > [data-msg-idx="${blockIndex}"]`)
    if (!block) return false
    const currentOffset = block.getBoundingClientRect().top - el.getBoundingClientRect().top
    const delta = currentOffset - blockOffset
    if (Math.abs(delta) < 1) return false
    this.setScrollTop(el.scrollTop + delta)
    return true
  }

  /** Re-apply the target for a few frames: `content-visibility` means the
   *  transcript's height is estimated until its blocks get near the viewport,
   *  so a single assignment lands short and drifts. A user scroll cancels it. */
  private startScrollSettle(target: ScrollSettleTarget): void {
    this.cancelScrollSettle()
    const token = ++this._scrollSettleToken
    let frames = 0
    const tick = () => {
      this._scrollSettleRaf = null
      if (token !== this._scrollSettleToken || !this.messagesEl) return
      if (frames++ >= 10) return
      const again = target.mode === 'bottom'
        ? this.pinToBottomOnce()
        : this.applyAnchorOnce(target.blockIndex, target.blockOffset)
      // Keep correcting for a few frames even once it looks settled: revealing
      // one block changes the estimated height of the ones above it.
      if (again || frames < 4) this._scrollSettleRaf = requestAnimationFrame(tick)
    }
    this._scrollSettleRaf = requestAnimationFrame(tick)
  }

  private cancelScrollSettle(): void {
    this._scrollSettleToken++
    if (this._scrollSettleRaf !== null) {
      cancelAnimationFrame(this._scrollSettleRaf)
      this._scrollSettleRaf = null
    }
  }

  private handleMessagesScroll = () => {
    if (!this.messagesEl || this._programmaticScrollCount > 0) return
    const distanceFromBottom = this.messagesEl.scrollHeight - this.messagesEl.scrollTop - this.messagesEl.clientHeight
    this.userScrolledUp = distanceFromBottom > TlAgentChat.SCROLL_THRESHOLD
    this.updateScrollToBottomBtn()
  }

  private handleUserScrollIntent = (e: Event) => {
    if (!this.messagesEl) return
    this.cancelScrollSettle()
    if (this.userScrolledUp) return
    if (e.type === 'wheel') {
      const we = e as WheelEvent
      if (we.deltaY >= 0) return
      if (this.messagesEl.scrollTop === 0) return
    }
    this.userScrolledUp = true
    this.updateScrollToBottomBtn()
  }

  private handleScrollKeydown = (e: KeyboardEvent) => {
    if ((e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') && !this.userScrolledUp) {
      if (this.messagesEl && this.messagesEl.scrollTop > 0) {
        this.cancelScrollSettle()
        this.userScrolledUp = true
        this.updateScrollToBottomBtn()
      }
    }
  }

  /** Assign scrollTop as our own move, so the scroll listener does not read it
   *  as the user scrolling away from the end. */
  private setScrollTop(value: number) {
    if (!this.messagesEl) return
    this._programmaticScrollCount++
    this.messagesEl.scrollTop = value
    requestAnimationFrame(() => { this._programmaticScrollCount-- })
  }

  /** True while the transcript still has to be pulled to the end. */
  private pinToBottomOnce(): boolean {
    const el = this.messagesEl
    if (!el || this.userScrolledUp) return false
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight
    if (gap <= TlAgentChat.SCROLL_THRESHOLD) return false
    this.scrollToBottom()
    return true
  }

  private scrollToBottom() {
    if (!this.messagesEl) return
    this.setScrollTop(this.messagesEl.scrollHeight)
  }

  private updateScrollToBottomBtn() {
    if (!this._scrollToBottomBtn) return
    const show = this.userScrolledUp && agentSession.state.isStreaming
    if (show !== this._scrollBtnVisible) {
      this._scrollBtnVisible = show
      this._scrollToBottomBtn.style.display = show ? 'flex' : 'none'
    }
  }

  // ── Render lifecycle ──

  private render() {
    if (!this.containerEl) return

    const mode = (this.isInitializing || !agentSession.state.ready) ? 'initializing' : 'chat'

    if (mode === 'initializing') {
      this.clearChatRefs()
      this.containerEl.innerHTML = `<div class="container" style="display:flex;flex-direction:column;flex:1;min-height:0;height:100%;overflow:hidden;padding:4px 10px 10px;box-sizing:border-box;"><div class="initializing">Initializing agent...</div></div>`
      this._renderMode = 'initializing'
      return
    }

    if (this._renderMode !== 'chat') {
      this.buildChatLayout()
      this._renderMode = 'chat'
    }
    this.updateAll()
  }

  private clearChatRefs() {
    this.cancelScrollSettle()
    this._renderedMessages = null
    this.messagesEl = null
    this._errorBanner = null
    this._retryBanner = null
    if (this._retryCountdownTimer) { clearInterval(this._retryCountdownTimer); this._retryCountdownTimer = null }
    this.clearPhaseLabelTimer()
    this._currentPhase = null
    this._notifyBtn = null
    this._settingsBtn = null
    this._stopBtn = null
    this._stopBtnLabel = null
    this.resetStoppingState()
    this._msgActionsEl = null
    this._msgActionsHost = null
    this._stoppedBannerEl = null
    this._statusEl = null
    this._statusProviderEl = null
    this._statusStatsEl = null
    this._queueEl = null
    this._queueSig = ''
    this._providerGridEl = null
    this._sessionTabsEl = null
    this._chatInputEl = null
    this._scrollToBottomBtn = null
    this._traceBtn = null
    this._tracePanelEl = null
    this._toolPopupEl = null
    this._toolPopupDescription = null
    this._toolPopupPills = null
    this._toolPopupBody = null
    this._inlineSlot = 'messages'
    this._activeToolId = null
    this._activeToolSig = null
  }

  private buildChatLayout() {
    this.clearChatRefs()
    this.containerEl.innerHTML = ''

    const container = document.createElement('div')
    container.className = 'container'
    container.style.cssText = 'display:flex;flex-direction:column;flex:1;min-height:0;height:100%;overflow:hidden;padding:4px 10px 10px;box-sizing:border-box;'

    // Provider grid (sub-component, shown when no messages)
    this._providerGridEl = document.createElement('awfy-provider-grid')
    this._providerGridEl.style.display = 'none'
    this._providerGridEl.addEventListener('provider-error', (e: Event) => {
      this.error = (e as CustomEvent).detail.message
      this.updateErrorBanner()
    })
    container.appendChild(this._providerGridEl)

    // Messages area
    this.messagesEl = document.createElement('div')
    this.messagesEl.className = 'messages'
    this.messagesEl.style.cssText = 'flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;margin:0 -10px;padding:0 10px;'
    this.messagesEl.addEventListener('scroll', this.handleMessagesScroll)
    this.messagesEl.addEventListener('wheel', this.handleUserScrollIntent, { passive: true })
    this.messagesEl.addEventListener('keydown', this.handleScrollKeydown)
    this.messagesEl.addEventListener('mousedown', (e) => {
      // Clicking the scrollbar (or selecting text) is user scroll intent: it
      // must stop the restore's settling pass from fighting it.
      this.cancelScrollSettle()
      const target = e.target as HTMLElement

      // Tool header → open details popup
      const toolHeader = target.closest('.tool-header[data-tool-id]') as HTMLElement | null
      if (toolHeader) {
        e.preventDefault()
        const toolId = toolHeader.dataset.toolId
        if (toolId) this.openToolPopup(toolId)
      }
    })
    this.messagesEl.addEventListener('click', (e) => {
      const target = e.target as HTMLElement

      if (target.tagName === 'IMG') {
        const img = target as HTMLImageElement
        if (img.matches('.user-file-image') || img.closest('.tp-img-wrap')) {
          e.preventDefault()
          this.openImageLightbox(img.src)
          return
        }
      }

      const anchor = target.closest('a[href]') as HTMLAnchorElement | null
      if (!anchor) return
      e.preventDefault()
      const href = anchor.getAttribute('href')
      if (!href) return

      const tabRequest = parseTabLink(href)
      if (tabRequest) {
        window.ipc?.pages.openClientPage(tabRequest)
      } else if (href.startsWith('http://') || href.startsWith('https://')) {
        window.ipc?.dialog.openExternal(href)
      }
    })
    // Scroll-to-bottom button
    this._scrollToBottomBtn = document.createElement('div')
    this._scrollToBottomBtn.className = 'scroll-to-bottom'
    this._scrollToBottomBtn.innerHTML = '<svg viewBox="0 0 12 12"><path d="M6 9L1.5 4.5 2.56 3.44 6 6.88 9.44 3.44 10.5 4.5z"/></svg> New messages'
    this._scrollToBottomBtn.addEventListener('click', () => {
      this.userScrolledUp = false
      this.updateScrollToBottomBtn()
      this.scrollToBottom()
    })
    this.messagesEl.appendChild(this._scrollToBottomBtn)

    container.appendChild(this.messagesEl)

    // Inline panels share the messages flex slot — DOM order matters for the
    // visual position when one of them takes over from messagesEl.
    this.buildToolPopup(container)
    this._tracePanelEl = document.createElement('awfy-trace-panel') as TlTracePanel
    this._tracePanelEl.addEventListener('open', () => this.setInlineSlot('trace'))
    this._tracePanelEl.addEventListener('close', () => {
      if (this._inlineSlot === 'trace') this.setInlineSlot('messages')
    })
    container.appendChild(this._tracePanelEl)

    // Error banner
    this._errorBanner = document.createElement('div')
    this._errorBanner.className = 'error-banner'
    this._errorBanner.style.display = 'none'
    container.appendChild(this._errorBanner)

    // Retry banner
    this._retryBanner = document.createElement('div')
    this._retryBanner.className = 'retry-banner'
    this._retryBanner.style.display = 'none'
    container.appendChild(this._retryBanner)

    // Stopped banner — the only chrome an interrupted turn adds, and it goes
    // away as soon as the turn is continued or the message is changed.
    this._stoppedBannerEl = document.createElement('div')
    this._stoppedBannerEl.className = 'stopped-banner'
    this._stoppedBannerEl.innerHTML =
      `<span class="stopped-text"></span>`
      + `<button data-action="continue" title="Carry on from where it stopped, without sending a message">${CONTINUE_SVG}<span class="stopped-btn-label"></span></button>`
    this._stoppedBannerEl.addEventListener('mousedown', (e) => {
      const btn = (e.target as HTMLElement).closest('button[data-action]') as HTMLElement | null
      if (!btn) return
      e.preventDefault()
      void this.handleTurnAction(btn.dataset.action ?? '')
    })
    container.appendChild(this._stoppedBannerEl)

    const inputArea = document.createElement('div')
    inputArea.className = 'input-area'

    // Queued messages (shown above the composer while streaming). Clicking an
    // item pulls it back into the composer to edit; × drops it.
    this._queueEl = document.createElement('div')
    this._queueEl.className = 'queue-stack'
    this._queueEl.addEventListener('mousedown', (e) => {
      const cancelBtn = (e.target as HTMLElement).closest('.queue-item-cancel') as HTMLElement | null
      if (cancelBtn) {
        e.preventDefault()
        e.stopPropagation()
        const idx = parseInt(cancelBtn.dataset.cancelIdx ?? '-1', 10)
        if (idx >= 0) void agentSession.removeQueuedMessage(idx)
        return
      }
      const itemEl = (e.target as HTMLElement).closest('.queue-item') as HTMLElement | null
      if (!itemEl) return
      e.preventDefault()
      const idx = parseInt(itemEl.dataset.queueIdx ?? '-1', 10)
      if (idx >= 0) void this.handleEditQueuedMessage(idx)
    })
    inputArea.appendChild(this._queueEl)

    const composer = document.createElement('div')
    composer.className = 'composer'

    this._sessionTabsEl = document.createElement('awfy-session-tabs')
    this._sessionTabsEl.addEventListener('session-error', (e: Event) => {
      this.error = (e as CustomEvent).detail.message
      this.updateErrorBanner()
    })
    composer.appendChild(this._sessionTabsEl)

    this._chatInputEl = document.createElement('awfy-chat-input') as TlChatInput
    this._chatInputEl.addEventListener('chat-send', () => {
      this.userScrolledUp = false
      this.error = null
      this.updateScrollToBottomBtn()
      this.updateErrorBanner()
    })
    this._chatInputEl.addEventListener('chat-error', (e: Event) => {
      this.error = (e as CustomEvent).detail.message
      this.updateErrorBanner()
    })
    // The toolbar hides while the composer holds an edit of that same message.
    this._chatInputEl.addEventListener('chat-edit-mode', () => this.updateMessageActions())
    composer.appendChild(this._chatInputEl)

    const bar = document.createElement('div')
    bar.className = 'composer-bar'

    bar.appendChild(makeIconBtn('Attach image', ATTACH_SVG, () => this._chatInputEl?.triggerFileSelect()))
    this._notifyBtn = makeIconBtn(
      'Notify when finished',
      NOTIFY_SVG + '<span class="icon-badge"></span>',
      () => agentSession.setNotifyOnFinish(!agentSession.state.notifyOnFinish),
    )
    bar.appendChild(this._notifyBtn)
    bar.appendChild(makeIconBtn('All sessions', HISTORY_SVG, () => window.ipc?.commandPalette?.show({ screen: 'sessions' })))
    this._traceBtn = makeIconBtn('Function trace', TRACE_SVG, () => this.handleOpenTracePanel())
    this._traceBtn.style.display = 'none'
    bar.appendChild(this._traceBtn)
    this._settingsBtn = makeIconBtn('Settings', GEAR_SVG, () => this.openActiveProviderSettings())
    bar.appendChild(this._settingsBtn)

    const spacer = document.createElement('div')
    spacer.className = 'spacer'
    bar.appendChild(spacer)

    this._stopBtn = document.createElement('button')
    this._stopBtn.className = 'composer-stop'
    this._stopBtn.title = 'Stop generation'
    this._stopBtn.innerHTML = '<span class="composer-stop-sq"></span><span>Stop</span>'
    this._stopBtnLabel = this._stopBtn.querySelector('span:last-child')
    this._stopBtn.style.display = 'none'
    this._stopBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      void this.handleStop()
    })
    bar.appendChild(this._stopBtn)

    composer.appendChild(bar)

    this._statusEl = document.createElement('div')
    this._statusEl.className = 'composer-status'
    this._statusProviderEl = document.createElement('span')
    this._statusProviderEl.className = 'provider-name'
    this._statusStatsEl = document.createElement('span')
    this._statusStatsEl.className = 'provider-stats'
    this._statusEl.append(this._statusProviderEl, this._statusStatsEl)
    composer.appendChild(this._statusEl)

    inputArea.appendChild(composer)

    container.appendChild(inputArea)

    this.containerEl.appendChild(container)
  }

  private handleOpenTracePanel() {
    const panel = this._tracePanelEl
    if (!panel) return
    if (panel.isOpen()) { panel.close(); return }
    const s = agentSession.state
    const sessionId = s.activeSessionId
    if (!sessionId) {
      this.error = 'No active session to show traces for'
      this.updateErrorBanner()
      return
    }
    if (this._activeToolId) this.closeToolPopup()
    void panel.open(sessionId, s.label || '')
  }

  /** Owns visibility of messagesEl + the two inline panels. */
  private setInlineSlot(slot: 'messages' | 'trace' | 'tool') {
    if (this._inlineSlot === slot) return
    this._inlineSlot = slot
    const target = slot === 'messages' ? '' : 'none'
    if (this.messagesEl && this.messagesEl.style.display !== target) {
      this.messagesEl.style.display = target
    }
    if (this._toolPopupEl) this._toolPopupEl.hidden = slot !== 'tool'
    // Trace panel manages its own `hidden` via open()/close().
  }

  private buildToolPopup(container: HTMLElement) {
    const popup = document.createElement('div')
    popup.className = 'tool-popup'
    popup.hidden = true

    const header = document.createElement('div')
    header.className = 'tool-popup-header'

    const description = document.createElement('div')
    description.className = 'tool-popup-description'

    const pills = document.createElement('div')
    pills.className = 'tool-popup-pills'

    const closeBtn = document.createElement('button')
    closeBtn.className = 'tool-popup-close'
    closeBtn.type = 'button'
    closeBtn.title = 'Close'
    closeBtn.setAttribute('aria-label', 'Close tool details')
    closeBtn.innerHTML = CLOSE_ICON_SVG
    closeBtn.addEventListener('mousedown', (e) => {
      e.preventDefault()
      this.closeToolPopup()
    })

    header.append(description, pills, closeBtn)

    const body = document.createElement('div')
    body.className = 'tool-popup-body'
    body.addEventListener('click', this.onToolPopupBodyClick)

    popup.append(header, body)
    container.appendChild(popup)

    this._toolPopupEl = popup
    this._toolPopupDescription = description
    this._toolPopupPills = pills
    this._toolPopupBody = body
  }

  private onToolPopupBodyClick = (e: Event) => {
    const target = e.target as HTMLElement
    const copyBtn = target.closest('.tp-copy[data-copy]') as HTMLButtonElement | null
    if (!copyBtn) return
    e.preventDefault()
    e.stopPropagation()
    const key = copyBtn.dataset.copy
    const tool = key ? this.findActiveTool() : null
    if (!tool || !key) return
    void copyToButton(copyBtn, resolveToolCopyText(tool, key))
  }

  private findActiveTool(): ToolPair | null {
    if (!this._activeToolId) return null
    const s = agentSession.state
    if (s.streamingMessage) {
      const fromStream = findToolPair([s.streamingMessage], this._activeToolId)
      if (fromStream) return fromStream
    }
    return findToolPair(s.messages, this._activeToolId)
  }

  private toolSignature(tool: ToolPair): string {
    let n = 0
    if (Array.isArray(tool.result)) {
      for (const item of tool.result as Array<Record<string, unknown>>) {
        if (typeof item.text === 'string') n += item.text.length
        else if (typeof item.data === 'string') n += item.data.length
      }
    } else if (tool.result !== null) {
      n = 1
    }
    return `${tool.code.length}|${tool.isError ? 1 : 0}|${n}`
  }

  private openToolPopup(toolId: string) {
    if (this._tracePanelEl?.isOpen()) this._tracePanelEl.close()
    this._activeToolId = toolId
    const tool = this.findActiveTool()
    if (!tool) { this._activeToolId = null; return }
    this.renderToolPopup(tool, true)
    this.setInlineSlot('tool')
  }

  private renderToolPopup(tool: ToolPair, resetScroll: boolean) {
    if (!this._toolPopupDescription || !this._toolPopupPills || !this._toolPopupBody) return
    // Parse once, share with both renderers — avoids re-parsing the result blob per paint.
    const parsed = parseToolResult(tool.result)
    this._toolPopupDescription.textContent = tool.description
    this._toolPopupDescription.title = tool.description
    this._toolPopupPills.innerHTML = renderToolStatusPillHtml(tool, parsed)
    this._toolPopupBody.innerHTML = renderToolDetailsHtml(tool, parsed)
    if (resetScroll) this._toolPopupBody.scrollTop = 0
    this._activeToolSig = this.toolSignature(tool)
  }

  private refreshToolPopup() {
    if (!this._activeToolId) return
    const tool = this.findActiveTool()
    if (!tool) return
    const sig = this.toolSignature(tool)
    if (sig === this._activeToolSig) return
    this.renderToolPopup(tool, false)
  }

  private closeToolPopup() {
    if (this._toolPopupBody) this._toolPopupBody.innerHTML = ''
    this._activeToolId = null
    this._activeToolSig = null
    this.setInlineSlot('messages')
  }

  private onPopupKeydown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && this._activeToolId) {
      e.preventDefault()
      e.stopPropagation()
      this.closeToolPopup()
    }
  }

  private resetStoppingState() {
    this._stopToken++
    this._stopping = false
    this._showStoppingLabel = false
    if (this._stoppingTimer) {
      clearTimeout(this._stoppingTimer)
      this._stoppingTimer = null
    }
    this.updateStopBtn()
  }

  private async handleEditQueuedMessage(index: number) {
    const sessionId = agentSession.state.activeSessionId
    try {
      const removed = await agentSession.removeQueuedMessage(index)
      if (removed && sessionId === agentSession.state.activeSessionId) {
        this._chatInputEl?.restoreDraft([removed])
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e)
      this.updateErrorBanner()
    }
  }

  private async handleStop() {
    if (this._stopping) return
    this._stopping = true
    const sessionId = agentSession.state.activeSessionId
    const token = ++this._stopToken
    // Only show "Stopping…" if the abort takes long enough to be noticeable,
    // avoiding unreadable label flicker on fast stops.
    this._stoppingTimer = setTimeout(() => {
      this._stoppingTimer = null
      if (token !== this._stopToken || !this._stopping) return
      this._showStoppingLabel = true
      this.updateStopBtn()
    }, TlAgentChat.STOPPING_HINT_DELAY_MS)

    try {
      const unsent = await agentSession.abort()
      if (token === this._stopToken && sessionId === agentSession.state.activeSessionId && unsent.length > 0) {
        this._chatInputEl?.restoreDraft(unsent)
      }
    } catch (e) {
      if (token !== this._stopToken) return
      this.error = e instanceof Error ? e.message : String(e)
      this.updateErrorBanner()
    } finally {
      if (token === this._stopToken) {
        this.resetStoppingState()
      }
    }
  }

  // ── Targeted update methods ──

  /** Full UI sync — called on initial render and mode switch. */
  private updateAll() {
    this.updateMessages()
    this.updateProviderGridVisibility()
    this.updateErrorBanner()
    this.updateRetryBanner()
    this.updateNotifyBtn()
    this.updateStopBtn()
    this.updateTraceBtn()
    this.updateStatus()
    this.updateQueue()
    this.updateStoppedBanner()
  }

  /** Update the messages area only (hot path during streaming). */
  private updateMessages() {
    const s = agentSession.state
    const hasMessages = s.messages.length > 0 || s.isStreaming
    const inlineActive = this._inlineSlot !== 'messages'
    const target = (hasMessages && !inlineActive) ? '' : 'none'

    if (this.messagesEl && this.messagesEl.style.display !== target) {
      this.messagesEl.style.display = target
    }

    if (!this.messagesEl || !hasMessages) {
      this.updateMessageActions()
      return
    }

    const allMessages = s.isStreaming && s.streamingMessage
      ? [...s.messages, s.streamingMessage]
      : s.messages
    const displayBlocks = buildRenderBlocks(allMessages)

    const prevChildCount = this.messagesEl.childElementCount
    const prevScrollTop = this.messagesEl.scrollTop
    // Apply a switch's saved position only once the new transcript is what is
    // actually on screen; a render of the old transcript must not eat it.
    const pending = this._pendingRestore
    const restore = pending
      && pending.sessionId === s.activeSessionId
      && (pending.previousMessages === null || s.messages !== pending.previousMessages)
      ? pending
      : null
    if (restore) this._pendingRestore = null

    updateMessagesEl(this.messagesEl, displayBlocks, s.isStreaming, s.activeSessionId)
    this._renderedMessages = s.messages
    this.updatePhaseLabel(s)
    this.refreshToolPopup()

    if (this._scrollToBottomBtn && this.messagesEl.childElementCount !== prevChildCount) {
      this.messagesEl.appendChild(this._scrollToBottomBtn)
    }

    this.updateMessageActions()

    if (restore) {
      this.applyScrollState(restore.state)
    } else if (!this.userScrolledUp) {
      if (this.pinToBottomOnce() && this._scrollSettleRaf === null) {
        this.startScrollSettle({ mode: 'bottom' })
      }
    } else if (this.messagesEl.scrollTop !== prevScrollTop) {
      this.setScrollTop(prevScrollTop)
    }
    this.updateScrollToBottomBtn()
  }

  private updateProviderGridVisibility() {
    if (!this._providerGridEl) return
    const s = agentSession.state
    const hasMessages = s.messages.length > 0 || s.isStreaming
    if (hasMessages) {
      this._providerGridEl.style.display = 'none'
    } else {
      this._providerGridEl.style.display = ''
      this._providerGridEl.style.justifyContent = 'center'
      this._providerGridEl.style.flex = '1'
    }
  }

  private updateErrorBanner() {
    if (!this._errorBanner) return
    if (this.error) {
      this._errorBanner.style.display = ''
      this._errorBanner.textContent = this.error
    } else {
      this._errorBanner.style.display = 'none'
    }
  }

  private updateNotifyBtn() {
    if (!this._notifyBtn) return
    const s = agentSession.state
    this._notifyBtn.classList.toggle('active', s.notifyOnFinish)
  }

  // ── Last-turn actions ──

  /** Show the stopped banner only while the last turn is genuinely unfinished.
   *  A turn ends unfinished two ways and they don't read the same, so the
   *  wording follows whichever it was. */
  private updateStoppedBanner() {
    if (!this._stoppedBannerEl) return
    const s = agentSession.state
    const show = s.canContinue && !s.isStreaming && !s.retryState
    this._stoppedBannerEl.classList.toggle('visible', show)
    if (!show) return

    const last = s.messages[s.messages.length - 1]
    const failed = !!last && last.role === 'assistant' && last.blocks.some(b => b.type === 'error')
    const textEl = this._stoppedBannerEl.querySelector('.stopped-text')
    const labelEl = this._stoppedBannerEl.querySelector('.stopped-btn-label')
    // The transcript already shows what went wrong, so the banner only needs
    // to name the state and offer the way out of it.
    const text = failed ? 'Response failed' : 'You stopped this response'
    const label = failed ? 'Try again' : 'Continue'
    if (textEl && textEl.textContent !== text) textEl.textContent = text
    if (labelEl && labelEl.textContent !== label) labelEl.textContent = label
  }

  /** Park the hover toolbar on the last message the user sent, or take it out
   *  of the DOM when there's nothing to act on. One element gets moved rather
   *  than markup added per message, so the transcript's incremental renderer
   *  and its block cache are left alone. */
  private updateMessageActions() {
    const s = agentSession.state
    const editing = this._chatInputEl?.isEditing() ?? false
    const show = s.canRewind && !s.isStreaming && !s.retryState && !editing

    // The host is tracked rather than read back off the toolbar: a render pass
    // can rewrite the block's innerHTML and drop the toolbar out of the DOM,
    // which would otherwise strand the containment override on the old block.
    const detach = () => {
      this._msgActionsHost?.classList.remove('has-msg-actions')
      this._msgActionsHost = null
      this._msgActionsEl?.remove()
    }

    if (!show || !this.messagesEl) {
      detach()
      return
    }

    let host: HTMLElement | null = null
    const wrappers = this.messagesEl.querySelectorAll<HTMLElement>(':scope > [data-msg-idx]')
    for (let i = wrappers.length - 1; i >= 0; i--) {
      if (wrappers[i].querySelector(':scope > .block-user')) { host = wrappers[i]; break }
    }
    if (!host) {
      detach()
      return
    }

    if (!this._msgActionsEl) {
      const el = document.createElement('div')
      el.className = 'msg-actions'
      el.innerHTML =
        `<button data-action="edit-last" title="Edit (\u2191)" aria-label="Edit message">${EDIT_SVG}</button>`
        + `<button data-action="resend-last" title="Send again" aria-label="Send message again">${RESEND_SVG}</button>`
        + `<button data-action="delete-last" title="Delete" aria-label="Delete message">${TRASH_SVG}</button>`
      el.addEventListener('mousedown', (e) => {
        const btn = (e.target as HTMLElement).closest('button[data-action]') as HTMLElement | null
        if (!btn) return
        e.preventDefault()
        void this.handleTurnAction(btn.dataset.action ?? '')
      })
      this._msgActionsEl = el
    }

    // The block's innerHTML is rewritten whenever its content changes, so the
    // toolbar has to be put back after every render pass.
    if (this._msgActionsEl.parentElement !== host) {
      if (this._msgActionsHost !== host) detach()
      this._msgActionsHost = host
      host.classList.add('has-msg-actions')
      host.appendChild(this._msgActionsEl)
    }
  }

  private async handleTurnAction(action: string) {
    this.error = null
    this.updateErrorBanner()
    try {
      switch (action) {
        case 'continue':
          this.userScrolledUp = false
          await agentSession.continueTurn()
          break
        case 'edit-last':
          this._chatInputEl?.beginEditLastMessage()
          break
        case 'resend-last':
          this.userScrolledUp = false
          await agentSession.resendLastMessage()
          break
        case 'delete-last':
          await agentSession.deleteLastMessage()
          break
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e)
      this.updateErrorBanner()
    }
  }

  private updateStopBtn() {
    if (!this._stopBtn) return
    const s = agentSession.state
    if (!s.isStreaming && this._stopping) {
      this._stopping = false
      this._showStoppingLabel = false
      if (this._stoppingTimer) {
        clearTimeout(this._stoppingTimer)
        this._stoppingTimer = null
      }
    }
    this._stopBtn.style.display = s.isStreaming ? '' : 'none'
    this._stopBtn.disabled = this._showStoppingLabel
    if (this._stopBtnLabel) {
      this._stopBtnLabel.textContent = this._showStoppingLabel ? 'Stopping\u2026' : 'Stop'
    }
  }

  /** Render the pending queue above the composer. Rebuilds only when the set
   *  of queued messages actually changes (the snapshot hands us a fresh array
   *  reference on every streaming tick). */
  private updateQueue() {
    if (!this._queueEl) return
    const queue = agentSession.state.queuedMessages
    const sig = queue.length + ':' + queue.map(m => `${m.text.length}:${m.fileCount}:${m.text}`).join('|')
    if (sig === this._queueSig) return
    this._queueSig = sig

    if (queue.length === 0) {
      this._queueEl.classList.remove('has-items')
      this._queueEl.innerHTML = ''
      return
    }

    const count = queue.length
    const itemsHtml = queue.map((m, i) => {
      const trimmed = m.text.trim()
      const textHtml = trimmed
        ? escapeHtml(trimmed)
        : '<span class="queue-placeholder">Attachment only</span>'
      const filesHtml = m.fileCount > 0
        ? `<span class="queue-item-files" title="${m.fileCount} attachment${m.fileCount !== 1 ? 's' : ''}">${QUEUE_PAPERCLIP_SVG}${m.fileCount}</span>`
        : ''
      return `<div class="queue-item" data-queue-idx="${i}" title="Click to edit">
        <div class="queue-item-text">${textHtml}</div>
        ${filesHtml}
        <button class="queue-item-cancel" data-cancel-idx="${i}" title="Remove from queue" aria-label="Remove from queue">${QUEUE_CANCEL_SVG}</button>
      </div>`
    }).join('')

    this._queueEl.innerHTML = `<div class="queue-header">${QUEUE_CLOCK_SVG}<span>Queued</span><span class="queue-sub">${count} message${count !== 1 ? 's' : ''} · click to edit</span></div>${itemsHtml}`
    this._queueEl.classList.add('has-items')
  }

  private updateTraceBtn() {
    if (!this._traceBtn) return
    const s = agentSession.state
    this._traceBtn.style.display = s.activeSessionId ? '' : 'none'
  }

  private updateStatus() {
    if (!this._statusEl || !this._statusProviderEl || !this._statusStatsEl) return
    const s = agentSession.state
    const hasMessages = s.messages.length > 0 || s.isStreaming
    const providerId = hasMessages ? s.providerId : s.selectedProviderId
    const provider = s.providerList.find(p => p.id === providerId)
    const providerName = provider?.name || providerId || ''
    const statusLine = s.statusLine || (hasMessages
      ? s.configStatusLine
      : (s.providerStatusLines.get(providerId) || ''))
    const stats = statusLine ? (providerName ? ' · ' + statusLine : statusLine) : ''

    if (this._statusProviderEl.textContent !== providerName) this._statusProviderEl.textContent = providerName
    if (this._statusStatsEl.textContent !== stats) this._statusStatsEl.textContent = stats
    const title = providerName && statusLine ? providerName + ' · ' + statusLine : (providerName || statusLine)
    if (this._statusEl.title !== title) this._statusEl.title = title
  }

  // ── Provider actions ──

  private openActiveProviderSettings() {
    const s = agentSession.state
    const providerId = s.messages.length > 0 ? s.providerId : s.selectedProviderId
    const provider = s.providerList.find(p => p.id === providerId)
    if (provider?.settingsView) {
      this.openProviderSettingsView(provider.settingsView)
    }
  }

  private async openProviderSettingsView(viewName: string) {
    try {
      await window.ipc?.pages.openClientPage({
        source: { type: 'view', name: viewName },
      })
    } catch (e) {
      console.error('[agent-chat] failed to open provider settings view', e)
    }
  }
}
