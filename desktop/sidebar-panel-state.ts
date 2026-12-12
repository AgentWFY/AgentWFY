// Per-agent left sidebar panel state ('agent-chat' | 'tasks' | null),
// persisted alongside installedAgents / installedAgentMeta in Electron's
// internal store (userData/config.json).
//
// Resolution per agent on first visit in a window session:
//   1. If `system.hide-chat-panel-on-startup` is truthy for that agent (DB or
//      global config), start closed (`null`) for this app run without
//      overwriting the persisted preference.
//   2. Otherwise, restore the persisted value if present.
//   3. Otherwise, default to `'agent-chat'`.
//
// Once visited or changed during a run, the in-memory map preserves each
// agent's live panel across agent switches; explicit changes also persist
// to disk so the state survives app restarts.

import { getConfigValue, getGlobalValue } from '#shared/settings/config.js';
import { SystemConfigKeys } from '#shared/system-config/keys.js';
import { storeGet, storeSet } from './ipc/store.js';

export type SidebarPanel = 'agent-chat' | 'tasks' | null;

const STORE_KEY = 'agentSidebarPanels';
const DEFAULT_PANEL: SidebarPanel = 'agent-chat';

export function parseSidebarPanel(value: unknown): SidebarPanel | undefined {
  if (value === null || value === 'agent-chat' || value === 'tasks') {
    return value;
  }
  return undefined;
}

function isTruthyConfig(value: unknown): boolean {
  const v = String(value ?? '').toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

function readHideChatPanelOnStartup(cacheRoot?: string | null): boolean {
  const raw = cacheRoot
    ? getConfigValue(cacheRoot, SystemConfigKeys.hideChatPanelOnStartup)
    : getGlobalValue(SystemConfigKeys.hideChatPanelOnStartup);
  return isTruthyConfig(raw);
}

function readPersistedMap(): Record<string, SidebarPanel> {
  const raw = storeGet(STORE_KEY);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, SidebarPanel> = {};
  for (const [agentId, panel] of Object.entries(raw as Record<string, unknown>)) {
    const parsed = parseSidebarPanel(panel);
    if (parsed !== undefined) {
      out[agentId] = parsed;
    }
  }
  return out;
}

function writePersistedMap(map: Record<string, SidebarPanel>): void {
  storeSet(STORE_KEY, map);
}

export class SidebarPanelState {
  private readonly sessionPanels = new Map<string, SidebarPanel>();

  /** Resolve the sidebar panel for an agent, caching its live state for this run. */
  resolve(agentId: string, cacheRoot?: string | null): SidebarPanel {
    if (this.sessionPanels.has(agentId)) {
      return this.sessionPanels.get(agentId)!;
    }

    let panel: SidebarPanel;
    if (readHideChatPanelOnStartup(cacheRoot)) {
      panel = null;
    } else {
      const persisted = readPersistedMap()[agentId];
      panel = persisted !== undefined ? persisted : DEFAULT_PANEL;
    }

    this.sessionPanels.set(agentId, panel);
    return panel;
  }

  /** Update an agent's live sidebar panel and persist it to disk. */
  set(agentId: string, panel: SidebarPanel): void {
    this.sessionPanels.set(agentId, panel);
    const map = readPersistedMap();
    if (agentId in map && map[agentId] === panel) return;
    map[agentId] = panel;
    writePersistedMap(map);
  }

  /** Remove an agent's live and persisted sidebar panel state (called on agent removal). */
  remove(agentId: string): void {
    this.sessionPanels.delete(agentId);
    const map = readPersistedMap();
    if (!(agentId in map)) return;
    delete map[agentId];
    writePersistedMap(map);
  }

  /** Clear in-memory run state when the window closes (reopening starts a fresh session). */
  clearSession(): void {
    this.sessionPanels.clear();
  }
}
