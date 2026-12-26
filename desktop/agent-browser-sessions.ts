import { app, session } from 'electron';
import crypto from 'crypto';
import fs from 'fs';
import { rm } from 'fs/promises';
import path from 'path';
import { isInsideDir } from '#shared/security/path-policy.js';
import { getAgentMeta, type AgentMeta } from './agent-meta.js';
import { storeGet, storeSet } from './ipc/store.js';
import { uninstallViewWsHeaderHook } from './protocol/view-ws-headers.js';

const PENDING_PARTITION_DELETES_KEY = 'pendingPartitionDeletes';
const SAFE_PARTITION_DIR_RE = /^agent-(?:web|views)-[0-9a-f]{16}$/;
const COOKIE_FLUSH_DEBOUNCE_MS = 1000;
const DEFAULT_FLUSH_TIMEOUT_MS = 3000;

export interface AgentPartitionInfo {
  /** Directory name under `<sessionData>/Partitions/` (without `persist:`). */
  webDirName: string;
  viewDirName: string;
  /** Full Electron partition strings (`persist:...`). */
  webPartition: string;
  viewPartition: string;
}

export interface AgentSessions {
  /** Session for DB/file views — intercepts `https` for the agent pseudo-host. */
  viewSession: Electron.Session;
  /** Clean persistent session for `url` tabs — native Chromium networking, isolated per agent. */
  webSession: Electron.Session;
}

export interface ClearableSite {
  origin: string;
  host: string;
}

interface ManagedAgentSessionEntry extends AgentSessions {
  partitions: AgentPartitionInfo;
  onCookiesChanged: () => void;
  cookieFlushTimer: ReturnType<typeof setTimeout> | null;
}

function canonicalizeLocalPath(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    // Path may not exist yet (e.g. brand-new CLI --agent-path under /tmp -> /private/tmp).
    // Resolve the nearest existing ancestor so the canonical path matches before and after creation.
    const trailing: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      trailing.unshift(path.basename(current));
      current = parent;
      try {
        return path.join(fs.realpathSync.native(current), ...trailing);
      } catch {
        // Keep walking up.
      }
    }
  }
}

/**
 * Resolve deterministic, filesystem-safe persistent Electron partitions for an agent.
 *
 * - Local agents key on the canonical real path of their directory so symlink
 *   aliases (`/tmp/...` vs `/private/tmp/...`) and trailing slashes share one
 *   profile, while duplicated/copied folders stay strictly isolated. Keeping
 *   the raw path as hash input also stays compatible with existing
 *   `persist:agent-views-<hash>` directories.
 * - Remote agents key on `(agentId, baseUrl, agentToken)` (matching
 *   `getRemoteAgentCacheRoot`), so reusing a local label for a different daemon
 *   never leaks cookies from the previous server.
 */
export function resolveAgentPartitions(agentId: string, meta?: AgentMeta): AgentPartitionInfo {
  const resolvedMeta = meta ?? getAgentMeta(agentId);
  const identity = resolvedMeta.backend === 'remote' && resolvedMeta.remoteConfig
    ? `remote:${JSON.stringify([agentId, resolvedMeta.remoteConfig.baseUrl, resolvedMeta.remoteConfig.agentToken])}`
    : canonicalizeLocalPath(agentId);
  const hash = crypto.createHash('sha256').update(identity).digest('hex').slice(0, 16);
  const webDirName = `agent-web-${hash}`;
  const viewDirName = `agent-views-${hash}`;
  return {
    webDirName,
    viewDirName,
    webPartition: `persist:${webDirName}`,
    viewPartition: `persist:${viewDirName}`,
  };
}

function getPartitionsRootDir(): string {
  return path.join(app.getPath('sessionData'), 'Partitions');
}

function resolvePartitionDiskPath(dirName: string): string | null {
  if (!SAFE_PARTITION_DIR_RE.test(dirName)) return null;
  const partitionsRoot = getPartitionsRootDir();
  const target = path.join(partitionsRoot, dirName);
  if (!isInsideDir(partitionsRoot, target) || path.resolve(target) === path.resolve(partitionsRoot)) {
    return null;
  }
  return target;
}

function readPendingPartitionDeletes(): string[] {
  const raw = storeGet(PENDING_PARTITION_DELETES_KEY);
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string' && SAFE_PARTITION_DIR_RE.test(v));
}

function writePendingPartitionDeletes(dirNames: string[]): void {
  const unique = Array.from(new Set(dirNames.filter((v) => SAFE_PARTITION_DIR_RE.test(v))));
  storeSet(PENDING_PARTITION_DELETES_KEY, unique);
}

function schedulePendingPartitionDeletes(dirNames: string[]): void {
  if (dirNames.length === 0) return;
  const existing = readPendingPartitionDeletes();
  writePendingPartitionDeletes([...existing, ...dirNames]);
}

function unschedulePendingPartitionDeletes(dirNames: string[]): void {
  if (dirNames.length === 0) return;
  const toRemove = new Set(dirNames);
  const existing = readPendingPartitionDeletes();
  const next = existing.filter((d) => !toRemove.has(d));
  if (next.length !== existing.length) {
    writePendingPartitionDeletes(next);
  }
}

/**
 * Delete partition directories that were retired while their Chromium sessions
 * were still open in memory during a previous run. Must be called during
 * startup (`app.on('ready')`) BEFORE any agent sessions are opened.
 */
export function cleanupPendingDeletedPartitions(liveAgentIds: readonly string[]): void {
  const pending = readPendingPartitionDeletes();
  if (pending.length === 0) return;

  // Never delete a partition that belongs to a currently installed/CLI agent
  // (protects against crashes between removing and recreating a Default Agent).
  const liveDirs = new Set<string>();
  for (const agentId of liveAgentIds) {
    if (!agentId) continue;
    const p = resolveAgentPartitions(agentId);
    liveDirs.add(p.webDirName);
    liveDirs.add(p.viewDirName);
  }

  const remaining: string[] = [];
  for (const dirName of pending) {
    if (liveDirs.has(dirName)) continue;
    const target = resolvePartitionDiskPath(dirName);
    if (!target) continue;
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch (err) {
      console.warn(`[browser-sessions] failed to delete retired partition "${dirName}":`, err);
      remaining.push(dirName);
    }
  }
  writePendingPartitionDeletes(remaining);
}

/** Parse a URL into an origin + host eligible for per-site data clearing (`http:` / `https:` only). */
export function parseClearableSite(rawUrl: string): ClearableSite | null {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.host || parsed.origin === 'null') return null;
    return { origin: parsed.origin, host: parsed.host };
  } catch {
    return null;
  }
}

async function flushSession(ses: Electron.Session): Promise<void> {
  try {
    ses.flushStorageData();
  } catch {
    // Session may already be tearing down.
  }
  try {
    await ses.cookies.flushStore();
  } catch {
    // Ignore transient shutdown errors.
  }
}

async function clearSessionCompletely(ses: Electron.Session): Promise<void> {
  await ses.closeAllConnections().catch(() => {});
  await ses.clearData().catch(() => {});
  await ses.clearAuthCache().catch(() => {});
  await ses.clearCache().catch(() => {});
  await ses.clearHostResolverCache().catch(() => {});
  await ses.clearCodeCaches({}).catch(() => {});
  await flushSession(ses);
}

/**
 * Clear cookies (for the registrable domain), storage, service workers, and
 * cache for a single site origin inside one agent's `webSession`.
 */
export async function clearSiteBrowserData(webSession: Electron.Session, origin: string): Promise<void> {
  await webSession.clearData({ origins: [origin] });
  await flushSession(webSession);
}

/**
 * Clear all browsing data (cookies, logins, localStorage, IndexedDB,
 * service workers, HTTP auth, and caches) inside one agent's `webSession`.
 */
export async function clearAgentBrowserData(webSession: Electron.Session): Promise<void> {
  await clearSessionCompletely(webSession);
}

export class AgentBrowserSessionManager {
  private readonly activeSessions = new Map<string, ManagedAgentSessionEntry>();
  /** Every partition dirName opened via `session.fromPartition` in this process.
   *  Electron keeps Session objects alive until process exit, so once a
   *  partition is opened we must clear it via Chromium APIs instead of `rm`. */
  private readonly openedSessionsByDir = new Map<string, Electron.Session>();
  /** In-flight purge promises keyed by partition dirName so immediate delete +
   *  recreate (e.g. Default Agent slot reuse) never races with `clearData()`. */
  private readonly pendingPurges = new Map<string, Promise<void>>();

  getActive(agentId: string): AgentSessions | undefined {
    return this.activeSessions.get(agentId);
  }

  async acquire(agentId: string, meta?: AgentMeta): Promise<AgentSessions> {
    const existing = this.activeSessions.get(agentId);
    if (existing) return existing;

    const partitions = resolveAgentPartitions(agentId, meta);
    await this.waitForPendingPurges([partitions.webDirName, partitions.viewDirName]);

    // If an agent was re-added concurrently while we awaited, reuse it.
    const raced = this.activeSessions.get(agentId);
    if (raced) return raced;

    // Cancel any deferred disk deletion in case this agent slot (e.g. a Default
    // Agent path) was removed and recreated within the same app run.
    unschedulePendingPartitionDeletes([partitions.webDirName, partitions.viewDirName]);

    // Views and URL tabs live in separate persistent partitions so only views
    // pay for the scheme-wide `https` protocol handler. URL tabs keep native
    // Chromium networking (cookies, redirects, Origin/Referer, Sec-Fetch-*,
    // SameSite, PDF viewer, IndexedDB, localStorage) persisted across restarts
    // and isolated per agent.
    const viewSession = session.fromPartition(partitions.viewPartition);
    const webSession = session.fromPartition(partitions.webPartition);
    this.openedSessionsByDir.set(partitions.viewDirName, viewSession);
    this.openedSessionsByDir.set(partitions.webDirName, webSession);

    // Chromium buffers cookie writes for up to 30s / 512 ops before flushing
    // to SQLite. Debounce a flush ~1s after cookie changes so quick logins
    // survive abrupt exits (SIGTERM, crashes, dev restarts).
    const entry: ManagedAgentSessionEntry = {
      partitions,
      viewSession,
      webSession,
      cookieFlushTimer: null,
      onCookiesChanged: () => {
        if (entry.cookieFlushTimer) clearTimeout(entry.cookieFlushTimer);
        entry.cookieFlushTimer = setTimeout(() => {
          entry.cookieFlushTimer = null;
          void flushSession(webSession);
        }, COOKIE_FLUSH_DEBOUNCE_MS);
      },
    };
    webSession.cookies.on('changed', entry.onCookiesChanged);

    this.activeSessions.set(agentId, entry);
    return entry;
  }

  release(agentId: string): void {
    const entry = this.activeSessions.get(agentId);
    if (!entry) return;

    if (entry.cookieFlushTimer) {
      clearTimeout(entry.cookieFlushTimer);
      entry.cookieFlushTimer = null;
    }
    entry.webSession.cookies.removeListener('changed', entry.onCookiesChanged);
    if (entry.viewSession.protocol.isProtocolHandled('https')) {
      entry.viewSession.protocol.unhandle('https');
    }
    uninstallViewWsHeaderHook(agentId);
    this.activeSessions.delete(agentId);

    // Flush asynchronously on context teardown (e.g. stopAgent / macOS window close).
    void flushSession(entry.webSession);
    void flushSession(entry.viewSession);
  }

  /**
   * Flush all cookies and DOMStorage across every session opened in this
   * process. Bounded by `timeoutMs` so shutdown can never hang.
   */
  async flushAll(timeoutMs = DEFAULT_FLUSH_TIMEOUT_MS): Promise<void> {
    for (const entry of this.activeSessions.values()) {
      if (entry.cookieFlushTimer) {
        clearTimeout(entry.cookieFlushTimer);
        entry.cookieFlushTimer = null;
      }
    }

    const sessions = Array.from(new Set(this.openedSessionsByDir.values()));
    if (sessions.length === 0) return;

    const flushWork = Promise.allSettled(sessions.map((ses) => flushSession(ses)));
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        flushWork,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Permanently purge browser data for a deleted agent (Default Agents and
   * Remote Agents). Local directory agents whose folders stay on disk should
   * NOT call this so re-opening the folder restores logins.
   */
  async purgePartitions(partitions: AgentPartitionInfo): Promise<void> {
    const targets: Array<{ dirName: string; partition: string }> = [
      { dirName: partitions.webDirName, partition: partitions.webPartition },
      { dirName: partitions.viewDirName, partition: partitions.viewPartition },
    ];
    await Promise.all(targets.map(({ dirName, partition }) => this.purgeSinglePartition(dirName, partition)));
  }

  private async purgeSinglePartition(dirName: string, partition: string): Promise<void> {
    // Wait for any earlier purge on the same dirName before starting another.
    const prior = this.pendingPurges.get(dirName);
    if (prior) {
      await prior.catch(() => {});
    }

    const run = (async () => {
      const openedSession = this.openedSessionsByDir.get(dirName);
      if (openedSession) {
        // Chromium holds open SQLite/LevelDB handles in this process — clear via
        // Session APIs so the partition stays clean and usable if recreated in
        // this same run, and defer disk folder removal until next startup.
        await clearSessionCompletely(openedSession);
        schedulePendingPartitionDeletes([dirName]);
        return;
      }

      // Partition was never opened in this process (lazy-uninitialized agent) —
      // safe to delete directly from disk.
      const diskPath = resolvePartitionDiskPath(dirName);
      if (diskPath) {
        try {
          await rm(diskPath, { recursive: true, force: true });
          unschedulePendingPartitionDeletes([dirName]);
        } catch (err) {
          console.warn(`[browser-sessions] failed to remove partition "${dirName}", deferring:`, err);
          // Fall back to opening & clearing via Chromium if direct rm failed (e.g. Windows lock).
          const ses = session.fromPartition(partition);
          this.openedSessionsByDir.set(dirName, ses);
          await clearSessionCompletely(ses);
          schedulePendingPartitionDeletes([dirName]);
        }
      }
    })();

    this.pendingPurges.set(dirName, run);
    try {
      await run;
    } finally {
      if (this.pendingPurges.get(dirName) === run) {
        this.pendingPurges.delete(dirName);
      }
    }
  }

  private async waitForPendingPurges(dirNames: string[]): Promise<void> {
    for (const dirName of dirNames) {
      while (true) {
        const pending = this.pendingPurges.get(dirName);
        if (!pending) break;
        await pending.catch(() => {});
      }
    }
  }
}
