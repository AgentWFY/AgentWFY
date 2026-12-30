import { contextBridge, ipcRenderer } from 'electron';
import { Channels } from './ipc/channels.cjs';
import type { PushMap, PushChannel, SidebarPanel } from './ipc/schema.js';
import type { AppIpc, TaskRunRead, TraceEvent } from './renderer/ipc-types/index.js';
import type { UserInput } from '#shared/agent/provider_types.js';

// --- Helpers ---

/** Typed listener for main→renderer push channels. */
function typedOn<C extends PushChannel>(channel: C, callback: (data: PushMap[C]) => void): () => void {
  const handler = (_event: unknown, data: PushMap[C]) => callback(data);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

interface RunSqlRequest {
  target?: 'agent' | 'sqlite-file';
  path?: string;
  sql: string;
  params?: unknown[];
  description?: string;
}

function normalizeRunSqlRequest(request: RunSqlRequest): Required<Pick<RunSqlRequest, 'target' | 'sql'>> & RunSqlRequest {
  if (!request || typeof request !== 'object') {
    throw new Error('runSql request payload is required');
  }

  if (typeof request.sql !== 'string' || request.sql.trim().length === 0) {
    throw new Error('runSql request requires a non-empty sql string');
  }

  const target = request.target ?? 'agent';
  if (target !== 'agent' && target !== 'sqlite-file') {
    throw new Error('runSql target must be "agent" or "sqlite-file"');
  }

  return {
    ...request,
    target,
    sql: request.sql,
  };
}

function invokeRunSql(request: RunSqlRequest): Promise<unknown[]> {
  const normalized = normalizeRunSqlRequest(request);
  return ipcRenderer.invoke(Channels.sql.run, normalized);
}

// --- Builder functions ---

function buildSqlApi() {
  return {
    run(request: RunSqlRequest): Promise<unknown[]> {
      return invokeRunSql(request);
    },
  };
}

// --- Protocol detection ---

// The view tab webContents pass the agent's exact hostname via
// webPreferences.additionalArguments (see desktop/tab-view-manager.ts). We
// match on that string only — not on any *.views.agentwfy.local suffix —
// so that if a spoofed hostname under the suffix resolves through real DNS
// (mDNS / /etc/hosts) the agent runtime APIs do NOT get exposed to it.
function readExpectedAgentHost(): string | null {
  for (const arg of process.argv) {
    if (typeof arg === 'string' && arg.startsWith('--agent-host=')) {
      return arg.slice('--agent-host='.length);
    }
  }
  return null;
}
const expectedAgentHost = readExpectedAgentHost();
const isAgentView = expectedAgentHost !== null
  && window.location.protocol === 'https:'
  && window.location.hostname === expectedAgentHost;
const isApp = window.location.protocol === 'app:';

// --- app:// — expose window.ipc (domain-namespaced, all domains) ---

if (isApp) {
  const sql = buildSqlApi();

  let agentIdSync: string | null = null;
  try {
    agentIdSync = ipcRenderer.sendSync(Channels.app.getAgentId) ?? null;
  } catch {
    // Silently continue — sendSync may fail if context is not yet ready.
  }

  let initialSidebarPanelSync: SidebarPanel = 'agent-chat';
  try {
    const rawPanel = ipcRenderer.sendSync(Channels.agentSidebar.getPanel);
    if (rawPanel === null || rawPanel === 'agent-chat' || rawPanel === 'tasks') {
      initialSidebarPanelSync = rawPanel;
    }
  } catch {
    // Silently continue — fallback to default open panel.
  }

  const api = {
    sql,
    agentId: agentIdSync,
    tabs: {
      updateViewBounds(request: unknown): Promise<void> {
        return ipcRenderer.invoke(Channels.tabs.updateViewBounds, request);
      },
      showContextMenu(request: unknown) {
        return ipcRenderer.invoke(Channels.tabs.showContextMenu, request);
      },
      showBrowserMenu(request: unknown) {
        return ipcRenderer.invoke(Channels.tabs.showBrowserMenu, request);
      },
      onViewEvent(callback: (detail: PushMap['tabs:viewEvent']) => void): () => void {
        return typedOn(Channels.tabs.viewEvent, callback);
      },
      onStateChanged(callback: (state: PushMap['tabs:stateChanged']) => void): () => void {
        return typedOn(Channels.tabs.stateChanged, callback);
      },
      getTabState(): Promise<PushMap['tabs:stateChanged']> {
        return ipcRenderer.invoke(Channels.tabs.getState);
      },
      selectTab(tabId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.tabs.selectTab, tabId);
      },
      reorderTabs(fromIndex: number, toIndex: number): Promise<void> {
        return ipcRenderer.invoke(Channels.tabs.reorderTabs, { fromIndex, toIndex });
      },
      togglePin(tabId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.tabs.togglePin, tabId);
      },
      toggleDevTools(tabId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.tabs.toggleDevTools, tabId);
      },
      navigate(tabId: string, url: string): Promise<void> {
        return ipcRenderer.invoke(Channels.tabs.navigate, { tabId, url });
      },
      goBack(tabId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.tabs.goBack, tabId);
      },
      goForward(tabId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.tabs.goForward, tabId);
      },
      stopLoading(tabId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.tabs.stopLoading, tabId);
      },
      zoomIn(tabId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.tabs.zoomIn, tabId);
      },
      zoomOut(tabId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.tabs.zoomOut, tabId);
      },
      zoomReset(tabId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.tabs.zoomReset, tabId);
      },
      findInPage(request: unknown): Promise<void> {
        return ipcRenderer.invoke(Channels.tabs.findInPage, request);
      },
      stopFindInPage(tabId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.tabs.stopFindInPage, tabId);
      },
      describe(): Promise<unknown> {
        return ipcRenderer.invoke(Channels.tabs.describe);
      },
    },
    pages: {
      getPages(request?: unknown) {
        return ipcRenderer.invoke(Channels.pages.getPages, request);
      },
      openClientPage(request: unknown) {
        return ipcRenderer.invoke(Channels.pages.openClientPage, request);
      },
      closePage(request: unknown) {
        return ipcRenderer.invoke(Channels.pages.closePage, request);
      },
      reloadPage(request: unknown) {
        return ipcRenderer.invoke(Channels.pages.reloadPage, request);
      },
      getHeadlessCount() {
        return ipcRenderer.invoke(Channels.pages.getHeadlessCount);
      },
      onHeadlessCountChanged(callback: (count: PushMap['pages:headlessCountChanged']) => void): () => void {
        return typedOn(Channels.pages.headlessCountChanged, callback);
      },
    },
    store: {
      get<T = unknown>(key: string): Promise<T> {
        return ipcRenderer.invoke(Channels.store.get, key) as Promise<T>;
      },
      set(key: string, value: unknown): Promise<void> {
        setTimeout(() => {
          ipcRenderer.invoke(Channels.store.set, key, value);
        }, 0);
        return Promise.resolve();
      },
      remove(key: string): Promise<void> {
        setTimeout(() => {
          ipcRenderer.invoke(Channels.store.remove, key);
        }, 0);
        return Promise.resolve();
      },
    },
    dialog: {
      open(options: unknown): Promise<string[]> {
        return ipcRenderer.invoke(Channels.dialog.open, options);
      },
      openExternal(url: string): Promise<void> {
        return ipcRenderer.invoke(Channels.dialog.openExternal, url);
      },
    },
    db: {
      onDbChanged(callback: (detail: PushMap['db:changed']) => void): () => void {
        return typedOn(Channels.db.changed, callback);
      },
    },
    commandPalette: {
      show(options?: { screen?: string; params?: Record<string, unknown> }): Promise<void> {
        if (options?.screen) {
          return ipcRenderer.invoke('app:command-palette:opened-at-screen', options);
        }
        return ipcRenderer.invoke('app:command-palette:show-filtered', '');
      },
      showFiltered(query: string): Promise<void> {
        return ipcRenderer.invoke('app:command-palette:show-filtered', query);
      },
    },
    restart(): Promise<void> {
      return ipcRenderer.invoke(Channels.app.restart);
    },
    stop(): Promise<void> {
      return ipcRenderer.invoke(Channels.app.stop);
    },
    reloadRenderer(): Promise<void> {
      return ipcRenderer.invoke(Channels.app.reloadRenderer);
    },
    getAgentId(): Promise<string | null> {
      return ipcRenderer.invoke(Channels.app.getAgentId);
    },
    openAgentDir(): Promise<void> {
      return ipcRenderer.invoke(Channels.app.openAgentDir);
    },
    getAgentDisplayPath(): Promise<string | null> {
      return ipcRenderer.invoke(Channels.app.getAgentDisplayPath);
    },
    getHttpApiPort(): Promise<number | null> {
      return ipcRenderer.invoke(Channels.app.getHttpApiPort);
    },
    getBackupStatus(): Promise<{ currentVersion: number | null; modified: boolean; latestBackup: { version: number; timestamp: string } | null } | null> {
      return ipcRenderer.invoke(Channels.app.getBackupStatus);
    },
    getDefaultView(): Promise<{ viewName: string; title: string; viewUpdatedAt: number } | null> {
      return ipcRenderer.invoke(Channels.app.getDefaultView);
    },
    getSetting(key: string, fallback?: unknown): Promise<unknown> {
      return ipcRenderer.invoke(Channels.app.getSetting, key, fallback);
    },
    onSettingChanged(callback: (data: PushMap['app:settingChanged']) => void): () => void {
      return typedOn(Channels.app.settingChanged, callback);
    },
    tasks: {
      start(taskName: string, input?: unknown, origin?: unknown): Promise<{ runId: string }> {
        return ipcRenderer.invoke(Channels.tasks.start, taskName, input, origin);
      },
      stop(runId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.tasks.stop, runId);
      },
      listRunning(): Promise<Array<{ runId: string; taskName: string; title: string; status: string; origin: unknown; startedAt: number }>> {
        return ipcRenderer.invoke(Channels.tasks.listRunning);
      },
      readRun(runId: string): Promise<TaskRunRead> {
        return ipcRenderer.invoke(Channels.tasks.readRun, runId);
      },
      listLogHistory(): Promise<Array<{ file: string; updatedAt: number; taskName: string; status: string }>> {
        return ipcRenderer.invoke(Channels.tasks.listLogHistory);
      },
      readLog(logFileName: string): Promise<string> {
        return ipcRenderer.invoke(Channels.tasks.readLog, logFileName);
      },
      onRunFinished(callback: (payload: PushMap['tasks:runFinished']) => void): () => void {
        return typedOn(Channels.tasks.runFinished, callback);
      },
      onRunStarted(callback: (payload: PushMap['tasks:runStarted']) => void): () => void {
        return typedOn(Channels.tasks.runStarted, callback);
      },
      onRunLog(callback: (payload: PushMap['tasks:runLog']) => void): () => void {
        return typedOn(Channels.tasks.runLog, callback);
      },
      listShortcuts(): Promise<Record<string, string>> {
        return ipcRenderer.invoke(Channels.tasks.listShortcuts);
      },
    },
    providers: {
      list(): Promise<Array<{ id: string; name: string; settingsView?: string }>> {
        return ipcRenderer.invoke(Channels.providers.list);
      },
      getStatusLine(providerId: string): Promise<string> {
        return ipcRenderer.invoke(Channels.providers.getStatusLine, providerId);
      },
      setDefault(providerId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.providers.setDefault, providerId);
      },
      onStateChanged(callback: (state: PushMap['provider:state-changed']) => void): () => void {
        return typedOn(Channels.providers.stateChanged, callback);
      },
    },
    agent: {
      createSession(opts?: { label?: string; prompt?: string; providerId?: string; providerOptions?: Record<string, unknown>; files?: Array<{ type: 'file'; data: string; mimeType: string }> }): Promise<string> {
        return ipcRenderer.invoke(Channels.agent.createSession, opts);
      },
      sendMessage(text: string, options?: { streamingBehavior?: 'followUp'; files?: Array<{ type: 'file'; data: string; mimeType: string }> }): Promise<void> {
        return ipcRenderer.invoke(Channels.agent.sendMessage, text, options);
      },
      abort(): Promise<UserInput[]> {
        return ipcRenderer.invoke(Channels.agent.abort);
      },
      closeSession(): Promise<void> {
        return ipcRenderer.invoke(Channels.agent.closeSession);
      },
      loadSession(sessionId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.agent.loadSession, sessionId);
      },
      switchTo(sessionId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.agent.switchTo, sessionId);
      },
      getSessionList(): Promise<unknown[]> {
        return ipcRenderer.invoke(Channels.agent.getSessionList);
      },
      setNotifyOnFinish(value: boolean): Promise<void> {
        return ipcRenderer.invoke(Channels.agent.setNotifyOnFinish, value);
      },
      reconnect(): Promise<void> {
        return ipcRenderer.invoke(Channels.agent.reconnect);
      },
      getSnapshot(): Promise<PushMap['agent:snapshot']> {
        return ipcRenderer.invoke(Channels.agent.getSnapshot);
      },
      onSnapshot(callback: (snapshot: PushMap['agent:snapshot']) => void): () => void {
        return typedOn(Channels.agent.snapshot, callback);
      },
      onStreaming(callback: (data: PushMap['agent:streaming']) => void): () => void {
        return typedOn(Channels.agent.streaming, callback);
      },
      unloadSession(sessionId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.agent.unloadSession, sessionId);
      },
      retryNow(): Promise<void> {
        return ipcRenderer.invoke(Channels.agent.retryNow);
      },
      removeQueuedMessage(index: number): Promise<UserInput | null> {
        return ipcRenderer.invoke(Channels.agent.removeQueuedMessage, index);
      },
      continueTurn(): Promise<void> {
        return ipcRenderer.invoke(Channels.agent.continueTurn);
      },
      deleteLastMessage(): Promise<void> {
        return ipcRenderer.invoke(Channels.agent.deleteLastMessage);
      },
      resendLastMessage(): Promise<void> {
        return ipcRenderer.invoke(Channels.agent.resendLastMessage);
      },
      replaceLastMessage(text: string, addFiles?: Array<{ type: 'file'; data: string; mimeType: string }>): Promise<void> {
        return ipcRenderer.invoke(Channels.agent.replaceLastMessage, text, addFiles);
      },
    },
    traces: {
      list(sessionId: string): Promise<TraceEvent[]> {
        return ipcRenderer.invoke(Channels.traces.list, sessionId);
      },
    },
    previewCursor: {
      setPos(x: number, y: number): Promise<void> {
        return ipcRenderer.invoke(Channels.previewCursor.setPos, { x, y });
      },
      setVisible(visible: boolean): Promise<void> {
        return ipcRenderer.invoke(Channels.previewCursor.setVisible, visible);
      },
      flash(): Promise<void> {
        return ipcRenderer.invoke(Channels.previewCursor.flash);
      },
    },
    zenMode: {
      toggle(): Promise<void> {
        return ipcRenderer.invoke(Channels.zenMode.toggle);
      },
      set(value: boolean): Promise<void> {
        return ipcRenderer.invoke(Channels.zenMode.set, value);
      },
      onChanged(callback: (isZen: PushMap['zenMode:changed']) => void): () => void {
        return typedOn(Channels.zenMode.changed, callback);
      },
    },
    focus: {
      page(): Promise<void> {
        return ipcRenderer.invoke(Channels.focus.page);
      },
      app(): Promise<void> {
        return ipcRenderer.invoke(Channels.focus.app);
      },
      setSidebarOpen(open: boolean): Promise<void> {
        return ipcRenderer.invoke(Channels.focus.setSidebarOpen, open);
      },
      setInputActive(active: boolean): Promise<void> {
        return ipcRenderer.invoke(Channels.focus.setInputActive, active);
      },
    },
    agentSidebar: {
      initialPanel: initialSidebarPanelSync,
      getInstalled(): Promise<Array<{ agentId: string; name: string; active: boolean; initialized: boolean; backend: 'local' | 'remote' }>> {
        return ipcRenderer.invoke(Channels.agentSidebar.getInstalled);
      },
      switch(agentId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.agentSidebar.switch, agentId);
      },
      add(): Promise<string | null> {
        return ipcRenderer.invoke(Channels.agentSidebar.add);
      },
      addFromFile(): Promise<string | null> {
        return ipcRenderer.invoke(Channels.agentSidebar.addFromFile);
      },
      remove(agentId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.agentSidebar.remove, agentId);
      },
      stop(agentId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.agentSidebar.stop, agentId);
      },
      showContextMenu(agentId: string): Promise<void> {
        return ipcRenderer.invoke(Channels.agentSidebar.showContextMenu, agentId);
      },
      reorder(fromIndex: number, toIndex: number): Promise<void> {
        return ipcRenderer.invoke(Channels.agentSidebar.reorder, fromIndex, toIndex);
      },
      getPanel(): Promise<SidebarPanel> {
        return ipcRenderer.invoke(Channels.agentSidebar.getPanel);
      },
      setPanel(agentId: string, panel: SidebarPanel): Promise<void> {
        return ipcRenderer.invoke(Channels.agentSidebar.setPanel, agentId, panel);
      },
      onSwitched(callback: (data: PushMap['agent-sidebar:switched']) => void): () => void {
        return typedOn(Channels.agentSidebar.switched, callback);
      },
    },
  } satisfies AppIpc;

  contextBridge.exposeInMainWorld('ipc', api);
}

// --- agent view — expose window.agentwfy (flat API, agent tools subset only) ---

if (isAgentView) {
  let runtimeFunctionNames: string[] = [];
  try {
    runtimeFunctionNames = ipcRenderer.sendSync(Channels.runtimeFunctions.methods) ?? [];
  } catch {
    // Silently continue — if sendSync throws (e.g. sender context gone),
    // leaving runtimeFunctionNames empty is safer than crashing the preload.
  }

  const runtimeFunctions: Record<string, Function> = {};
  for (const name of runtimeFunctionNames) {
    runtimeFunctions[name] = (params: unknown) => {
      return ipcRenderer.invoke(Channels.runtimeFunctions.call, name, params);
    };
  }

  contextBridge.exposeInMainWorld('agentwfy', {
    ...runtimeFunctions,
    requestInstallAgent(filePath: string): Promise<{ installed: boolean; agentId?: string }> {
      return ipcRenderer.invoke(Channels.agents.requestInstall, filePath);
    },
    fetch(params: { url: string; method?: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string }> {
      return ipcRenderer.invoke(Channels.views.fetch, params);
    },
    // Arms the next WebSocket handshake to `url`. Await before constructing the
    // socket — the browser WebSocket API takes no headers of its own.
    setWsHeaders(params: { url: string; origin?: string; headers?: Record<string, string> }): Promise<void> {
      return ipcRenderer.invoke(Channels.views.setWsHeaders, params);
    },
  });
}
