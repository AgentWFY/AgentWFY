import { session } from 'electron';
import type { BaseWindow } from 'electron';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  createAgentNotificationHost,
  createElectronRendererPush,
  getElectronExternalLauncher,
} from './runtime/hosts-electron.js';
import { TabViewManager } from './tab-view-manager.js';
import type { DesktopPageStage } from './page/desktop-page-stage.js';
import { DesktopPageHost } from './page/desktop-page-host.js';
import { ElectronHeadlessPageHost } from './page/electron-headless-page-host.js';
import { ShortcutManager } from './shortcuts/manager.js';
import type { ActionRegistry } from './shortcuts/registry.js';
import { syncTaskActions } from './shortcuts/task-actions.js';
import {
  disposeDesktopRuntime,
  getOrCreateDesktopRuntime,
  getOrCreateDesktopTraceWriter,
} from './runtime/desktop-runtime-registry.js';
import type { PageApi } from '#shared/page/types.js';
import { PageManager } from '#shared/page/page-manager.js';
import type { AgentBackend } from '#shared/backend/interface.js';
import { stopBackupSchedulerForAgent } from '#shared/backup-scheduler.js';
import { stopCleanupSchedulerForAgent } from '#shared/cleanup-scheduler.js';
import type { AgentDbChange } from '#shared/db/sqlite.js';
import { closeAgentDb, configureAgentDb } from '#shared/db/agent-db.js';
import type { SendToRenderer } from './ipc/schema.js';
import { createViewProtocolHandler } from './protocol/view-handler.js';
import { agentHostname } from './protocol/agent-hostname.js';
import { installViewWsHeaderHook, uninstallViewWsHeaderHook } from './protocol/view-ws-headers.js';
import { LocalFileSource, RemoteFileSource, type FileSource } from './protocol/file-source.js';
import type { AgentContext, LocalAgentContext, RemoteAgentContext } from './agent-context.js';
import type { CommandPaletteManager } from './command-palette/manager.js';
import { createLocalAgentRuntime } from '#shared/agent/local_runtime.js';
import { LocalChatController } from './chat/local_chat_controller.js';
import { getAgentMeta, getRemoteAgentCacheRoot } from './agent-meta.js';
import { createRemoteAgentContext, destroyRemoteAgentContext } from './agent-context-remote.js';

export interface AgentContextFactoryDeps {
  getMainWindow: () => BaseWindow | null;
  getPageStage: () => DesktopPageStage;
  getRendererWebContents: () => Electron.WebContents | null;
  sendToRenderer: SendToRenderer;
  onHeadlessCountChanged: () => void;
  focusMainRendererWindow: () => void;
  notePageFocused: (contents: Electron.WebContents) => void;
  syncFocus: () => void;
  getCommandPalette: () => CommandPaletteManager;
  handleShortcutAction: (action: string) => void;
  getActiveAgentId: () => string | null;
  /** Bring the given agent to the foreground — used when the user clicks a
   *  notification a background agent raised. */
  switchAgent: (agentId: string) => void | Promise<void>;
  /** Record that the given agent requested its chat panel to open. */
  onOpenSessionInChat: (agentId: string) => void;
  registerTabSender: (webContentsId: number, agentId: string) => void;
  unregisterTabSender: (webContentsId: number) => void;
  onRuntimeDbChange: (agentId: string, change: AgentDbChange) => void;
  onRemoteSnapshotApplied?: (agentId: string) => void;
  clientPath: string;
  actionRegistry: ActionRegistry;
}

interface AgentSessions {
  /** Session for DB/file views — intercepts `https` for the agent pseudo-host. */
  viewSession: Electron.Session;
  /** Clean session for `url` tabs — no `https` protocol interception so real websites use native Chromium networking. */
  webSession: Electron.Session;
}

export class AgentContextFactory {
  private agentSessions = new Map<string, AgentSessions>();
  private readonly deps: AgentContextFactoryDeps;

  constructor(deps: AgentContextFactoryDeps) {
    this.deps = deps;
  }

  async createContext(agentId: string): Promise<AgentContext> {
    const meta = getAgentMeta(agentId);
    if (meta.backend === 'remote') {
      if (!meta.remoteConfig) {
        throw new Error(`Agent ${agentId} is marked remote but has no remoteConfig`);
      }
      return this.createRemote(agentId, meta.remoteConfig);
    }
    return this.createLocal(agentId);
  }

  /** Per-agent notification host: clicking a banner focuses the window and
   *  switches to the agent that raised it. */
  createNotificationHost(agentId: string) {
    return createAgentNotificationHost(() => {
      this.deps.focusMainRendererWindow();
      // The agent may have been unloaded since the banner was raised; the
      // window should still come forward either way.
      try {
        void Promise.resolve(this.deps.switchAgent(agentId)).catch((err) => {
          console.warn('[agent-context-factory] notification switchAgent failed:', err);
        });
      } catch (err) {
        console.warn('[agent-context-factory] notification switchAgent failed:', err);
      }
    });
  }

  private async createRemote(
    agentId: string,
    remoteConfig: { baseUrl: string; agentToken: string },
  ): Promise<RemoteAgentContext> {
    const cacheRoot = getRemoteAgentCacheRoot(agentId, remoteConfig);
    fs.mkdirSync(path.join(cacheRoot, '.agentwfy'), { recursive: true });
    configureAgentDb(cacheRoot, { syncSystemData: false });
    const shortcutManager = new ShortcutManager(agentId, this.deps.actionRegistry, { dataDir: cacheRoot });
    const { tabViewManager, pageTools } = this.createTabRuntime(agentId, cacheRoot, shortcutManager);
    // Refs let onSnapshotApplied resync after later (re)connect snapshots,
    // which replace the mirror wholesale without emitting per-row changes.
    let backendRef: AgentBackend | null = null;
    const resyncDerivedStateFromMirror = () => {
      if (!backendRef) return;
      syncTaskActions(this.deps.actionRegistry, cacheRoot, backendRef);
      shortcutManager.reload();
    };
    const handleSnapshotApplied = () => {
      resyncDerivedStateFromMirror();
      this.deps.onRemoteSnapshotApplied?.(agentId);
    };
    const ctx = await createRemoteAgentContext({
      agentId,
      cacheRoot,
      remoteConfig,
      shortcutManager,
      tabViewManager,
      pageTools,
      getCommandPalette: () => this.deps.getCommandPalette(),
      notificationHost: this.createNotificationHost(agentId),
      onLocalDbChange: (change) => this.deps.onRuntimeDbChange(agentId, change),
      onSnapshotApplied: handleSnapshotApplied,
    });
    backendRef = ctx.backend;
    resyncDerivedStateFromMirror();
    this.attachAgentViewHandler(
      agentId,
      cacheRoot,
      new RemoteFileSource(ctx.backend, {
        agentId,
        daemonBaseUrl: remoteConfig.baseUrl,
        agentToken: remoteConfig.agentToken,
      }),
    );
    return ctx;
  }

  private async createLocal(agentId: string): Promise<LocalAgentContext> {
    // Desktop-only surfaces are built up-front because the shared runtime
    // needs the tab/palette/renderer/external hosts during builtin-function
    // registration.
    const { viewSession, webSession } = this.ensureAgentSessions(agentId);
    this.attachAgentViewHandler(agentId, agentId, new LocalFileSource(agentId));
    const registerSender = (webContentsId: number) => this.deps.registerTabSender(webContentsId, agentId);
    const unregisterSender = (webContentsId: number) => this.deps.unregisterTabSender(webContentsId);

    let agentCtxRef: LocalAgentContext | null = null;
    const sendIfActive: SendToRenderer = (ch, data) => {
      if (this.deps.getActiveAgentId() === agentId) {
        this.deps.sendToRenderer(ch, data);
      }
    };
    const tabViewManager = new TabViewManager({
      getMainWindow: this.deps.getMainWindow,
      getPageStage: this.deps.getPageStage,
      sendToRenderer: sendIfActive,
      onHeadlessCountChanged: this.deps.onHeadlessCountChanged,
      notePageFocused: this.deps.notePageFocused,
      syncFocus: this.deps.syncFocus,
      matchShortcut: (key, meta, ctrl, shift, alt) => {
        return agentCtxRef?.shortcutManager.match(key, meta, ctrl, shift, alt) ?? null;
      },
      handleAction: this.deps.handleShortcutAction,
      agentId,
      cacheRoot: agentId,
      viewSession,
      webSession,
      registerSender,
      unregisterSender,
      hasActiveWork: () => {
        if (!agentCtxRef) return false;
        return agentCtxRef.taskRunner.runningCount > 0 || agentCtxRef.sessionManager.streamingSessionsCount > 0;
      },
    });
    const pageTools: PageApi = buildLocalDesktopPageTools(agentId, tabViewManager);

    const runtime = await createLocalAgentRuntime({
      runtimeRoot: agentId,
      hosts: {
        notificationHost: this.createNotificationHost(agentId),
        pageTools,
        getCommandPalette: () => this.deps.getCommandPalette(),
        rendererPush: createElectronRendererPush({
          getWebContents: this.deps.getRendererWebContents,
          isActiveAgent: () => this.deps.getActiveAgentId() === agentId,
          onOpenSessionInChat: () => this.deps.onOpenSessionInChat(agentId),
        }),
        externalLauncher: getElectronExternalLauncher(),
      },
      createTraceWriter: () => getOrCreateDesktopTraceWriter(agentId),
      createJsRuntime: (functionRegistry, traceWriter) => getOrCreateDesktopRuntime(agentId, { functionRegistry, traceWriter }),
      onDbChange: (change) => this.deps.onRuntimeDbChange(agentId, change),
    });

    syncTaskActions(this.deps.actionRegistry, agentId, runtime.backend);
    const shortcutManager = new ShortcutManager(agentId, this.deps.actionRegistry);
    shortcutManager.reload();

    const agentCtx: LocalAgentContext = {
      mode: 'local',
      agentId: agentId,
      runtimeRoot: agentId,
      cacheRoot: agentId,
      eventBus: runtime.eventBus,
      tabViewManager,
      triggerEngine: runtime.triggerEngine,
      pluginRegistry: runtime.pluginRegistry,
      providerRegistry: runtime.providerRegistry,
      functionRegistry: runtime.functionRegistry,
      sessionManager: runtime.sessionManager,
      taskRunner: runtime.taskRunner,
      jsRuntime: runtime.jsRuntime,
      shortcutManager,
      backend: runtime.backend,
      chat: new LocalChatController(() => agentCtx.sessionManager),
      chatPump: null,
      eventsUnsubscribe: null,
      dbChangeDebounceTimer: null,
      triggerReloadDebounceTimer: null,
      taskActionsReloadDebounceTimer: null,
      providerStatePushTimer: null,
      pageTools,
    };
    agentCtxRef = agentCtx;

    return agentCtx;
  }

  destroyContext(agentId: string, ctx: AgentContext): void {
    ctx.chatPump?.stop();
    ctx.chatPump = null;
    ctx.eventsUnsubscribe?.();
    ctx.eventsUnsubscribe = null;

    if (ctx.mode === 'remote') {
      ctx.statusUnsubscribe?.();
      ctx.statusUnsubscribe = null;
      if (ctx.taskActionsReloadDebounceTimer) {
        clearTimeout(ctx.taskActionsReloadDebounceTimer);
        ctx.taskActionsReloadDebounceTimer = null;
      }
      if (ctx.providerStatePushTimer) {
        clearTimeout(ctx.providerStatePushTimer);
        ctx.providerStatePushTimer = null;
      }
      ctx.tabViewManager.destroyAllTabViews();
      destroyRemoteAgentContext(ctx).catch((err) => {
        console.warn('[AgentContextFactory] destroyRemoteAgentContext failed:', err);
      });
      this.deps.actionRegistry.clearAgent(agentId);
      closeAgentDb(ctx.cacheRoot);
      this.disposeAgentSessions(ctx.agentId);
      return;
    }

    ctx.backend.stop().catch((err) => {
      console.warn('[AgentContextFactory] backend.stop failed:', err);
    });
    ctx.sessionManager.disposeAll().catch((err) => {
      console.warn('[AgentContextFactory] disposeAll failed:', err);
    });
    ctx.taskRunner.dispose();
    ctx.eventBus.dispose();

    if (ctx.dbChangeDebounceTimer) {
      clearTimeout(ctx.dbChangeDebounceTimer);
      ctx.dbChangeDebounceTimer = null;
    }
    if (ctx.triggerReloadDebounceTimer) {
      clearTimeout(ctx.triggerReloadDebounceTimer);
      ctx.triggerReloadDebounceTimer = null;
    }
    if (ctx.taskActionsReloadDebounceTimer) {
      clearTimeout(ctx.taskActionsReloadDebounceTimer);
      ctx.taskActionsReloadDebounceTimer = null;
    }
    if (ctx.providerStatePushTimer) {
      clearTimeout(ctx.providerStatePushTimer);
      ctx.providerStatePushTimer = null;
    }

    ctx.pluginRegistry?.deactivateAll();
    ctx.tabViewManager.destroyAllTabViews();
    ctx.triggerEngine.stop();

    this.deps.actionRegistry.clearAgent(agentId);

    stopBackupSchedulerForAgent(agentId);
    stopCleanupSchedulerForAgent(agentId);
    disposeDesktopRuntime(agentId);
    closeAgentDb(agentId);
    this.disposeAgentSessions(agentId);
  }

  private ensureAgentSessions(agentId: string): AgentSessions {
    let sessions = this.agentSessions.get(agentId);
    if (sessions) return sessions;
    // Views and URL tabs live in separate partitions so only views pay for the
    // scheme-wide `https` protocol handler. URL tabs keep native Chromium
    // networking (cookies, redirects, Origin/Referer, Sec-Fetch-*, SameSite).
    // viewSession uses a `persist:` partition (with a filesystem-safe hash)
    // because Chromium's built-in PDF viewer extension is blocked in
    // off-the-record (in-memory) partitions in Electron.
    const viewPartitionHash = crypto.createHash('sha256').update(agentId).digest('hex').slice(0, 16);
    sessions = {
      viewSession: session.fromPartition(`persist:agent-views-${viewPartitionHash}`),
      webSession: session.fromPartition(`agent:${agentId}`),
    };
    this.agentSessions.set(agentId, sessions);
    return sessions;
  }

  private disposeAgentSessions(agentId: string): void {
    const sessions = this.agentSessions.get(agentId);
    if (!sessions) return;
    sessions.viewSession.protocol.unhandle('https');
    uninstallViewWsHeaderHook(agentId);
    this.agentSessions.delete(agentId);
  }

  // Idempotent: re-attaching for the same agentId replaces the previous handlers.
  // Intercepts https on the agent's view session — requests whose hostname
  // matches the agent's pseudo-host get routed to the view handler; everything
  // else falls through via viewSession.fetch so cookies stay in viewSession
  // instead of leaking into session.defaultSession. Also installs the
  // WebSocket handshake-header hook, which keys off that same hostname.
  private attachAgentViewHandler(agentId: string, cacheRoot: string, fileSource: FileSource): void {
    const sessions = this.agentSessions.get(agentId);
    if (!sessions) {
      throw new Error(`No Electron sessions for agent ${agentId}; call ensureAgentSessions first`);
    }
    const { viewSession } = sessions;
    if (viewSession.protocol.isProtocolHandled('https')) {
      viewSession.protocol.unhandle('https');
    }
    const viewHandler = createViewProtocolHandler({
      cacheRoot,
      clientPath: this.deps.clientPath,
      fileSource,
    });
    const ownHostname = agentHostname(agentId);
    viewSession.protocol.handle('https', (request) => {
      const url = new URL(request.url);
      if (url.hostname === ownHostname) {
        return viewHandler(request, url);
      }
      return viewSession.fetch(request, { bypassCustomProtocolHandlers: true });
    });
    installViewWsHeaderHook({ agentId, session: viewSession, viewHostname: ownHostname });
  }

  private createTabRuntime(
    ownerAgentId: string,
    cacheRoot: string,
    shortcutManager: ShortcutManager,
  ): { tabViewManager: TabViewManager; pageTools: PageApi } {
    const { viewSession, webSession } = this.ensureAgentSessions(ownerAgentId);
    const registerSender = (webContentsId: number) => this.deps.registerTabSender(webContentsId, ownerAgentId);
    const unregisterSender = (webContentsId: number) => this.deps.unregisterTabSender(webContentsId);

    const sendIfActive: SendToRenderer = (ch, data) => {
      if (this.deps.getActiveAgentId() === ownerAgentId) {
        this.deps.sendToRenderer(ch, data);
      }
    };
    const tabViewManager = new TabViewManager({
      getMainWindow: this.deps.getMainWindow,
      getPageStage: this.deps.getPageStage,
      sendToRenderer: sendIfActive,
      onHeadlessCountChanged: this.deps.onHeadlessCountChanged,
      notePageFocused: this.deps.notePageFocused,
      syncFocus: this.deps.syncFocus,
      matchShortcut: (key, meta, ctrl, shift, alt) => {
        return shortcutManager.match(key, meta, ctrl, shift, alt);
      },
      handleAction: this.deps.handleShortcutAction,
      agentId: ownerAgentId,
      cacheRoot,
      viewSession,
      webSession,
      registerSender,
      unregisterSender,
    });

    const pageTools: PageApi = buildLocalDesktopPageTools(ownerAgentId, tabViewManager);

    return { tabViewManager, pageTools };
  }
}

function buildLocalDesktopPageTools(agentId: string, tabViewManager: TabViewManager): PageApi {
  return new PageManager({
    agentId,
    hosts: [
      new DesktopPageHost(tabViewManager, { agentId }),
      new ElectronHeadlessPageHost(tabViewManager, { agentId }),
    ],
  });
}
