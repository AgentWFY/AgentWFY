export type BrowserBarMode = 'full' | 'minimal' | 'hidden';

export const BROWSER_BAR_HEIGHT: Record<BrowserBarMode, number> = {
  full: 32,
  minimal: 25,
  hidden: 0,
};

export function parseBrowserBarMode(value: unknown): BrowserBarMode {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === 'minimal' || v === 'compact') return 'minimal';
  if (v === 'hidden' || v === 'none' || v === 'off' || v === 'false' || v === '0') return 'hidden';
  return 'full';
}

const ALLOWED_SCHEMES = new Set(['http:', 'https:']);

/**
 * Normalize user-entered URL text into an absolute http(s) URL, or return null
 * if the input does not look like a URL (e.g. plain words, view names, spaces).
 *
 * Accepts:
 *   - Explicit http:// or https:// URLs
 *   - localhost / 127.0.0.1 / [::1] (auto-prefixes http://)
 *   - IPv4 addresses with optional port/path (auto-prefixes http://)
 *   - Domain-like hosts with a dot and valid TLD (auto-prefixes https://)
 */
export function normalizeUserUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  // Explicit scheme: accept only http(s) with a non-empty host.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!ALLOWED_SCHEMES.has(parsed.protocol) || !parsed.hostname) return null;
      return parsed.toString();
    } catch {
      return null;
    }
  }

  // Reject other explicit schemes like "mailto:", "view:", "javascript:".
  // Allow host:port (digits after colon).
  if (/^[a-z][a-z0-9+.-]*:(?!\d+(\/|$|\?|#))/i.test(trimmed)) {
    return null;
  }

  const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?([/?#]|$)/i.test(trimmed);
  const isIpv4 = /^(\d{1,3}\.){3}\d{1,3}(:\d+)?([/?#]|$)/.test(trimmed);
  // Domain: at least one dot, valid host labels, TLD of 2+ letters.
  // Exclude AgentWFY's internal view namespaces (system.*, plugin.*) unless an
  // explicit http(s):// scheme was typed.
  const isAgentNamespace = /^(system|plugin)\./i.test(trimmed);
  const isDomain = !isAgentNamespace
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}(:\d+)?([/?#]|$)/i.test(trimmed);

  if (!isLocal && !isIpv4 && !isDomain) return null;

  const candidate = (isLocal || isIpv4 ? 'http://' : 'https://') + trimmed;
  try {
    const parsed = new URL(candidate);
    if (!ALLOWED_SCHEMES.has(parsed.protocol) || !parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function formatUrlDisplay(raw: string): {
  host: string;
  path: string;
  protocol: 'https' | 'http' | 'other';
  isLocal: boolean;
} {
  try {
    const u = new URL(raw);
    if (u.protocol === 'file:') {
      return {
        host: 'file://',
        path: u.pathname + (u.search || '') + (u.hash || ''),
        protocol: 'other',
        isLocal: true,
      };
    }
    const host = u.host.replace(/^www\./, '');
    const path = (u.pathname === '/' ? '' : u.pathname) + (u.search || '') + (u.hash || '');
    const protocol = u.protocol === 'https:' ? 'https' : u.protocol === 'http:' ? 'http' : 'other';
    const isLocal = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
    return { host, path, protocol, isLocal };
  } catch {
    return { host: raw, path: '', protocol: 'other', isLocal: false };
  }
}

export function displayHostForTitle(url: string): string {
  try {
    const u = new URL(url);
    return u.host.replace(/^www\./, '') || url;
  } catch {
    return url;
  }
}
