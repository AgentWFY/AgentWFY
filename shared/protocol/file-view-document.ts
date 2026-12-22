import path from 'path';
import { encodeAgentFilePath } from './view-document.js';

export type FileViewKind =
  | 'html'
  | 'pdf'
  | 'image'
  | 'svg'
  | 'video'
  | 'audio'
  | 'markdown'
  | 'csv'
  | 'json'
  | 'text'
  | 'binary';

const HTML_EXTS = new Set(['.html', '.htm', '.xhtml']);
const PDF_EXTS = new Set(['.pdf']);
const SVG_EXTS = new Set(['.svg']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.ogv', '.mov', '.m4v']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac']);
const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.mdx']);
const CSV_EXTS = new Set(['.csv', '.tsv']);
const JSON_EXTS = new Set(['.json']);
const BINARY_EXTS = new Set([
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar',
  '.dmg', '.pkg', '.deb', '.rpm', '.exe', '.msi', '.dll', '.so', '.dylib',
  '.wasm', '.sqlite', '.sqlite3', '.db', '.db-shm', '.db-wal',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.bin', '.dat', '.class', '.pyc', '.o', '.a', '.jar',
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.awfy',
]);

export function classifyFileViewKind(filePath: string): FileViewKind {
  const ext = path.posix.extname(filePath.replace(/\\/g, '/')).toLowerCase();
  if (HTML_EXTS.has(ext)) return 'html';
  if (PDF_EXTS.has(ext)) return 'pdf';
  if (SVG_EXTS.has(ext)) return 'svg';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (MARKDOWN_EXTS.has(ext)) return 'markdown';
  if (CSV_EXTS.has(ext)) return 'csv';
  if (JSON_EXTS.has(ext)) return 'json';
  if (BINARY_EXTS.has(ext)) return 'binary';
  return 'text';
}

export function looksLikeHtmlDocument(content: string): boolean {
  const trimmed = content.trimStart();
  return /^<!doctype\s+html\b/i.test(trimmed) || /^<html(?:\s|>)/i.test(trimmed);
}

export function isBinaryContent(content: string): boolean {
  return content.includes('\0');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function baseName(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function parentDir(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(0, idx + 1) : '';
}

function extName(relPath: string): string {
  return path.posix.extname(relPath.replace(/\\/g, '/')).toLowerCase().replace(/^\./, '');
}

function formatBytes(size?: number): string {
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}

function fileAssetUrl(relPath: string): string {
  return `/file/${encodeAgentFilePath(relPath)}`;
}

function renderHeaderIdent(relPath: string): string {
  const name = baseName(relPath);
  const dir = parentDir(relPath);
  return `<div class="fv-ident" title="${escapeHtml(relPath)}">`
    + `<span class="fv-name">${escapeHtml(name)}</span>`
    + (dir ? `<span class="fv-path">${escapeHtml(dir)}</span>` : '')
    + `</div>`;
}

const SHARED_CHROME_STYLES = `
html, body { height: 100%; overflow: hidden; }
body {
  display: flex;
  flex-direction: column;
  background: var(--color-bg1);
  color: var(--color-text3);
  font-size: 13px;
}
.fv-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 40px;
  padding: 6px 14px;
  background: var(--color-bg2);
  border-bottom: 1px solid var(--color-border);
  flex-shrink: 0;
  flex-wrap: wrap;
}
.fv-ident {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  flex: 1 1 200px;
}
.fv-name {
  font-weight: 600;
  font-size: 13px;
  color: var(--color-text4);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.fv-path {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--color-text2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.fv-meta {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--color-text2);
  white-space: nowrap;
}
.fv-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  flex-wrap: wrap;
}
.fv-seg {
  display: inline-flex;
  background: var(--color-bg3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  padding: 2px;
  gap: 2px;
}
.fv-seg button {
  border: 0;
  background: transparent;
  color: var(--color-text1);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  padding: 3px 9px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: background var(--transition-fast), color var(--transition-fast);
}
.fv-seg button:hover { color: var(--color-text4); }
.fv-seg button.active {
  background: var(--color-surface);
  color: var(--color-text4);
  box-shadow: 0 1px 2px rgba(0,0,0,0.08);
}
.fv-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: 1px solid var(--color-border);
  background: var(--color-surface);
  color: var(--color-text3);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  padding: 4px 9px;
  border-radius: var(--radius-md);
  cursor: pointer;
  transition: background var(--transition-fast), border-color var(--transition-fast), color var(--transition-fast);
}
.fv-btn:hover { background: var(--color-bg3); color: var(--color-text4); }
.fv-btn.active {
  border-color: var(--color-accent);
  color: var(--color-accent);
  background: color-mix(in srgb, var(--color-accent) 10%, var(--color-surface));
}
.fv-input {
  background: var(--color-input-bg);
  border: 1px solid var(--color-input-border);
  border-radius: var(--radius-md);
  color: var(--color-text3);
  font: inherit;
  font-size: 12px;
  padding: 4px 9px;
  outline: none;
  width: 170px;
  max-width: 100%;
}
.fv-input:focus { border-color: var(--color-focus-border); }
.fv-main {
  flex: 1;
  min-height: 0;
  overflow: auto;
  position: relative;
}
.fv-code {
  padding: 12px 0 24px;
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.6;
  color: var(--color-text3);
  tab-size: 2;
  min-width: max-content;
}
.fv-code.wrap { min-width: 0; width: 100%; }
.fv-line {
  display: flex;
  padding: 0 16px 0 0;
}
.fv-ln {
  min-width: 48px;
  padding: 0 12px 0 10px;
  text-align: right;
  color: var(--color-text2);
  opacity: 0.52;
  user-select: none;
  flex-shrink: 0;
  border-right: 1px solid var(--color-border);
  margin-right: 14px;
}
.fv-lt {
  white-space: pre;
  flex: 1;
  min-width: 0;
}
.fv-code.wrap .fv-lt {
  white-space: pre-wrap;
  word-break: break-word;
}
.fv-checker {
  background-image:
    linear-gradient(45deg, color-mix(in srgb, var(--color-text2) 16%, transparent) 25%, transparent 25%),
    linear-gradient(-45deg, color-mix(in srgb, var(--color-text2) 16%, transparent) 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, color-mix(in srgb, var(--color-text2) 16%, transparent) 75%),
    linear-gradient(-45deg, transparent 75%, color-mix(in srgb, var(--color-text2) 16%, transparent) 75%);
  background-size: 16px 16px;
  background-position: 0 0, 0 8px, 8px -8px, -8px 0;
}
.hl-tag{color:#be3631}.hl-attr{color:#9a6600}.hl-aval{color:#50852a}
.hl-str{color:#50852a}.hl-kw{color:#a626a4}.hl-num{color:#986801}
.hl-cmt{color:#8b909a;font-style:italic}.hl-key{color:#1a6fb5}
@media (prefers-color-scheme: dark) {
  .hl-tag{color:#e06c75}.hl-attr{color:#d19a66}.hl-aval{color:#98c379}
  .hl-str{color:#98c379}.hl-kw{color:#c678dd}.hl-num{color:#d19a66}
  .hl-cmt{color:#6a737d;font-style:italic}.hl-key{color:#61afef}
}
`;

// Shared client-side helper to render line-numbered code safely into a container.
const CLIENT_CODE_RENDERER = `
  function escHtml(s) {
    return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }
  function highlightJsonLine(text) {
    return escHtml(text).replace(
      /(&quot;(?:\\\\u[a-zA-Z0-9]{4}|\\\\[^u]|[^\\\\&]|&(?!quot;))*&quot;(\\s*:)?|\\b(?:true|false|null)\\b|-?\\d+(?:\\.\\d*)?(?:[eE][+\\-]?\\d+)?)/g,
      (match, _g1, isKey) => {
        if (isKey) return '<span class="hl-key">' + match + '</span>';
        if (match.startsWith('&quot;')) return '<span class="hl-str">' + match + '</span>';
        if (/^(true|false|null)$/.test(match)) return '<span class="hl-kw">' + match + '</span>';
        return '<span class="hl-num">' + match + '</span>';
      }
    );
  }
  function highlightLine(line, ext) {
    if (!line) return ' ';
    if (ext === 'json' || ext === 'jsonc') return highlightJsonLine(line);
    if (ext === 'html' || ext === 'htm' || ext === 'xml' || ext === 'svg') {
      return escHtml(line)
        .replace(/(&lt;!--.*?--&gt;)/g, '<span class="hl-cmt">$1</span>')
        .replace(/(&lt;\\/?[a-zA-Z][a-zA-Z0-9:-]*)([^&]*?)(\\/?&gt;)/g, (_, o, a, c) => {
          const ca = a.replace(/(\\s+[a-zA-Z0-9:-]+)(=)(&quot;[^&]*&quot;)/g, '<span class="hl-attr">$1</span>$2<span class="hl-aval">$3</span>');
          return '<span class="hl-tag">' + o + '</span>' + ca + '<span class="hl-tag">' + c + '</span>';
        });
    }
    if (['js','mjs','cjs','ts','tsx','jsx','css','scss','py','sql','sh','bash','zsh','go','rs','java','c','cpp'].includes(ext)) {
      const kwRe = ext === 'sql'
        ? /\\b(?:SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|INDEX|DROP|ALTER|JOIN|LEFT|RIGHT|INNER|ON|GROUP|BY|ORDER|LIMIT|AS|AND|OR|NOT|NULL|PRIMARY|KEY|DEFAULT|TEXT|INTEGER|REAL|BLOB)\\b/gi
        : /\\b(?:const|let|var|function|return|if|else|for|while|switch|case|break|continue|class|extends|new|try|catch|finally|throw|async|await|import|export|from|default|type|interface|enum|def|elif|pass|with|lambda|struct|impl|fn|pub|use|match|true|false|null|undefined|None|True|False)\\b/g;
      const tokRe = /(\\/\\/[^\\n]*|#[^\\n]*|--[^\\n]*|&quot;(?:\\\\.|[^&\\\\]|&(?!quot;))*&quot;|'(?:\\\\.|[^'\\\\])*'|\`(?:\\\\.|[^\`\\\\])*\`|\\b\\d+(?:\\.\\d+)?\\b)/g;
      const escaped = escHtml(line);
      let out = '', last = 0, m;
      while ((m = tokRe.exec(escaped)) !== null) {
        if (m.index > last) out += escaped.slice(last, m.index).replace(kwRe, '<span class="hl-kw">$&</span>');
        const tok = m[0];
        if (tok.startsWith('//') || (tok.startsWith('#') && ['py','sh','bash','zsh'].includes(ext)) || (tok.startsWith('--') && ext === 'sql')) {
          out += '<span class="hl-cmt">' + tok + '</span>';
        } else if (tok.startsWith('&quot;') || tok.startsWith("'") || tok.startsWith('\`')) {
          out += '<span class="hl-str">' + tok + '</span>';
        } else if (/^\\d/.test(tok)) {
          out += '<span class="hl-num">' + tok + '</span>';
        } else {
          out += tok;
        }
        last = tokRe.lastIndex;
      }
      if (last < escaped.length) out += escaped.slice(last).replace(kwRe, '<span class="hl-kw">$&</span>');
      return out;
    }
    return escHtml(line);
  }
  function renderLines(container, text, ext) {
    const lines = String(text || '').split('\\n');
    const hl = text.length < 300000;
    const parts = new Array(lines.length);
    for (let i = 0; i < lines.length; i++) {
      const content = hl ? highlightLine(lines[i], ext) : (escHtml(lines[i]) || ' ');
      parts[i] = '<div class="fv-line"><span class="fv-ln">' + (i + 1) + '</span><span class="fv-lt">' + content + '</span></div>';
    }
    container.innerHTML = parts.join('');
    return lines.length;
  }
`;

export function buildImageFileViewHtml(
  relPath: string,
  options?: { isSvg?: boolean; size?: number },
): string {
  const name = baseName(relPath);
  const src = fileAssetUrl(relPath);
  const isSvg = Boolean(options?.isSvg);
  const sizeText = formatBytes(options?.size);

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(name)}</title>
<style>
${SHARED_CHROME_STYLES}
.stage {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100%;
  padding: 24px;
  background: var(--color-bg2);
}
.stage.zoomed {
  align-items: flex-start;
  justify-content: flex-start;
}
.stage img {
  display: block;
  max-width: 100%;
  max-height: calc(100vh - 96px);
  object-fit: contain;
  border-radius: var(--radius-sm);
  border: 1px solid color-mix(in srgb, var(--color-border) 80%, transparent);
  box-shadow: 0 2px 12px rgba(0, 0, 0, 0.12);
  cursor: zoom-in;
}
.stage.zoomed img {
  max-width: none;
  max-height: none;
  cursor: zoom-out;
}
.stage-err {
  text-align: center;
  color: var(--color-red-fg);
  font-family: var(--font-mono);
  font-size: 12px;
  padding: 32px;
}
#sourcePane { display: none; }
</style>
</head>
<body>
<div class="fv-bar">
  ${renderHeaderIdent(relPath)}
  <span class="fv-meta" id="dims">${escapeHtml(sizeText)}</span>
  <div class="fv-actions">
    ${isSvg ? '<div class="fv-seg" id="modeSeg"><button type="button" data-mode="preview" class="active">Preview</button><button type="button" data-mode="source">Source</button></div>' : ''}
    <button type="button" class="fv-btn" id="zoomOut" title="Zoom out">−</button>
    <button type="button" class="fv-btn active" id="zoomFit" title="Fit to window">Fit</button>
    <button type="button" class="fv-btn" id="zoom100" title="Actual size">100%</button>
    <button type="button" class="fv-btn" id="zoomIn" title="Zoom in">+</button>
    <button type="button" class="fv-btn" id="checkerBtn" title="Toggle transparency grid">Grid</button>
    ${isSvg ? '<button type="button" class="fv-btn" id="copyBtn" style="display:none">Copy</button>' : ''}
  </div>
</div>
<div class="fv-main" id="main">
  <div class="stage" id="stage">
    <img id="img" src="${escapeHtml(src)}" alt="${escapeHtml(name)}" />
  </div>
  ${isSvg ? '<div id="sourcePane"><div class="fv-code" id="srcCode"></div></div>' : ''}
</div>
<script>
(() => {
  ${isSvg ? CLIENT_CODE_RENDERER : ''}
  const img = document.getElementById('img');
  const stage = document.getElementById('stage');
  const dims = document.getElementById('dims');
  const zoomFit = document.getElementById('zoomFit');
  const zoom100 = document.getElementById('zoom100');
  const zoomIn = document.getElementById('zoomIn');
  const zoomOut = document.getElementById('zoomOut');
  const checkerBtn = document.getElementById('checkerBtn');
  const sizeText = ${safeJsonForScript(sizeText)};
  const srcUrl = ${safeJsonForScript(src)};
  const isSvg = ${isSvg ? 'true' : 'false'};
  let zoom = null;
  let naturalW = 0;
  let naturalH = 0;

  function updateMeta() {
    const parts = [];
    if (naturalW && naturalH) parts.push(naturalW + ' × ' + naturalH);
    if (zoom != null) parts.push(Math.round(zoom * 100) + '%');
    if (sizeText) parts.push(sizeText);
    dims.textContent = parts.join(' · ');
  }

  function applyZoom(next) {
    zoom = next;
    zoomFit.classList.toggle('active', zoom === null);
    zoom100.classList.toggle('active', zoom === 1);
    if (zoom === null) {
      stage.classList.remove('zoomed');
      img.style.width = '';
      img.style.height = '';
    } else {
      stage.classList.add('zoomed');
      const baseW = naturalW || img.clientWidth || 400;
      img.style.width = Math.max(16, Math.round(baseW * zoom)) + 'px';
      img.style.height = 'auto';
    }
    updateMeta();
  }

  img.addEventListener('load', () => {
    naturalW = img.naturalWidth;
    naturalH = img.naturalHeight;
    updateMeta();
  });
  img.addEventListener('error', () => {
    stage.innerHTML = '';
    const errEl = document.createElement('div');
    errEl.className = 'stage-err';
    errEl.textContent = 'Failed to load image: ' + ${safeJsonForScript(relPath)};
    stage.appendChild(errEl);
  });
  img.addEventListener('click', () => applyZoom(zoom === null ? 1 : null));
  zoomFit.addEventListener('click', () => applyZoom(null));
  zoom100.addEventListener('click', () => applyZoom(1));
  zoomIn.addEventListener('click', () => applyZoom(Math.min(8, (zoom ?? 1) * 1.25)));
  zoomOut.addEventListener('click', () => applyZoom(Math.max(0.1, (zoom ?? 1) / 1.25)));
  checkerBtn.addEventListener('click', () => {
    const on = stage.classList.toggle('fv-checker');
    checkerBtn.classList.toggle('active', on);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomIn.click(); }
    else if (e.key === '-') { e.preventDefault(); zoomOut.click(); }
    else if (e.key === '0') { e.preventDefault(); applyZoom(null); }
    else if (e.key === '1') { e.preventDefault(); applyZoom(1); }
  });

  if (isSvg) {
    const modeSeg = document.getElementById('modeSeg');
    const sourcePane = document.getElementById('sourcePane');
    const srcCode = document.getElementById('srcCode');
    const copyBtn = document.getElementById('copyBtn');
    let svgText = null;
    const zoomControls = [zoomOut, zoomFit, zoom100, zoomIn, checkerBtn];

    modeSeg.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-mode]');
      if (!btn) return;
      const showSrc = btn.dataset.mode === 'source';
      modeSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      stage.style.display = showSrc ? 'none' : 'flex';
      sourcePane.style.display = showSrc ? 'block' : 'none';
      copyBtn.style.display = showSrc ? '' : 'none';
      zoomControls.forEach((c) => { c.style.display = showSrc ? 'none' : ''; });
      if (showSrc && svgText === null) {
        try {
          const res = await fetch(srcUrl);
          svgText = await res.text();
          renderLines(srcCode, svgText, 'svg');
        } catch (err) {
          srcCode.textContent = 'Failed to load SVG source: ' + (err && err.message || err);
        }
      }
    });

    copyBtn.addEventListener('click', async () => {
      if (svgText == null) return;
      try {
        await navigator.clipboard.writeText(svgText);
        copyBtn.textContent = 'Copied';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1200);
      } catch {}
    });
  }
})();
</script>
</body>
</html>`;
}

export function buildVideoFileViewHtml(relPath: string, options?: { size?: number }): string {
  const name = baseName(relPath);
  const src = fileAssetUrl(relPath);
  const sizeText = formatBytes(options?.size);

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(name)}</title>
<style>
${SHARED_CHROME_STYLES}
.theater {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  padding: 20px;
  background: #0d0e10;
}
video {
  max-width: 100%;
  max-height: 100%;
  border-radius: var(--radius-md);
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.45);
  outline: none;
}
</style>
</head>
<body>
<div class="fv-bar">
  ${renderHeaderIdent(relPath)}
  <span class="fv-meta">${escapeHtml(sizeText)}</span>
</div>
<div class="fv-main">
  <div class="theater">
    <video controls playsinline preload="metadata" src="${escapeHtml(src)}"></video>
  </div>
</div>
</body>
</html>`;
}

export function buildAudioFileViewHtml(relPath: string, options?: { size?: number }): string {
  const name = baseName(relPath);
  const src = fileAssetUrl(relPath);
  const sizeText = formatBytes(options?.size);

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(name)}</title>
<style>
${SHARED_CHROME_STYLES}
.audio-stage {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100%;
  padding: 24px;
}
.audio-card {
  width: min(460px, 100%);
  background: var(--color-bg2);
  border: 1px solid var(--color-border);
  border-radius: 12px;
  padding: 28px 24px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  text-align: center;
}
.audio-icon {
  width: 52px;
  height: 52px;
  border-radius: 50%;
  background: color-mix(in srgb, var(--color-accent) 14%, transparent);
  color: var(--color-accent);
  display: flex;
  align-items: center;
  justify-content: center;
}
.audio-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--color-text4);
  word-break: break-word;
}
.audio-sub {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--color-text2);
}
audio {
  width: 100%;
  margin-top: 8px;
}
</style>
</head>
<body>
<div class="fv-bar">
  ${renderHeaderIdent(relPath)}
  <span class="fv-meta">${escapeHtml(sizeText)}</span>
</div>
<div class="fv-main">
  <div class="audio-stage">
    <div class="audio-card">
      <div class="audio-icon">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>
      </div>
      <div class="audio-title">${escapeHtml(name)}</div>
      ${sizeText ? '<div class="audio-sub">' + escapeHtml(sizeText) + '</div>' : ''}
      <audio controls preload="metadata" src="${escapeHtml(src)}"></audio>
    </div>
  </div>
</div>
</body>
</html>`;
}

export function buildMarkdownFileViewHtml(relPath: string, content: string): string {
  const name = baseName(relPath);
  const lines = content.split('\n').length;
  const words = content.trim() ? content.trim().split(/\s+/).length : 0;

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(name)}</title>
<style>
${SHARED_CHROME_STYLES}
.md-wrap {
  max-width: 820px;
  margin: 0 auto;
  padding: 28px 36px 64px;
  line-height: 1.72;
  font-size: 14.5px;
  color: var(--color-text3);
}
.md-wrap h1 { font-size: 1.85em; font-weight: 700; color: var(--color-text4); margin: 0 0 16px; padding-bottom: 8px; border-bottom: 1px solid var(--color-border); }
.md-wrap h2 { font-size: 1.38em; font-weight: 600; color: var(--color-text4); margin: 28px 0 12px; padding-bottom: 4px; border-bottom: 1px solid color-mix(in srgb, var(--color-border) 60%, transparent); }
.md-wrap h3 { font-size: 1.12em; font-weight: 600; color: var(--color-text4); margin: 22px 0 8px; }
.md-wrap h4, .md-wrap h5, .md-wrap h6 { font-size: 1em; font-weight: 600; color: var(--color-text4); margin: 18px 0 6px; }
.md-wrap p { margin: 0 0 12px; }
.md-wrap a { color: var(--color-accent); text-decoration: none; border-bottom: 1px solid transparent; transition: border-color var(--transition-fast); }
.md-wrap a:hover { border-bottom-color: var(--color-accent); }
.md-wrap code { font-family: var(--font-mono); font-size: 0.88em; background: var(--color-code-bg); padding: 2px 6px; border-radius: 4px; }
.md-wrap pre { background: var(--color-code-bg); border: 1px solid var(--color-border); border-radius: var(--radius-md); padding: 14px 16px; overflow-x: auto; margin: 0 0 16px; }
.md-wrap pre code { background: none; padding: 0; font-size: 12.5px; line-height: 1.55; }
.md-wrap ul, .md-wrap ol { margin: 0 0 12px; padding-left: 24px; }
.md-wrap li { margin: 3px 0; }
.md-wrap li.task-item { list-style: none; margin-left: -18px; }
.md-wrap li.task-item input { margin-right: 6px; vertical-align: middle; }
.md-wrap blockquote { border-left: 3px solid var(--color-accent); margin: 0 0 14px; padding: 6px 16px; color: var(--color-text1); background: var(--color-bg2); border-radius: 0 var(--radius-md) var(--radius-md) 0; }
.md-wrap hr { border: none; border-top: 1px solid var(--color-border); margin: 24px 0; }
.md-wrap table { border-collapse: collapse; margin: 0 0 16px; width: 100%; }
.md-wrap th, .md-wrap td { border: 1px solid var(--color-border); padding: 7px 12px; text-align: left; font-size: 13px; }
.md-wrap th { background: var(--color-bg2); font-weight: 600; color: var(--color-text4); }
.md-wrap img { max-width: 100%; height: auto; border-radius: var(--radius-md); }
.md-wrap strong { font-weight: 600; color: var(--color-text4); }
#sourcePane { display: none; }
@media (max-width: 720px) {
  .md-wrap { padding: 18px 16px 48px; }
}
</style>
</head>
<body>
<div class="fv-bar">
  ${renderHeaderIdent(relPath)}
  <span class="fv-meta">${words.toLocaleString()} words · ${lines.toLocaleString()} lines</span>
  <div class="fv-actions">
    <div class="fv-seg" id="modeSeg">
      <button type="button" data-mode="preview" class="active">Preview</button>
      <button type="button" data-mode="source">Source</button>
    </div>
    <button type="button" class="fv-btn" id="copyBtn">Copy</button>
  </div>
</div>
<div class="fv-main">
  <article class="md-wrap" id="renderedPane"></article>
  <div id="sourcePane"><div class="fv-code wrap" id="srcCode"></div></div>
</div>
<script>
(() => {
  ${CLIENT_CODE_RENDERER}
  const raw = ${safeJsonForScript(content)};
  const relPath = ${safeJsonForScript(relPath.replace(/\\/g, '/'))};
  const renderedPane = document.getElementById('renderedPane');
  const sourcePane = document.getElementById('sourcePane');
  const srcCode = document.getElementById('srcCode');
  const modeSeg = document.getElementById('modeSeg');
  const copyBtn = document.getElementById('copyBtn');

  function safeEscapedUrl(escapedUrl) {
    const u = String(escapedUrl || '').trim();
    if (/^(javascript|vbscript|data:text\\/html)/i.test(u)) return '#';
    return u;
  }

  function parseInline(text) {
    const tokens = [];
    let s = escHtml(text);
    s = s.replace(/\`([^\`]+)\`/g, (_, code) => {
      const i = tokens.length;
      tokens.push('<code>' + code + '</code>');
      return '\\u0000' + i + '\\u0000';
    });
    s = s.replace(/!\\[([^\\]]*)\\]\\(([^)\\s]+)(?:\\s+&quot;([^&]*)&quot;)?\\)/g, (_, alt, url, title) => {
      const t = title ? ' title="' + title + '"' : '';
      return '<img src="' + safeEscapedUrl(url) + '" alt="' + alt + '"' + t + ' />';
    });
    s = s.replace(/\\[([^\\]]+)\\]\\(([^)\\s]+)(?:\\s+&quot;([^&]*)&quot;)?\\)/g, (_, label, url, title) => {
      const t = title ? ' title="' + title + '"' : '';
      return '<a href="' + safeEscapedUrl(url) + '"' + t + '>' + label + '</a>';
    });
    s = s.replace(/\\*\\*(.+?)\\*\\*/g, '<strong>$1</strong>');
    s = s.replace(/__(.+?)__/g, '<strong>$1</strong>');
    s = s.replace(/~~(.+?)~~/g, '<del>$1</del>');
    s = s.replace(/(?<!\\*)\\*(?!\\*)(.+?)(?<!\\*)\\*(?!\\*)/g, '<em>$1</em>');
    s = s.replace(/\\u0000(\\d+)\\u0000/g, (_, idx) => tokens[Number(idx)]);
    return s;
  }

  function parseMarkdown(src) {
    const lines = src.replace(/\\r\\n/g, '\\n').split('\\n');
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }

      const fence = line.match(/^(\`{3,}|~{3,})\\s*(\\S*)/);
      if (fence) {
        const marker = fence[1];
        const lang = fence[2] || '';
        const codeLines = [];
        i++;
        while (i < lines.length && !lines[i].startsWith(marker)) { codeLines.push(lines[i]); i++; }
        i++;
        out.push('<pre><code' + (lang ? ' class="language-' + escHtml(lang) + '"' : '') + '>' + escHtml(codeLines.join('\\n')) + '</code></pre>');
        continue;
      }

      const h = line.match(/^(#{1,6})\\s+(.+?)\\s*#*$/);
      if (h) {
        const lvl = h[1].length;
        const id = h[2].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        out.push('<h' + lvl + ' id="' + escHtml(id) + '">' + parseInline(h[2]) + '</h' + lvl + '>');
        i++;
        continue;
      }

      if (/^\\s*([-*_])(?:\\s*\\1){2,}\\s*$/.test(line)) { out.push('<hr />'); i++; continue; }

      if (/^>\\s?/.test(line)) {
        const q = [];
        while (i < lines.length && /^>\\s?/.test(lines[i])) { q.push(lines[i].replace(/^>\\s?/, '')); i++; }
        out.push('<blockquote>' + parseMarkdown(q.join('\\n')) + '</blockquote>');
        continue;
      }

      if (line.includes('|') && i + 1 < lines.length && /^\\s*\\|?\\s*:?-{3,}:?\\s*(\\|\\s*:?-{3,}:?\\s*)+\\|?\\s*$/.test(lines[i + 1])) {
        const splitRow = (r) => r.trim().replace(/^\\|/, '').replace(/\\|$/, '').split('|').map(c => c.trim());
        const headers = splitRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) { rows.push(splitRow(lines[i])); i++; }
        let tbl = '<table><thead><tr>' + headers.map(c => '<th>' + parseInline(c) + '</th>').join('') + '</tr></thead><tbody>';
        for (const r of rows) tbl += '<tr>' + headers.map((_, ci) => '<td>' + parseInline(r[ci] || '') + '</td>').join('') + '</tr>';
        tbl += '</tbody></table>';
        out.push(tbl);
        continue;
      }

      if (/^\\s*([-*+]|\\d+\\.)\\s+/.test(line)) {
        const ordered = /^\\s*\\d+\\.\\s+/.test(line);
        const tag = ordered ? 'ol' : 'ul';
        const items = [];
        while (i < lines.length && /^\\s*([-*+]|\\d+\\.)\\s+/.test(lines[i])) {
          const itemText = lines[i].replace(/^\\s*([-*+]|\\d+\\.)\\s+/, '');
          const task = itemText.match(/^\\[([ xX])\\]\\s+(.*)$/);
          if (task) {
            const checked = task[1].toLowerCase() === 'x' ? ' checked' : '';
            items.push('<li class="task-item"><input type="checkbox" disabled' + checked + ' />' + parseInline(task[2]) + '</li>');
          } else {
            items.push('<li>' + parseInline(itemText) + '</li>');
          }
          i++;
        }
        out.push('<' + tag + '>' + items.join('') + '</' + tag + '>');
        continue;
      }

      const pLines = [];
      while (
        i < lines.length && lines[i].trim() &&
        !/^(\`{3,}|~{3,})/.test(lines[i]) &&
        !/^#{1,6}\\s+/.test(lines[i]) &&
        !/^>\\s?/.test(lines[i]) &&
        !/^\\s*([-*+]|\\d+\\.)\\s+/.test(lines[i]) &&
        !/^\\s*([-*_])(?:\\s*\\1){2,}\\s*$/.test(lines[i])
      ) { pLines.push(lines[i]); i++; }
      out.push('<p>' + parseInline(pLines.join(' ')) + '</p>');
    }
    return out.join('\\n');
  }

  function resolveRelativePath(baseFile, href) {
    if (href.startsWith('/')) return href.replace(/^\\/+/, '');
    const parts = baseFile.split('/');
    parts.pop();
    for (const seg of href.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') parts.pop();
      else parts.push(seg);
    }
    return parts.join('/');
  }

  renderedPane.innerHTML = parseMarkdown(raw);
  renderLines(srcCode, raw, 'md');

  renderedPane.addEventListener('click', (e) => {
    const a = e.target.closest('a[href]');
    if (!a) return;
    const href = a.getAttribute('href') || '';
    if (!href) return;
    if (href.startsWith('#')) {
      e.preventDefault();
      const target = document.getElementById(href.slice(1));
      if (target) target.scrollIntoView({ behavior: 'smooth' });
      return;
    }
    if (/^https?:\\/\\//i.test(href)) {
      e.preventDefault();
      if (window.agentwfy && window.agentwfy.openExternal) {
        window.agentwfy.openExternal({ url: href }).catch(() => {});
      }
      return;
    }
    if (window.agentwfy && window.agentwfy.openClientPage) {
      e.preventDefault();
      const cleanHref = href.split('#')[0].split('?')[0];
      if (cleanHref.startsWith('/view/') || cleanHref.startsWith('view/')) {
        const viewName = cleanHref.replace(/^\\/?view\\//, '');
        window.agentwfy.openClientPage({ source: { type: 'view', name: viewName } }).catch(() => {});
      } else {
        const targetPath = cleanHref.startsWith('/file/')
          ? cleanHref.slice('/file/'.length)
          : resolveRelativePath(relPath, cleanHref);
        const title = targetPath.split('/').pop() || targetPath;
        window.agentwfy.openClientPage({ source: { type: 'file', path: targetPath }, title }).catch(() => {});
      }
    }
  });

  modeSeg.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (!btn) return;
    const isSource = btn.dataset.mode === 'source';
    modeSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
    renderedPane.style.display = isSource ? 'none' : '';
    sourcePane.style.display = isSource ? 'block' : 'none';
  });

  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(raw);
      copyBtn.textContent = 'Copied';
      setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1200);
    } catch {}
  });
})();
</script>
</body>
</html>`;
}

export function buildCsvFileViewHtml(relPath: string, content: string): string {
  const name = baseName(relPath);
  const delimiter = extName(relPath) === 'tsv' ? '\t' : ',';

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(name)}</title>
<style>
${SHARED_CHROME_STYLES}
.csv-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.csv-table th, .csv-table td {
  padding: 6px 10px;
  border-bottom: 1px solid var(--color-border);
  border-right: 1px solid color-mix(in srgb, var(--color-border) 55%, transparent);
  text-align: left;
  max-width: 360px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.csv-table thead th {
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--color-bg2);
  color: var(--color-text4);
  font-weight: 600;
  cursor: pointer;
  user-select: none;
}
.csv-table thead th:hover { background: var(--color-bg3); }
.csv-table th.rn, .csv-table td.rn {
  width: 44px;
  text-align: right;
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--color-text2);
  background: var(--color-bg2);
  cursor: default;
}
.csv-table tbody tr:hover td:not(.rn) { background: var(--color-item-hover); }
.sort-ind { margin-left: 4px; color: var(--color-accent); font-size: 10px; }
#sourcePane { display: none; }
</style>
</head>
<body>
<div class="fv-bar">
  ${renderHeaderIdent(relPath)}
  <span class="fv-meta" id="meta"></span>
  <div class="fv-actions">
    <input type="text" class="fv-input" id="filterInput" placeholder="Filter rows…" />
    <div class="fv-seg" id="modeSeg">
      <button type="button" data-mode="table" class="active">Table</button>
      <button type="button" data-mode="source">Source</button>
    </div>
    <button type="button" class="fv-btn" id="copyBtn">Copy</button>
  </div>
</div>
<div class="fv-main">
  <div id="tablePane"></div>
  <div id="sourcePane"><div class="fv-code" id="srcCode"></div></div>
</div>
<script>
(() => {
  ${CLIENT_CODE_RENDERER}
  const raw = ${safeJsonForScript(content)};
  const delim = ${safeJsonForScript(delimiter)};
  const tablePane = document.getElementById('tablePane');
  const sourcePane = document.getElementById('sourcePane');
  const srcCode = document.getElementById('srcCode');
  const filterInput = document.getElementById('filterInput');
  const meta = document.getElementById('meta');
  const modeSeg = document.getElementById('modeSeg');
  const copyBtn = document.getElementById('copyBtn');

  function parseCsv(text, sep) {
    const rows = [];
    let row = [], cell = '', inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') { cell += '"'; i++; }
          else inQuotes = false;
        } else cell += ch;
      } else {
        if (ch === '"') inQuotes = true;
        else if (ch === sep) { row.push(cell); cell = ''; }
        else if (ch === '\\r') {
          if (text[i + 1] === '\\n') i++;
          row.push(cell); rows.push(row); row = []; cell = '';
        } else if (ch === '\\n') {
          row.push(cell); rows.push(row); row = []; cell = '';
        } else cell += ch;
      }
    }
    if (cell.length > 0 || row.length > 0) { row.push(cell); rows.push(row); }
    while (rows.length && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') rows.pop();
    return rows;
  }

  const parsed = parseCsv(raw, delim);
  const header = parsed[0] || [];
  const dataRows = parsed.slice(1);
  let sortCol = -1;
  let sortAsc = true;
  let query = '';

  function renderTable() {
    const q = query.trim().toLowerCase();
    let rows = q ? dataRows.filter(r => r.some(c => c.toLowerCase().includes(q))) : dataRows.slice();
    if (sortCol >= 0) {
      rows.sort((a, b) => {
        const av = a[sortCol] ?? '';
        const bv = b[sortCol] ?? '';
        const an = Number(av), bn = Number(bv);
        let cmp;
        if (av !== '' && bv !== '' && !Number.isNaN(an) && !Number.isNaN(bn)) cmp = an - bn;
        else cmp = av.localeCompare(bv, undefined, { numeric: true, sensitivity: 'base' });
        return sortAsc ? cmp : -cmp;
      });
    }
    meta.textContent = (q ? rows.length.toLocaleString() + ' / ' : '') + dataRows.length.toLocaleString() + ' rows · ' + header.length + ' cols';
    const maxDisplay = 2000;
    const slice = rows.slice(0, maxDisplay);
    let html = '<table class="csv-table"><thead><tr><th class="rn">#</th>';
    header.forEach((h, idx) => {
      const ind = sortCol === idx ? '<span class="sort-ind">' + (sortAsc ? '▲' : '▼') + '</span>' : '';
      html += '<th data-col="' + idx + '">' + escHtml(h || ('Col ' + (idx + 1))) + ind + '</th>';
    });
    html += '</tr></thead><tbody>';
    slice.forEach((r, ri) => {
      html += '<tr><td class="rn">' + (ri + 1) + '</td>';
      for (let ci = 0; ci < header.length; ci++) {
        const v = r[ci] ?? '';
        html += '<td title="' + escHtml(v) + '">' + escHtml(v) + '</td>';
      }
      html += '</tr>';
    });
    html += '</tbody></table>';
    if (rows.length > maxDisplay) {
      html += '<div style="padding:12px 16px;color:var(--color-text2);font-size:11.5px">Showing first ' + maxDisplay.toLocaleString() + ' of ' + rows.length.toLocaleString() + ' matching rows.</div>';
    }
    tablePane.innerHTML = html;
  }

  tablePane.addEventListener('click', (e) => {
    const th = e.target.closest('th[data-col]');
    if (!th) return;
    const col = Number(th.dataset.col);
    if (sortCol === col) sortAsc = !sortAsc;
    else { sortCol = col; sortAsc = true; }
    renderTable();
  });

  filterInput.addEventListener('input', (e) => {
    query = e.target.value;
    renderTable();
  });

  renderLines(srcCode, raw, 'txt');
  renderTable();

  modeSeg.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (!btn) return;
    const isSource = btn.dataset.mode === 'source';
    modeSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
    tablePane.style.display = isSource ? 'none' : '';
    filterInput.style.display = isSource ? 'none' : '';
    sourcePane.style.display = isSource ? 'block' : 'none';
  });

  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(raw);
      copyBtn.textContent = 'Copied';
      setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1200);
    } catch {}
  });
})();
</script>
</body>
</html>`;
}

export function buildJsonFileViewHtml(relPath: string, content: string): string {
  const name = baseName(relPath);
  let pretty = content;
  let valid = true;
  let parseErr = '';
  try {
    pretty = JSON.stringify(JSON.parse(content), null, 2);
  } catch (err) {
    valid = false;
    parseErr = err instanceof Error ? err.message : String(err);
  }

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(name)}</title>
<style>
${SHARED_CHROME_STYLES}
.fv-err-pill {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 4px;
  background: var(--color-red-bg);
  color: var(--color-red-fg);
}
</style>
</head>
<body>
<div class="fv-bar">
  ${renderHeaderIdent(relPath)}
  ${valid ? '' : '<span class="fv-err-pill" title="' + escapeHtml(parseErr) + '">Invalid JSON</span>'}
  <span class="fv-meta" id="meta"></span>
  <div class="fv-actions">
    ${valid ? '<div class="fv-seg" id="modeSeg"><button type="button" data-mode="formatted" class="active">Formatted</button><button type="button" data-mode="source">Source</button></div>' : ''}
    <button type="button" class="fv-btn" id="wrapBtn">Wrap</button>
    <button type="button" class="fv-btn" id="copyBtn">Copy</button>
  </div>
</div>
<div class="fv-main">
  <div class="fv-code" id="codeEl"></div>
</div>
<script>
(() => {
  ${CLIENT_CODE_RENDERER}
  const raw = ${safeJsonForScript(content)};
  const pretty = ${safeJsonForScript(pretty)};
  const isValid = ${valid ? 'true' : 'false'};
  const codeEl = document.getElementById('codeEl');
  const meta = document.getElementById('meta');
  const wrapBtn = document.getElementById('wrapBtn');
  const copyBtn = document.getElementById('copyBtn');
  let mode = isValid ? 'formatted' : 'source';

  function render() {
    const text = mode === 'formatted' ? pretty : raw;
    const count = renderLines(codeEl, text, mode === 'formatted' ? 'json' : 'txt');
    meta.textContent = count.toLocaleString() + ' lines';
  }

  const modeSeg = document.getElementById('modeSeg');
  if (modeSeg) {
    modeSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-mode]');
      if (!btn) return;
      mode = btn.dataset.mode;
      modeSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      render();
    });
  }

  wrapBtn.addEventListener('click', () => {
    const on = codeEl.classList.toggle('wrap');
    wrapBtn.classList.toggle('active', on);
  });

  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(mode === 'formatted' ? pretty : raw);
      copyBtn.textContent = 'Copied';
      setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1200);
    } catch {}
  });

  render();
})();
</script>
</body>
</html>`;
}

export function buildTextFileViewHtml(relPath: string, content: string): string {
  const name = baseName(relPath);
  const ext = extName(relPath);
  const lines = content.split('\n').length;

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(name)}</title>
<style>
${SHARED_CHROME_STYLES}
</style>
</head>
<body>
<div class="fv-bar">
  ${renderHeaderIdent(relPath)}
  <span class="fv-meta">${lines.toLocaleString()} lines</span>
  <div class="fv-actions">
    <button type="button" class="fv-btn" id="wrapBtn">Wrap</button>
    <button type="button" class="fv-btn" id="copyBtn">Copy</button>
  </div>
</div>
<div class="fv-main">
  <div class="fv-code" id="codeEl"></div>
</div>
<script>
(() => {
  ${CLIENT_CODE_RENDERER}
  const raw = ${safeJsonForScript(content)};
  const ext = ${safeJsonForScript(ext)};
  const codeEl = document.getElementById('codeEl');
  const wrapBtn = document.getElementById('wrapBtn');
  const copyBtn = document.getElementById('copyBtn');

  renderLines(codeEl, raw, ext);

  wrapBtn.addEventListener('click', () => {
    const on = codeEl.classList.toggle('wrap');
    wrapBtn.classList.toggle('active', on);
  });

  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(raw);
      copyBtn.textContent = 'Copied';
      setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1200);
    } catch {}
  });
})();
</script>
</body>
</html>`;
}

export function buildBinaryFileViewHtml(relPath: string, options?: { size?: number }): string {
  const name = baseName(relPath);
  const ext = extName(relPath).toUpperCase() || 'BINARY';
  const sizeText = formatBytes(options?.size);

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(name)}</title>
<style>
${SHARED_CHROME_STYLES}
.bin-stage {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 100%;
  padding: 32px;
  gap: 10px;
  text-align: center;
  color: var(--color-text2);
}
.bin-title { font-size: 15px; font-weight: 600; color: var(--color-text4); }
.bin-sub { font-size: 12px; color: var(--color-text2); }
</style>
</head>
<body>
<div class="fv-bar">
  ${renderHeaderIdent(relPath)}
</div>
<div class="fv-main">
  <div class="bin-stage">
    <svg width="40" height="40" viewBox="0 0 16 16" style="opacity:0.45"><path fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" d="M3.75 1.75h6L13 5v9.25H3.75V1.75Z M9.5 1.75v3.5h3.25"/></svg>
    <div class="bin-title">${escapeHtml(name)}</div>
    <div class="bin-sub">This file (${escapeHtml(ext)}${sizeText ? ' · ' + escapeHtml(sizeText) : ''}) cannot be previewed here.</div>
  </div>
</div>
</body>
</html>`;
}
