import { BaseWindow, WebContentsView, dialog, shell } from 'electron';
import path from 'path';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'url';
import { listViews, getViewByName } from '#shared/db/views.js';
import { listTasks } from '#shared/db/tasks.js';
import { listConfig } from '#shared/db/config.js';
import { getOrCreateAgentDb } from '#shared/db/agent-db.js';
import { installPackageData, uninstallPlugin, readValidatedPackage } from '#shared/plugins/installer.js';
import { storeRemove } from '../ipc/store.js';
import { getGlobalValue } from '#shared/settings/config.js';
import { globalConfigSet, globalConfigRemove, getGlobalConfigPath, ensureGlobalConfig } from '#shared/settings/global-config.js';
import { SYSTEM_PREFIX, PLUGIN_PREFIX } from '#shared/system-config/keys.js';
import { displayHostForTitle, normalizeUserUrl } from '#shared/page/url-utils.js';
import { taskActionId, taskShortcutConfigKey, TASK_SHORTCUT_KEY_PREFIX } from '../shortcuts/task-actions.js';
import {
  showOpenAgentDialog,
  showInstallAgentFromFileDialog,
  createDefaultAgent,
  initAgent,
} from '../agent-manager.js';
import { setAgentMeta } from '../agent-meta.js';
import type { RendererBridge } from '../renderer-bridge.js';
import type { TabViewManager } from '../tab-view-manager.js';
import type { PageApi } from '#shared/page/types.js';
import type { PluginRegistry } from '#shared/plugins/registry.js';
import type { ConfirmationManager } from '../confirmation/manager.js';
import type { AgentChatController } from '#shared/agent/chat_controller.js';
import type { AgentBackend } from '#shared/backend/interface.js';
import type { InstalledAgent } from '../ipc/schema.js';
import type { NotificationHost } from '#shared/runtime/hosts.js';
import { COMMAND_PALETTE_CHANNEL } from './types.js';
import type { CommandPaletteAction, CommandPaletteItem, PickFromPaletteOptions, PickItemInput, SettingsListResponse } from './types.js';

export { COMMAND_PALETTE_CHANNEL };

export interface CommandPaletteManagerDeps {
  getMainWindow: () => BaseWindow | null;
  getCacheRoot: () => string;
  rendererBridge: RendererBridge;
  /** Hand the keyboard back to the page or the app's UI, whichever had it. */
  restoreFocus: () => void;
  /** True while DesktopPageStage is restoring focus to this overlay after a
   *  background tab stole native focus during navigation. */
  isRestoringFocus?: (contents: Electron.WebContents) => boolean;
  /** The user picked a page — it gets the keyboard once the palette closes. */
  focusPage: () => void;
  getTabViewManager: () => TabViewManager;
  getPageTools: () => PageApi;
  addAgent: (agentId: string) => Promise<void>;
  switchAgent: (agentId: string) => Promise<void>;
  getInstalledAgentsList: () => InstalledAgent[];
  getPluginRegistry: () => PluginRegistry | null;
  getConfirmation: () => ConfirmationManager;
  /** Active agent's chat controller, or null when no agent is active. Used for
   *  session-list lookups so the palette works for both local and remote agents. */
  getChat: () => AgentChatController | null;
  /** Active agent's backend, or null when no agent is active. UI-initiated
   *  operations route through here so remote agents reach the daemon instead
   *  of mutating the local DB mirror. */
  getBackend: () => AgentBackend | null;
  getDisplayShortcut: (actionId: string) => string | null;
  matchShortcut: (key: string, meta: boolean, ctrl: boolean, shift: boolean, alt: boolean) => string | null;
  handleShortcutAction: (action: string) => void;
  reloadRenderer: () => void;
  setAgentConfig: (name: string, value: unknown) => void | Promise<void>;
  clearAgentConfig: (name: string) => void | Promise<void>;
  removeAgentConfig: (name: string) => void | Promise<void>;
  pushProviderState: () => void | Promise<void>;
}

/** Extra padding around the palette content for the CSS drop-shadow to render. */
const VIEW_PADDING = 40;

function firstNonEmpty(...values: Array<string | undefined>): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return null;
}

interface PendingPick {
  items: PickItemInput[];
  resolve: (value: unknown | null) => void;
  timer: NodeJS.Timeout | null;
  /** Set when the picker opened in the background and started a dock bounce
   *  that runs until the app is activated — cancelled if the pick ends first. */
  bounce: { host: NotificationHost; id: number } | null;
  /** Detaches the "give the picker focus when the user comes back" listener. */
  releaseFocusHook: (() => void) | null;
}

export class CommandPaletteManager {
  private view: WebContentsView | null = null;
  private readonly deps: CommandPaletteManagerDeps;
  private pendingPick: PendingPick | null = null;

  constructor(deps: CommandPaletteManagerDeps) {
    this.deps = deps;
  }

  private requireBackend(): AgentBackend {
    const backend = this.deps.getBackend();
    if (!backend) throw new Error('No active agent backend');
    return backend;
  }

  getWebContents(): Electron.WebContents | null {
    if (!this.view || this.view.webContents.isDestroyed()) return null;
    return this.view.webContents;
  }

  isVisible(): boolean {
    return !!this.view && !this.view.webContents.isDestroyed() && this.view.getVisible();
  }

  private resolveContentBounds(): Electron.Rectangle {
    const mainWindow = this.deps.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) {
      return { x: 0, y: 0, width: 720, height: 520 };
    }

    const [cw, ch] = mainWindow.getContentSize();
    const width = Math.min(560, Math.max(420, Math.floor(cw * 0.42)));
    const height = Math.min(380, Math.max(260, Math.floor(ch * 0.38)));
    const x = Math.floor((cw - width) / 2);
    const y = Math.max(40, Math.floor(ch * 0.15));
    return { x, y, width, height };
  }

  private applyBounds(contentBounds: Electron.Rectangle): void {
    if (!this.view || this.view.webContents.isDestroyed()) return;
    this.view.setBounds({
      x: contentBounds.x - VIEW_PADDING,
      y: contentBounds.y - VIEW_PADDING,
      width: contentBounds.width + VIEW_PADDING * 2,
      height: contentBounds.height + VIEW_PADDING * 2,
    });
  }

  resizeTo(size: { width?: number; height?: number }): void {
    if (!this.view || this.view.webContents.isDestroyed()) return;

    // width=0 or height=0 means reset to default palette bounds
    if (!size.width || !size.height) {
      this.syncBounds();
      return;
    }

    const mainWindow = this.deps.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) return;

    const [cw, ch] = mainWindow.getContentSize();
    const width = Math.min(size.width, cw - 40);
    const height = Math.min(size.height, ch - 80);
    const x = Math.floor((cw - width) / 2);
    const y = Math.max(40, Math.floor(ch * 0.12));

    this.applyBounds({ x, y, width, height });
  }

  syncBounds(): void {
    if (!this.view || this.view.webContents.isDestroyed()) return;
    this.applyBounds(this.resolveContentBounds());
  }

  hide(options?: { focusMain?: boolean }): void {
    this.cancelPendingPick();

    if (!this.view || this.view.webContents.isDestroyed() || !this.view.getVisible()) {
      return;
    }

    this.view.setVisible(false);
    if (options?.focusMain !== false) {
      this.deps.restoreFocus();
    }
  }

  private cancelPendingPick(): void {
    const pending = this.pendingPick;
    if (!pending) return;
    this.pendingPick = null;
    this.settlePending(pending);
    pending.resolve(null);
  }

  /** Release everything the pending pick holds: its timeout and, on macOS, the
   *  dock bounce (which otherwise keeps going until the app is activated). */
  private settlePending(pending: PendingPick): void {
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.bounce) {
      try { pending.bounce.host.cancelBounce?.(pending.bounce.id); } catch {}
      pending.bounce = null;
    }
    if (pending.releaseFocusHook) {
      pending.releaseFocusHook();
      pending.releaseFocusHook = null;
    }
  }

  pickFromPalette(options: PickFromPaletteOptions, notificationHost?: NotificationHost): Promise<unknown | null> {
    if (!options || !Array.isArray(options.items) || options.items.length === 0) {
      return Promise.reject(new Error('pickFromPalette requires a non-empty items array'));
    }
    for (const item of options.items) {
      if (!item || typeof item.title !== 'string' || item.title.length === 0) {
        return Promise.reject(new Error('pickFromPalette items must each have a non-empty title string'));
      }
    }

    this.cancelPendingPick();

    const heading = firstNonEmpty(options.title, options.question);
    // Before the picker had a heading of its own, the filter placeholder was
    // the only place a question could go — keep honouring that so existing
    // agent code still asks something the user can actually read.
    const question = heading ?? firstNonEmpty(options.placeholder);
    // Read focus before showing: focusing the palette's WebContents can pull
    // the window forward on some platforms, which would mask the very state
    // we need to decide whether the user can see the picker at all.
    const mainWindow = this.deps.getMainWindow();
    const appWasFocused = !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused();

    return new Promise<unknown | null>((resolve) => {
      const pending: PendingPick = {
        items: options.items,
        resolve,
        timer: null,
        bounce: null,
        releaseFocusHook: null,
      };
      this.pendingPick = pending;

      if (typeof options.timeoutMs === 'number' && options.timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (this.pendingPick !== pending) return;
          this.pendingPick = null;
          this.settlePending(pending);
          this.hide({ focusMain: true });
          resolve(null);
        }, options.timeoutMs);
      }

      this.show({
        screen: 'pick',
        params: {
          question: question ?? '',
          placeholder: heading ? (options.placeholder ?? '') : '',
          count: options.items.length,
        },
      });

      if (!appWasFocused) {
        if (notificationHost) {
          this.alertInBackground(pending, notificationHost, question, options.items.length);
        }
        this.focusPickerWhenAppReturns(pending);
      }
    });
  }

  /** A picker raised while the app is in the background blocks the agent until
   *  the user answers, and nothing on screen says so. Banner plus a dock bounce
   *  that keeps going until the app is activated. */
  private alertInBackground(
    pending: PendingPick,
    host: NotificationHost,
    question: string | null,
    count: number,
  ): void {
    try {
      host.show({
        title: 'Agent needs your answer',
        body: question ?? `Choose one of ${count} option${count === 1 ? '' : 's'}.`,
      });
      const id = host.bounce?.('critical');
      if (typeof id === 'number' && this.pendingPick === pending) {
        pending.bounce = { host, id };
      }
    } catch (error) {
      console.warn('[command-palette] background pick alert failed:', error);
    }
  }

  /** The user coming back to the app is them coming to answer, so hand the
   *  picker the keyboard rather than making them click it first. */
  private focusPickerWhenAppReturns(pending: PendingPick): void {
    const mainWindow = this.deps.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) return;

    const onFocus = () => {
      // Whatever brought the window forward (a notification click, the dock)
      // focuses the renderer as it goes; take the focus back on the next tick.
      setTimeout(() => {
        if (this.pendingPick !== pending) return;
        const view = this.getView();
        if (!view || !view.getVisible()) return;
        view.webContents.focus();
      }, 0);
    };

    mainWindow.once('focus', onFocus);
    pending.releaseFocusHook = () => {
      if (mainWindow.isDestroyed()) return;
      mainWindow.removeListener('focus', onFocus);
    };
  }

  getPickItems(): CommandPaletteItem[] {
    if (!this.pendingPick) return [];
    return this.pendingPick.items.map((item, index) => ({
      id: `pick:${index}`,
      title: item.title,
      subtitle: item.subtitle,
      group: 'Pick' as const,
      action: { type: 'pick-item' as const, index },
    }));
  }

  resolvePick(index: number): void {
    const pending = this.pendingPick;
    if (!pending) return;
    const item = pending.items[index];
    this.pendingPick = null;
    this.settlePending(pending);
    this.hide({ focusMain: true });
    pending.resolve(item ? item.value : null);
  }

  getView(): WebContentsView | null {
    if (!this.view || this.view.webContents.isDestroyed()) return null;
    return this.view;
  }

  destroy(): void {
    this.cancelPendingPick();

    if (!this.view || this.view.webContents.isDestroyed()) {
      this.view = null;
      return;
    }

    const mainWindow = this.deps.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.contentView.removeChildView(this.view); } catch {}
    }

    this.view.webContents.close();
    this.view = null;
  }

  private ensureView(): WebContentsView {
    if (this.view && !this.view.webContents.isDestroyed()) {
      return this.view;
    }

    const mainWindow = this.deps.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) {
      throw new Error('Main window is unavailable');
    }

    this.view = new WebContentsView({
      webPreferences: {
        preload: path.join(import.meta.dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        backgroundThrottling: false,
      },
    });

    this.view.setBackgroundColor('#00000000');

    // Close when focus moves elsewhere *within the same window* (click on tab view,
    // sidebar, etc.). Skip closing when the whole window lost OS focus (user
    // switched apps) — that's detected via mainWindow.isFocused() being false —
    // or while DesktopPageStage is actively restoring focus after a Layer 0
    // background tab stole native focus during navigation.
    const checkBlurDismiss = (retriesLeft: number) => {
      if (!this.view || this.view.webContents.isDestroyed()) return;
      if (!this.view.getVisible()) return;
      // A pending pick is a question the agent is blocked on. Dismissing it
      // because the user clicked somewhere else loses their answer silently,
      // so it stays up until they pick or press Esc.
      if (this.pendingPick) return;
      const mainWindow = this.deps.getMainWindow();
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (this.view.webContents.isFocused()) return;
      if (retriesLeft > 0 && this.deps.isRestoringFocus?.(this.view.webContents)) {
        setTimeout(() => checkBlurDismiss(retriesLeft - 1), 50);
        return;
      }
      if (mainWindow.isFocused()) {
        this.hide({ focusMain: true });
      }
    };
    this.view.webContents.on('blur', () => {
      setTimeout(() => checkBlurDismiss(3), 0);
    });

    // Handle keyboard shortcuts when the palette has focus (e.g. Cmd+K to toggle off)
    // Skip Ctrl+J/K/N/P — those are palette navigation keys handled by the UI
    this.view.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const key = String(input.key || '').toLowerCase();
      if (!key || input.isAutoRepeat) return;

      if (input.control && !input.meta && 'jknp'.includes(key)) return;

      const action = this.deps.matchShortcut(key, !!input.meta, !!input.control, !!input.shift, !!input.alt);
      if (!action) return;

      event.preventDefault();
      this.deps.handleShortcutAction(action);
    });

    this.view.setVisible(false);
    mainWindow.contentView.addChildView(this.view);
    this.applyBounds(this.resolveContentBounds());

    void this.view.webContents.loadURL(pathToFileURL(path.join(import.meta.dirname, '..', 'command_palette.html')).toString())
      .catch((error) => {
        console.error('[command-palette] failed to load native command palette window', error);
      });

    return this.view;
  }

  private showAndNotify(channel: string, ...args: unknown[]): void {
    const view = this.ensureView();
    this.syncBounds();

    // Bring view to top of z-order
    const mainWindow = this.deps.getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.contentView.removeChildView(view); } catch {}
      mainWindow.contentView.addChildView(view);
    }

    if (!process.env.AGENTWFY_HEADLESS) {
      view.setVisible(true);
    }
    view.webContents.focus();

    const focusSearchInput = () => {
      if (view.webContents.isDestroyed()) return;
      void view.webContents.executeJavaScript(`
        document.getElementById('searchInput')?.focus();
      `, true).catch(() => {});
    };

    setTimeout(focusSearchInput, 0);
    setTimeout(focusSearchInput, 80);

    const notify = () => {
      if (!view.webContents.isDestroyed()) {
        view.webContents.send(channel, ...args);
      }
    };

    if (view.webContents.isLoadingMainFrame()) {
      view.webContents.once('did-finish-load', notify);
    } else {
      notify();
    }
  }

  show(options?: { screen?: string; params?: Record<string, unknown> }): void {
    if (options?.screen !== 'pick') this.cancelPendingPick();
    if (options?.screen) {
      this.showAndNotify(COMMAND_PALETTE_CHANNEL.OPENED_AT_SCREEN, options);
    } else {
      this.showAndNotify(COMMAND_PALETTE_CHANNEL.OPENED);
    }
  }

  showFiltered(query: string): void {
    this.cancelPendingPick();
    this.showAndNotify(COMMAND_PALETTE_CHANNEL.OPENED_WITH_FILTER, query);
  }

  toggle(): void {
    this.ensureView();
    if (this.isVisible()) {
      this.hide({ focusMain: true });
      return;
    }

    this.show();
  }

  async buildItems(): Promise<CommandPaletteItem[]> {
    const cacheRoot = this.deps.getCacheRoot();

    const rows = await listViews(cacheRoot);

    const viewItems: CommandPaletteItem[] = rows.map((row) => {
      const viewTitle = row.title || row.name;
      let displayTitle = viewTitle;
      let group: CommandPaletteItem['group'];
      if (row.name.startsWith(SYSTEM_PREFIX)) {
        group = 'System Views';
      } else if (row.name.startsWith(PLUGIN_PREFIX)) {
        group = 'Plugin Views';
        const pluginName = row.name.split('.')[1];
        if (pluginName) {
          displayTitle = `${pluginName}: ${viewTitle}`;
        }
      } else {
        group = 'Views';
      }
      return {
        id: `view:${row.name}`,
        title: displayTitle,
        group,
        action: {
          type: 'open-view',
          viewName: row.name,
          title: viewTitle,
          viewUpdatedAt: row.updated_at ?? null,
        },
      };
    });

    const ds = (id: string) => this.deps.getDisplayShortcut(id) ?? undefined;
    const actionItems: CommandPaletteItem[] = [
      {
        id: 'action:toggle-agent-chat',
        title: 'Toggle AI Panel',
        shortcut: ds('toggle-agent-chat'),
        group: 'Actions',
        action: { type: 'toggle-agent-chat' },
      },
      {
        id: 'action:toggle-task-panel',
        title: 'Toggle Task Panel',
        shortcut: ds('toggle-task-panel'),
        group: 'Actions',
        action: { type: 'toggle-task-panel' },
      },
      {
        id: 'action:toggle-zen-mode',
        title: 'Zen Mode',
        shortcut: ds('toggle-zen-mode'),
        group: 'Actions',
        action: { type: 'toggle-zen-mode' },
      },
      {
        id: 'action:new-session',
        title: 'New Session',
        shortcut: ds('new-session'),
        group: 'Actions',
        action: { type: 'new-session' },
      },
      {
        id: 'action:enter-settings',
        title: 'Settings',
        shortcut: ds('open-settings'),
        group: 'Actions',
        action: { type: 'enter-settings' },
      },
      {
        id: 'action:open-settings-file',
        title: 'Open Settings File',
        group: 'Actions',
        action: { type: 'open-settings-file' },
      },
      {
        id: 'agent:add',
        title: 'Add Agent',
        expandable: true,
        group: 'Actions',
        action: { type: 'enter-add-agent' },
      },
      {
        id: 'action:enter-agents',
        title: 'Agents',
        expandable: true,
        group: 'Actions',
        action: { type: 'enter-agents' },
      },
      {
        id: 'agent:backup-db',
        title: 'Backup Agent Database',
        group: 'Actions',
        action: { type: 'backup-agent-db' },
      },
      {
        id: 'agent:restore-db',
        title: 'Restore Agent Database',
        expandable: true,
        group: 'Actions',
        action: { type: 'restore-agent-db' },
      },
      {
        id: 'agent:clear-browser-data',
        title: 'Clear Browser Data',
        subtitle: 'Clear cookies, logins, and cache for this agent',
        group: 'Actions',
        action: { type: 'clear-browser-data' },
      },
      {
        id: 'action:run-task',
        title: 'Run Task',
        expandable: true,
        group: 'Actions',
        action: { type: 'enter-tasks' },
      },
      {
        id: 'action:install-plugin',
        title: 'Install Plugin',
        group: 'Actions',
        action: { type: 'install-plugin' },
      },
      {
        id: 'action:enter-sessions',
        title: 'Sessions',
        expandable: true,
        group: 'Actions',
        action: { type: 'enter-sessions' },
      },
      {
        id: 'action:enter-open-tab',
        title: 'Open Tab',
        expandable: true,
        group: 'Actions',
        action: { type: 'enter-open-tab' },
      },
      {
        id: 'action:enter-tabs',
        title: 'Tabs',
        shortcut: ds('open-tabs-list'),
        expandable: true,
        group: 'Actions',
        action: { type: 'enter-tabs' },
      },
    ];

    return [...actionItems, ...viewItems];
  }

  async buildSettingsItems(): Promise<SettingsListResponse> {
    const cacheRoot = this.deps.getCacheRoot();
    const globalScopeIsDesktopOnly = this.deps.getBackend()?.kind === 'remote';
    const [tasks, allRows] = await Promise.all([listTasks(cacheRoot), listConfig(cacheRoot)]);

    const taskShortcutDescription = new Map<string, string>();
    for (const t of tasks) {
      taskShortcutDescription.set(
        taskShortcutConfigKey(t.name),
        `Shortcut to run task: ${t.title || t.name}. Set to 'disabled' to unbind.`,
      );
    }

    // Hide stale `shortcuts.task.*` rows for tasks that no longer exist.
    const rows = allRows.filter(row =>
      !row.name.startsWith(TASK_SHORTCUT_KEY_PREFIX) || taskShortcutDescription.has(row.name),
    );

    const existingNames = new Set(rows.map(r => r.name));
    for (const [key, description] of taskShortcutDescription) {
      if (!existingNames.has(key)) {
        rows.push({ name: key, value: null, description });
      }
    }

    const items = rows.map((row) => {
      let group: CommandPaletteItem['group'];
      if (row.name.startsWith(SYSTEM_PREFIX)) group = 'System';
      else if (row.name.startsWith(PLUGIN_PREFIX)) group = 'Plugins';
      else group = 'Settings';

      const description = taskShortcutDescription.get(row.name) ?? row.description;

      const agentValue = row.value;
      const globalValue = getGlobalValue(row.name);
      let source: string;
      let effectiveValue: string;
      if (agentValue !== null && agentValue !== undefined) {
        source = 'agent';
        effectiveValue = agentValue;
      } else if (globalValue !== undefined) {
        source = 'global';
        effectiveValue = String(globalValue);
      } else {
        source = 'default';
        effectiveValue = '';
      }

      return {
        id: `setting:${row.name}`,
        title: row.name,
        subtitle: description,
        group,
        settingValue: effectiveValue,
        settingSource: source,
        action: {
          type: 'edit-setting' as const,
          settingKey: row.name,
          settingLabel: row.name,
        },
      };
    });

    return { items, globalScopeIsDesktopOnly };
  }

  async updateSetting(name: string, rawValue: unknown, scope?: 'agent' | 'global'): Promise<{ success: boolean; error?: string }> {
    if (scope === 'agent') {
      await this.deps.setAgentConfig(name, rawValue);
    } else {
      // Clear agent override so the new global value wins resolution.
      await this.clearAgentOverride(name);
      globalConfigSet(name, rawValue);
    }
    return { success: true };
  }

  private async clearAgentOverride(name: string): Promise<void> {
    // system.* and plugin.* rows can't be deleted — set value to NULL instead
    if (name.startsWith(SYSTEM_PREFIX) || name.startsWith(PLUGIN_PREFIX)) {
      await this.deps.clearAgentConfig(name);
    } else {
      await this.deps.removeAgentConfig(name);
    }
  }

  async clearToDefault(name: string): Promise<void> {
    await this.clearAgentOverride(name);
    globalConfigRemove(name);
    storeRemove(name);
  }

  async buildTaskItems(): Promise<CommandPaletteItem[]> {
    try {
      const tasks = await listTasks(this.deps.getCacheRoot());
      return tasks.map((task) => ({
        id: `task:${task.name}`,
        title: task.title,
        subtitle: task.description || undefined,
        shortcut: this.deps.getDisplayShortcut(taskActionId(task.name)) ?? undefined,
        group: 'Tasks' as const,
        action: {
          type: 'run-task' as const,
          taskName: task.name,
          taskTitle: task.title,
          taskDescription: task.description || undefined,
        },
      }));
    } catch (err) {
      console.error('[command-palette] listTasks failed:', err);
      return [];
    }
  }

  async buildBackupItems(): Promise<CommandPaletteItem[]> {
    const backend = this.deps.getBackend();
    if (!backend) return [];
    const backups = await backend.backup.list();
    return backups.map((b) => {
      const date = new Date(b.timestamp);
      const dateStr = date.toLocaleString();

      return {
        id: `backup:v${b.version}`,
        title: `v${b.version}`,
        subtitle: dateStr,
        group: 'Backup',
        settingValue: b.matchesCurrent ? 'current' : undefined,
        action: {
          type: 'restore-agent-db-confirm',
          backupVersion: b.version,
        },
      };
    });
  }

  buildAgentItems(): CommandPaletteItem[] {
    return this.deps.getInstalledAgentsList().map((agent) => ({
      id: `agent:${agent.agentId}`,
      title: agent.name,
      subtitle: agent.agentId,
      group: 'Agents' as const,
      settingValue: agent.active ? 'current' : undefined,
      action: {
        type: 'switch-agent' as const,
        agentId: agent.agentId,
      },
    }));
  }

  async buildOpenTabItems(): Promise<CommandPaletteItem[]> {
    const cacheRoot = this.deps.getCacheRoot();
    const viewRows = await listViews(cacheRoot);
    const viewsByName = new Map(viewRows.map((row) => [row.name, row]));

    const formatViewMeta = (row: { name: string; title?: string | null; updated_at?: number | null }) => {
      const viewTitle = row.title || row.name;
      let displayTitle = viewTitle;
      let typeLabel: 'view' | 'system' | 'plugin' = 'view';
      if (row.name.startsWith(SYSTEM_PREFIX)) {
        typeLabel = 'system';
      } else if (row.name.startsWith(PLUGIN_PREFIX)) {
        typeLabel = 'plugin';
        const pluginName = row.name.split('.')[1];
        if (pluginName) displayTitle = `${pluginName}: ${viewTitle}`;
      }
      return { displayTitle, viewTitle, typeLabel };
    };

    const recents = this.deps.getTabViewManager().getRecentTabs();
    const recentItems: CommandPaletteItem[] = [];
    const recentViewNames = new Set<string>();

    for (const r of recents) {
      if (recentItems.length >= 5) break;
      if (r.type === 'url') {
        const subtitle = r.target.replace(/^https?:\/\//i, '').replace(/\/$/, '');
        recentItems.push({
          id: `recent:url:${r.target}`,
          title: r.title || displayHostForTitle(r.target),
          subtitle,
          group: 'Recent',
          typeLabel: 'url',
          action: { type: 'open-url', url: r.target, title: r.title },
        });
      } else if (r.type === 'view') {
        const row = viewsByName.get(r.target);
        if (!row) continue;
        recentViewNames.add(row.name);
        const { displayTitle, viewTitle, typeLabel } = formatViewMeta(row);
        recentItems.push({
          id: `recent:view:${row.name}`,
          title: displayTitle,
          subtitle: row.name,
          group: 'Recent',
          typeLabel,
          action: {
            type: 'open-view',
            viewName: row.name,
            title: viewTitle,
            viewUpdatedAt: row.updated_at ?? null,
          },
        });
      }
    }

    // Order Views: user views first, then system, then plugin (deduped against Recent)
    const rank = (name: string) => name.startsWith(SYSTEM_PREFIX) ? 1 : name.startsWith(PLUGIN_PREFIX) ? 2 : 0;
    const sortedViews = viewRows
      .filter((row) => !recentViewNames.has(row.name))
      .sort((a, b) => rank(a.name) - rank(b.name));

    const viewItems: CommandPaletteItem[] = sortedViews.map((row) => {
      const { displayTitle, viewTitle, typeLabel } = formatViewMeta(row);
      return {
        id: `opentab:view:${row.name}`,
        title: displayTitle,
        subtitle: row.name,
        group: 'Views',
        typeLabel,
        action: {
          type: 'open-view',
          viewName: row.name,
          title: viewTitle,
          viewUpdatedAt: row.updated_at ?? null,
        },
      };
    });

    return [...recentItems, ...viewItems];
  }

  async buildTabItems(): Promise<CommandPaletteItem[]> {
    try {
      const tabs = await this.deps.getTabViewManager().getTabsHandler() as Array<{
        id: string;
        title: string;
        target: string | null;
        selected: boolean;
        headless: boolean;
      }>;
      return tabs
        .filter((tab) => !tab.headless)
        .map((tab) => ({
          id: `tab:${tab.id}`,
          title: tab.title,
          subtitle: tab.target || undefined,
          group: 'Tabs' as const,
          settingValue: tab.selected ? 'current' : undefined,
          action: {
            type: 'select-tab' as const,
            tabId: tab.id,
          },
        }));
    } catch (err) {
      console.error('[command-palette] getTabsHandler failed:', err);
      return [];
    }
  }

  async buildSessionItems(): Promise<CommandPaletteItem[]> {
    const chat = this.deps.getChat();
    if (!chat) return [];
    try {
      const sessions = await chat.getSessionList();
      return sessions
        .map((s) => {
          const subtitle = s.isStreaming ? 'streaming' : new Date(s.updatedAt).toLocaleString();
          return {
            id: `session:${s.sessionId}`,
            title: s.label,
            subtitle,
            group: 'Sessions' as const,
            action: {
              type: 'load-session' as const,
              sessionId: s.sessionId,
              label: s.label,
            },
          };
        });
    } catch (err) {
      console.error('[command-palette] getSessionList failed:', err);
      return [];
    }
  }

  private finishInstall(cacheRoot: string, installResult: { installed: string[] }): { installed: string[] } {
    const pluginRegistry = this.deps.getPluginRegistry();
    if (pluginRegistry && installResult.installed.length > 0) {
      const db = getOrCreateAgentDb(cacheRoot);
      for (const name of installResult.installed) {
        const row = db.getPlugin(name);
        if (row) pluginRegistry.reloadPlugin(row);
      }
    }

    if (installResult.installed.length > 0) {
      const names = installResult.installed.join(', ');
      this.deps.rendererBridge.dispatchRendererCustomEvent('agentwfy:plugin-changed', {
        message: `Installed ${names}`,
      });
      this.deps.pushProviderState();
    }

    // Open welcome views (convention: plugin.<name>.welcome)
    for (const name of installResult.installed) {
      const viewName = `plugin.${name}.welcome`;
      void getViewByName(cacheRoot, viewName).then((view) => {
        if (view) {
          void this.deps.getPageTools().openClientPage({
            source: { type: 'view', name: view.name },
            title: view.title || view.name,
          }).catch((err) => {
            console.error(`[command-palette] failed to open welcome view ${viewName}:`, err);
          });
        }
      }).catch((err) => {
        console.error(`[command-palette] failed to resolve welcome view ${viewName}:`, err);
      });
    }

    return installResult;
  }

  async installPluginFromDialog(): Promise<{ installed: string[] }> {
    const mainWindow = this.deps.getMainWindow();
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: 'Install Plugin',
      filters: [{ name: 'Plugin Package', extensions: ['plugins.awfy'] }],
      properties: ['openFile'],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return { installed: [] };
    }

    const backend = this.deps.getBackend();
    if (!backend) return { installed: [] };

    const pickedPath = result.filePaths[0]!;

    if (backend.kind === 'local') {
      return this.requestPluginInstall(pickedPath);
    }

    // Remote agent: the picked path doesn't exist on the daemon's machine,
    // so upload the bytes instead.
    const bytes = await readFile(pickedPath);
    return (await backend.functions.invoke({
      name: 'requestInstallPluginFromBytes',
      params: {
        fileName: path.basename(pickedPath),
        packageBytes: bytes.toString('base64'),
      },
    })) as { installed: string[] };
  }

  uninstallPluginByName(pluginName: string): void {
    const cacheRoot = this.deps.getCacheRoot();

    const pluginRegistry = this.deps.getPluginRegistry();
    if (pluginRegistry) {
      pluginRegistry.unloadPlugin(pluginName);
    }

    uninstallPlugin(cacheRoot, pluginName);
    this.deps.rendererBridge.dispatchRendererCustomEvent('agentwfy:plugin-changed', {
      message: `Uninstalled ${pluginName}`,
    });
    this.deps.pushProviderState();
  }

  togglePluginEnabled(pluginName: string, enabled: boolean): void {
    const cacheRoot = this.deps.getCacheRoot();
    const db = getOrCreateAgentDb(cacheRoot);
    db.togglePlugin(pluginName, enabled);

    const pluginRegistry = this.deps.getPluginRegistry();
    if (pluginRegistry) {
      if (!enabled) {
        pluginRegistry.unloadPlugin(pluginName);
      } else {
        const row = db.getPlugin(pluginName);
        if (row) pluginRegistry.loadPlugin(row);
      }
    }

    this.deps.rendererBridge.dispatchRendererCustomEvent('agentwfy:plugin-changed', {
      message: `${enabled ? 'Enabled' : 'Disabled'} ${pluginName}`,
    });
    this.deps.pushProviderState();
  }

  async requestPluginInstall(packagePath: string): Promise<{ installed: string[] }> {
    const cacheRoot = this.deps.getCacheRoot();
    packagePath = path.isAbsolute(packagePath) ? packagePath : path.resolve(cacheRoot, packagePath);
    const packageData = readValidatedPackage(packagePath);
    const confirmed = await this.confirmPluginInstall(
      packagePath,
      packageData.plugins.map(({ code, ...meta }) => meta),
    );
    if (!confirmed) {
      return { installed: [] };
    }
    return this.finishInstall(cacheRoot, installPackageData(cacheRoot, packageData));
  }

  async confirmPluginInstall(
    packagePath: string,
    plugins: Array<Record<string, unknown>>,
  ): Promise<boolean> {
    const confirmation = this.deps.getConfirmation();
    const result = await confirmation.requestConfirmation('confirm-plugin-install', {
      packagePath,
      plugins,
    });
    return result.confirmed;
  }

  async requestPluginToggle(pluginName: string): Promise<{ toggled: boolean; enabled?: boolean }> {
    const db = getOrCreateAgentDb(this.deps.getCacheRoot());
    const plugin = db.getPluginInfo(pluginName);
    if (!plugin) {
      throw new Error(`Plugin '${pluginName}' not found`);
    }
    const currentEnabled = !!plugin.enabled;
    const confirmed = await this.confirmPluginToggle({
      pluginName,
      title: plugin.title,
      currentEnabled,
      description: plugin.description,
      version: plugin.version,
      author: plugin.author,
      license: plugin.license,
    });
    if (!confirmed) {
      return { toggled: false };
    }
    this.togglePluginEnabled(pluginName, !currentEnabled);
    return { toggled: true, enabled: !currentEnabled };
  }

  async confirmPluginToggle(plugin: Record<string, unknown> & { currentEnabled: boolean }): Promise<boolean> {
    const confirmation = this.deps.getConfirmation();
    const result = await confirmation.requestConfirmation('confirm-plugin-toggle', plugin);
    return result.confirmed;
  }

  async requestPluginUninstall(pluginName: string): Promise<{ uninstalled: boolean }> {
    const db = getOrCreateAgentDb(this.deps.getCacheRoot());
    const plugin = db.getPluginInfo(pluginName);
    if (!plugin) {
      throw new Error(`Plugin '${pluginName}' not found`);
    }
    const confirmed = await this.confirmPluginUninstall({
      pluginName,
      title: plugin.title,
      description: plugin.description,
      version: plugin.version,
      author: plugin.author,
      license: plugin.license,
    });
    if (!confirmed) {
      return { uninstalled: false };
    }
    this.uninstallPluginByName(pluginName);
    return { uninstalled: true };
  }

  async confirmPluginUninstall(plugin: Record<string, unknown>): Promise<boolean> {
    const confirmation = this.deps.getConfirmation();
    const result = await confirmation.requestConfirmation('confirm-plugin-uninstall', plugin);
    return result.confirmed;
  }

  async requestAgentInstall(filePath: string): Promise<{ installed: boolean; agentId?: string }> {
    // Validate the .agent.awfy file
    const { DatabaseSync } = await import('node:sqlite');
    let viewsCount = 0, docsCount = 0, tasksCount = 0, pluginsCount = 0;
    try {
      const db = new DatabaseSync(filePath);
      try {
        const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(r => r.name);
        if (!tables.includes('views') || !tables.includes('docs')) {
          throw new Error('Invalid agent file: missing required tables (views, docs)');
        }
        viewsCount = (db.prepare('SELECT COUNT(*) as c FROM views').get() as { c: number }).c;
        docsCount = (db.prepare('SELECT COUNT(*) as c FROM docs').get() as { c: number }).c;
        if (tables.includes('tasks')) {
          tasksCount = (db.prepare('SELECT COUNT(*) as c FROM tasks').get() as { c: number }).c;
        }
        if (tables.includes('plugins')) {
          pluginsCount = (db.prepare('SELECT COUNT(*) as c FROM plugins').get() as { c: number }).c;
        }
      } finally {
        db.close();
      }
    } catch (err) {
      throw new Error(`Invalid agent file: ${err instanceof Error ? err.message : String(err)}`);
    }

    const confirmation = this.deps.getConfirmation();
    const result = await confirmation.requestConfirmation('confirm-agent-install', {
      filePath,
      viewsCount,
      docsCount,
      tasksCount,
      pluginsCount,
    }, { width: 440, height: 280 });

    if (!result.confirmed || !result.data?.directoryPath) {
      return { installed: false };
    }

    const targetDir = result.data.directoryPath as string;
    await initAgent(targetDir, filePath);

    await this.deps.addAgent(targetDir);
    return { installed: true, agentId: targetDir };
  }

  openSettingsFile(): void {
    ensureGlobalConfig();
    shell.openPath(getGlobalConfigPath());
  }

  async runAction(payload: unknown): Promise<void> {
    if (!payload || typeof payload !== 'object') {
      throw new Error('Command palette action payload is required');
    }

    const action = payload as CommandPaletteAction;
    const type = typeof (action as { type?: unknown }).type === 'string'
      ? (action as { type: string }).type
      : '';
    if (!type) {
      throw new Error('Command palette action requires a type');
    }

    switch (type) {
      case 'open-view': {
        const openViewAction = action as Extract<CommandPaletteAction, { type: 'open-view' }>;
        await this.deps.getPageTools().openClientPage({
          source: { type: 'view', name: openViewAction.viewName },
          title: openViewAction.title,
        });
        this.deps.focusPage();
        break;
      }

      case 'open-url': {
        const openUrlAction = action as Extract<CommandPaletteAction, { type: 'open-url' }>;
        const normalized = normalizeUserUrl(openUrlAction.url);
        if (!normalized) throw new Error(`Invalid URL: ${openUrlAction.url}`);
        await this.deps.getPageTools().openClientPage({
          source: { type: 'url', url: normalized },
          title: openUrlAction.title || displayHostForTitle(normalized),
        });
        this.deps.focusPage();
        break;
      }

      case 'navigate-url': {
        const navAction = action as Extract<CommandPaletteAction, { type: 'navigate-url' }>;
        const normalized = normalizeUserUrl(navAction.url);
        if (!normalized) throw new Error(`Invalid URL: ${navAction.url}`);
        this.hide({ focusMain: true });
        this.deps.focusPage();
        void this.deps.getTabViewManager().navigateTab(navAction.tabId, normalized).catch((err) => {
          console.error('[command-palette] navigateTab failed:', err);
        });
        return;
      }

      case 'select-tab': {
        const selectTabAction = action as Extract<CommandPaletteAction, { type: 'select-tab' }>;
        await this.deps.getTabViewManager().selectTabHandler({ tabId: selectTabAction.tabId });
        this.deps.focusPage();
        break;
      }

      case 'switch-agent': {
        const switchAgentAction = action as Extract<CommandPaletteAction, { type: 'switch-agent' }>;
        await this.deps.switchAgent(switchAgentAction.agentId);
        break;
      }

      case 'toggle-agent-chat':
        this.deps.rendererBridge.dispatchRendererWindowEvent('agentwfy:toggle-agent-chat');
        break;

      case 'toggle-task-panel':
        this.deps.rendererBridge.dispatchRendererWindowEvent('agentwfy:toggle-task-panel');
        break;

      case 'toggle-zen-mode':
      case 'close-current-tab':
      case 'reload-current-tab':
      case 'new-session':
        this.deps.handleShortcutAction(action.type);
        break;

      case 'run-task': {
        const taskAction = action as Extract<CommandPaletteAction, { type: 'run-task' }>;
        this.deps.rendererBridge.dispatchRendererCustomEvent('agentwfy:run-task', {
          taskName: taskAction.taskName,
          input: taskAction.input || undefined,
        });
        break;
      }

      case 'open-settings-file':
        this.openSettingsFile();
        break;

      case 'enter-settings':
      case 'enter-tasks':
      case 'enter-agents':
      case 'enter-sessions':
      case 'enter-tabs':
      case 'enter-open-tab':
      case 'enter-add-remote-agent':
        // Handled entirely in the palette UI
        return;

      case 'load-session': {
        const loadAction = action as Extract<CommandPaletteAction, { type: 'load-session' }>;
        this.hide({ focusMain: true });
        this.deps.rendererBridge.dispatchRendererCustomEvent('agentwfy:load-session', {
          sessionId: loadAction.sessionId,
          label: loadAction.label,
        });
        return;
      }

      case 'install-plugin': {
        this.hide({ focusMain: true });
        await this.installPluginFromDialog();
        return;
      }

      case 'edit-setting':
        // Handled entirely in the palette UI
        return;

      case 'enter-add-agent':
        return;

      case 'add-default-agent': {
        this.hide({ focusMain: true });
        const defaultPath = await createDefaultAgent();
        await this.deps.addAgent(defaultPath);
        return;
      }

      case 'add-agent-to-directory': {
        this.hide({ focusMain: true });
        const picked = await showOpenAgentDialog(this.deps.getMainWindow());
        if (picked) await this.deps.addAgent(picked);
        return;
      }

      case 'import-agent-from-file': {
        this.hide({ focusMain: true });
        const installed = await showInstallAgentFromFileDialog(this.deps.getMainWindow());
        if (installed) await this.deps.addAgent(installed);
        return;
      }

      case 'add-remote-agent': {
        const remoteAction = action as Extract<CommandPaletteAction, { type: 'add-remote-agent' }>;
        const agentId = remoteAction.agentId?.trim();
        const baseUrl = remoteAction.baseUrl?.trim().replace(/\/$/, '');
        const agentToken = remoteAction.agentToken?.trim();
        if (!agentId) throw new Error('Local label is required');
        if (!baseUrl || !/^https?:\/\//.test(baseUrl)) throw new Error('Server URL must start with http:// or https://');
        if (!agentToken) throw new Error('Bearer token is required');
        setAgentMeta(agentId, {
          backend: 'remote',
          remoteConfig: { baseUrl, agentToken },
        });
        this.hide({ focusMain: true });
        await this.deps.addAgent(agentId);
        return;
      }


      case 'clear-browser-data': {
        this.hide({ focusMain: true });
        await this.deps.getTabViewManager().confirmAndClearAgentBrowserData();
        return;
      }

      case 'backup-agent-db': {
        const result = await this.requireBackend().backup.create();
        if (result.error) {
          throw new Error(result.error);
        }
        this.deps.rendererBridge.dispatchRendererCustomEvent('agentwfy:backup-changed', {
          version: result.version ?? null,
          skipped: result.skipped,
        });
        this.hide({ focusMain: true });
        return;
      }

      case 'restore-agent-db': {
        // Handled in the palette UI — switches to restore mode
        return;
      }

      case 'restore-agent-db-confirm': {
        const restoreAction = action as Extract<CommandPaletteAction, { type: 'restore-agent-db-confirm' }>;
        const result = await this.requireBackend().backup.restore({ version: restoreAction.backupVersion });
        if (!result.success) {
          throw new Error(result.error || 'Restore failed');
        }
        this.hide({ focusMain: true });
        this.deps.getTabViewManager().destroyAllTabViews();
        this.deps.reloadRenderer();
        return;
      }

      default:
        throw new Error(`Unsupported command palette action type: ${type}`);
    }

    this.hide({ focusMain: true });
  }
}
