import { BaseWindow, BrowserWindow, clipboard, dialog, Menu, nativeTheme, shell, WebContents, WebContentsView, type IpcMainInvokeEvent, type MenuItemConstructorOptions, type Rectangle } from 'electron';
import crypto from 'crypto';
import path from 'path';
import { getViewByName } from '#shared/db/views.js';
import { encodeAgentFilePath } from '#shared/protocol/view-document.js';
import { BROWSER_BAR_HEIGHT, displayHostForTitle, normalizeUserUrl, parseBrowserBarMode } from '#shared/page/url-utils.js';
import { getConfigValue } from '#shared/settings/config.js';
import { SYSTEM_PREFIX, PLUGIN_PREFIX, SystemConfigKeys } from '#shared/system-config/keys.js';
import { agentHostname } from './protocol/agent-hostname.js';
import {
  clearAgentBrowserData,
  clearSiteBrowserData,
  parseClearableSite,
  type ClearableSite,
} from './agent-browser-sessions.js';
import { Channels } from './ipc/channels.cjs';
import type { SendToRenderer } from './ipc/schema.js';
import {
  IdleCloseScheduler,
  resolvePageCloseAfterIdleMs,
} from '#shared/page/idle-close.js';
import { normalizePageViewportInput, resolvePageViewport } from '#shared/page/page-viewport.js';
import type {
  PageCloseAfterIdleMs,
  PageSource,
  PageViewport,
  PageViewportInput,
} from '#shared/page/types.js';
import {
  PAGE_JS_MAX_TIMEOUT_MS,
  buildPageExecutionCode,
  resolvePageJsTimeout,
  withPageJsTimeout,
} from '#shared/page/page-js.js';
import {
  PAGE_KEY_EVENT_TYPES,
  PAGE_MOUSE_EVENT_TYPES,
  normalizePageInput,
} from '#shared/page/page-input.js';
import { buildInspectElementCode } from '#shared/page/element-inspection.js';
import { DesktopPageLayout } from './page/desktop-page-layout.js';
import type { DesktopPageStage } from './page/desktop-page-stage.js';
import { DesktopPageDebugger } from './page/desktop-page-debugger.js';
import { DesktopTabPresenter } from './page/desktop-tab-presenter.js';
import type {
  BrowserMenuAction,
  RecentTabEntry,
  TabContextMenuAction,
  TabContextMenuPayload,
  TabData,
  TabDataType,
  TabState,
  TabType,
  TabViewBoundsPayload,
  TabViewSetBoundsPayload,
  TabViewState,
} from './page/desktop-page-types.js';
export type {
  BrowserMenuAction,
  RecentTabEntry,
  TabContextMenuAction,
  TabData,
  TabDataType,
  TabState,
  TabViewEvent,
} from './page/desktop-page-types.js';

// --- Types & Constants ---

const VIEW_LOG_BUFFER_MAX = 1000;
const RECENT_TABS_MAX = 20;
const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0];
const CAPTURE_PAGE_ATTEMPT_TIMEOUT_MS = 1000;
const CAPTURE_PAGE_RETRY_BUDGET_MS = 2000;
const CAPTURE_CDP_TIMEOUT_MS = 3000;
const DEFAULT_INACTIVE_AGENT_HIBERNATE_MS = 60_000;
const DEFAULT_ACTIVE_BG_HIBERNATE_MS = 180_000;
const WAKE_PAINT_TIMEOUT_MS = 300;
const WEB_CONTENTS_LOG_LEVEL_MAP: Record<string, string> = {
  debug: 'verbose',
  info: 'info',
  warning: 'warning',
  error: 'error',
};

function resolveHibernationDelays(): { inactiveAgentMs: number; activeBgMs: number } {
  const raw = process.env.AGENTWFY_TAB_HIBERNATE_MS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      if (parsed <= 0) return { inactiveAgentMs: 0, activeBgMs: 0 };
      const ms = Math.floor(parsed);
      return { inactiveAgentMs: ms, activeBgMs: ms * 2 };
    }
  }
  return {
    inactiveAgentMs: DEFAULT_INACTIVE_AGENT_HIBERNATE_MS,
    activeBgMs: DEFAULT_ACTIVE_BG_HIBERNATE_MS,
  };
}

function isAbortedLoadError(error: unknown): boolean {
  return (error as { code?: string })?.code === 'ERR_ABORTED' || (error as { errno?: number })?.errno === -3;
}

// --- Input validation helpers ---

function normalizeTabViewNumber(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return 0;
  }
  return Math.max(0, Math.floor(parsed));
}

function normalizeContextMenuCoordinate(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return 0;
  }
  return Math.max(0, Math.floor(parsed));
}

function normalizeTabContextMenuPayload(raw: unknown): TabContextMenuPayload {
  const input = raw && typeof raw === 'object' ? raw as Partial<TabContextMenuPayload> : {};
  return {
    x: normalizeContextMenuCoordinate(input.x),
    y: normalizeContextMenuCoordinate(input.y),
    tabId: typeof input.tabId === 'string' ? input.tabId : undefined,
  };
}

function normalizeTabViewBounds(raw: unknown): Rectangle {
  const input = (raw && typeof raw === 'object') ? raw as Partial<TabViewBoundsPayload> : {};
  return {
    x: normalizeTabViewNumber(input.x),
    y: normalizeTabViewNumber(input.y),
    width: normalizeTabViewNumber(input.width),
    height: normalizeTabViewNumber(input.height),
  };
}

export function toNonEmptyString(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('Expected a string value');
  }

  const normalized = value.trim();
  if (!normalized) {
    throw new Error('Expected a non-empty string value');
  }

  return normalized;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// --- TabViewManager ---

interface TabViewManagerDeps {
  getMainWindow: () => BaseWindow | null;
  getPageStage: () => DesktopPageStage;
  sendToRenderer: SendToRenderer;
  onHeadlessCountChanged?: () => void;
  // A page took focus — tells the window-level focus manager the user is
  // working in it.
  notePageFocused: (contents: WebContents) => void;
  // The on-screen page changed (selection, close, agent switch) — lets the
  // focus manager move the keyboard to the page that is now shown.
  syncFocus: () => void;
  matchShortcut: (key: string, meta: boolean, ctrl: boolean, shift: boolean, alt: boolean) => string | null;
  handleAction?: (action: string) => void;
  agentId: string;
  viewSession: Electron.Session;
  webSession: Electron.Session;
  registerSender?: (webContentsId: number) => void;
  unregisterSender?: (webContentsId: number) => void;
  /** True while this agent has streaming sessions or running tasks — postpones
   *  idle Layer 0 hibernation so background work never pauses mid-run. */
  hasActiveWork?: () => boolean;
  cacheRoot: string;
}

export class TabViewManager {
  private readonly tabViewsByTabId = new Map<string, TabViewState>();
  private readonly popupWindows = new Set<BrowserWindow>();
  private readonly hibernateTimers = new Map<string, NodeJS.Timeout>();
  private readonly wakePaintPromises = new Map<string, Promise<void>>();
  private readonly lastFindQueryByTabId = new Map<string, string>();
  private readonly recentTabs: RecentTabEntry[] = [];
  private readonly presenter: DesktopTabPresenter;
  private readonly layout: DesktopPageLayout;
  private readonly pageDebugger: DesktopPageDebugger;
  private readonly headlessIdleClose: IdleCloseScheduler<TabData>;
  private readonly deps: TabViewManagerDeps;

  constructor(deps: TabViewManagerDeps) {
    this.deps = deps;
    this.presenter = new DesktopTabPresenter({
      onStateChanged: (state) => {
        this.deps.sendToRenderer(Channels.tabs.stateChanged, state);
      },
      isTabLoading: (tabId) => {
        const state = this.tabViewsByTabId.get(tabId);
        return Boolean(state && !state.headless && state.loading);
      },
      getTabNavState: (tabId) => {
        const state = this.tabViewsByTabId.get(tabId);
        if (!state || state.headless || state.webContents.isDestroyed()) return null;
        const wc = state.webContents;
        return {
          canGoBack: wc.navigationHistory.canGoBack(),
          canGoForward: wc.navigationHistory.canGoForward(),
          zoomPercent: Math.round(wc.getZoomFactor() * 100),
        };
      },
    });
    this.layout = new DesktopPageLayout({
      getMainWindow: this.deps.getMainWindow,
      getStage: this.deps.getPageStage,
      getSelectedTabId: () => this.presenter.getSelectedTabId(),
      getTabById: (tabId) => this.tabById(tabId),
      getTabViewState: (tabId) => this.tabViewsByTabId.get(tabId),
      listTabViewStates: () => this.tabViewsByTabId.values(),
      getBrowserBarHeight: () => {
        const mode = parseBrowserBarMode(getConfigValue(this.deps.cacheRoot, SystemConfigKeys.browserBar));
        return BROWSER_BAR_HEIGHT[mode];
      },
    });
    this.pageDebugger = new DesktopPageDebugger({
      resolveTabViewState: (tabId) => this.resolveTabViewState(tabId),
      resolveReadyTabViewState: (tabId) => this.resolveReadyTabViewState(tabId),
    });
    this.headlessIdleClose = new IdleCloseScheduler<TabData>({
      getEntry: (tabId) => {
        const tab = this.tabById(tabId);
        return tab?.headless ? tab : null;
      },
      closeEntry: (tabId) => this.closeTabHandler({ tabId }),
      onAutoCloseError: (tabId, err) => {
        console.warn(`[tabs] failed to auto-close idle headless tab "${tabId}":`, err);
      },
    });
  }

  private generateTabId(): string {
    return crypto.randomBytes(8).toString('hex');
  }

  private pushStateToRenderer(): void {
    this.presenter.pushState();
  }

  getState(): TabState {
    return this.presenter.getState();
  }

  getTabData(tabId: string): TabData | null {
    return this.presenter.getTabData(tabId);
  }

  /** The selected client page's WebContents, while it is actually drawn in the window. */
  getOnScreenPage(): WebContents | null {
    const selectedTabId = this.presenter.getSelectedTabId();
    if (!selectedTabId || !this.layout.isShowingPages()) return null;
    const state = this.tabViewsByTabId.get(selectedTabId);
    if (!state || state.headless || !state.view) return null;
    if (!this.deps.getPageStage().isViewOnStage(state.view)) return null;
    const wc = state.webContents;
    return wc && !wc.isDestroyed() ? wc : null;
  }

  // Diagnostic snapshot of main-process tab state — per-tab bounds, z-index,
  // and stage membership directly from BaseWindow's child list (plus offscreen
  // headless pages). Used by `preview --inspect tabs`.
  describeState(): {
    selectedTabId: string | null;
    selectedBounds: Rectangle | null;
    rendererZIndex: number;
    totalChildren: number;
    tabs: Array<{
      tabId: string;
      viewName: string;
      headless: boolean;
      bounds: Rectangle;
      zIndex: number;
      visible: boolean;
      isSelected: boolean;
      onStage: boolean;
      hibernated: boolean;
    }>;
  } {
    return this.layout.describeState();
  }

  // --- Tab lifecycle ---

  private buildWebPreferences(options?: { tabType?: TabType; offscreen?: boolean }): Electron.WebPreferences {
    const isUrlTab = options?.tabType === 'url';
    // The preload exposes window.agentwfy only when location.hostname matches
    // this exact host. URL tabs don't receive --agent-host and use the clean
    // webSession (no https protocol interception), keeping real websites on
    // native Chromium networking and unable to reach the agent runtime IPC.
    const expectedAgentHost = agentHostname(this.deps.agentId);
    return {
      preload: path.join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      plugins: true,
      webSecurity: isUrlTab,
      backgroundThrottling: false,
      ...(options?.offscreen ? { offscreen: true } : {}),
      session: isUrlTab ? this.deps.webSession : this.deps.viewSession,
      ...(isUrlTab ? {} : { additionalArguments: [`--agent-host=${expectedAgentHost}`] }),
    };
  }

  private createHeadlessWindowState(
    tabId: string,
    viewName: string,
    viewport: PageViewport,
    options?: { tabType?: TabType },
  ): TabViewState {
    // Dedicated offscreen-rendered BrowserWindow: completely isolated from
    // mainWindow (can never flash, occlude, or steal focus), owns a real
    // native viewport of `viewport.width x viewport.height` from tick 0
    // without Emulation.setDeviceMetricsOverride or permanent debugger attach,
    // and keeps compositing/capturing even when mainWindow is hidden.
    const win = new BrowserWindow({
      show: false,
      frame: false,
      width: viewport.width,
      height: viewport.height,
      useContentSize: true,
      paintWhenInitiallyHidden: true,
      enableLargerThanScreen: true,
      hiddenInMissionControl: true,
      skipTaskbar: true,
      ...(process.platform !== 'linux' ? { focusable: false } : {}),
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#1a1a1a' : '#ffffff',
      webPreferences: this.buildWebPreferences({ tabType: options?.tabType, offscreen: true }),
    });
    if (process.platform === 'darwin') {
      win.excludedFromShownWindowsMenu = true;
    }

    const wc = win.webContents;
    const state: TabViewState = {
      tabId,
      viewName,
      headless: true,
      view: null,
      headlessWindow: win,
      webContents: wc,
      logs: [],
      loadPromise: null,
      loadSeq: 0,
      loading: false,
    };

    this.wireSharedWebContentsEvents(state);
    this.deps.registerSender?.(wc.id);
    this.tabViewsByTabId.set(tabId, state);

    return state;
  }

  private createClientTabViewState(tabId: string, viewName: string, options?: { tabType?: TabType }): TabViewState {
    const mainWindow = this.deps.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) {
      throw new Error('Main window is unavailable');
    }

    const view = new WebContentsView({
      webPreferences: this.buildWebPreferences({ tabType: options?.tabType, offscreen: false }),
    });
    view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#1a1a1a' : '#ffffff');

    const wc = view.webContents;
    const state: TabViewState = {
      tabId,
      viewName,
      headless: false,
      view,
      headlessWindow: null,
      webContents: wc,
      logs: [],
      loadPromise: null,
      loadSeq: 0,
      loading: false,
    };

    wc.on('did-start-loading', () => {
      state.loading = true;
      if (this.presenter.updateTab(tabId, { loadError: null })) {
        this.pushStateToRenderer();
      }
      this.deps.sendToRenderer(Channels.tabs.viewEvent, { tabId, type: 'did-start-loading' });
    });

    wc.on('did-stop-loading', () => {
      state.loading = false;
      this.deps.sendToRenderer(Channels.tabs.viewEvent, { tabId, type: 'did-stop-loading' });
      if (options?.tabType === 'url') {
        // Flush DOMStorage (localStorage) after navigations settle so SPA auth tokens survive abrupt exits.
        try { this.deps.webSession.flushStorageData(); } catch {}
        this.pushStateToRenderer();
      }
    });

    wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) {
        return;
      }

      if (errorCode !== -3) {
        state.loading = false;
        if (options?.tabType === 'url') {
          const validHttpUrl = typeof validatedURL === 'string' && /^https?:\/\//i.test(validatedURL)
            ? validatedURL
            : null;
          const tab = this.tabById(tabId);
          this.presenter.updateTab(tabId, {
            ...(validHttpUrl ? { target: validHttpUrl } : {}),
            ...(validHttpUrl && tab && (!tab.title || tab.title === 'Web Page')
              ? { title: displayHostForTitle(validHttpUrl) }
              : {}),
            loadError: { code: errorCode, description: errorDescription || 'Failed to load page' },
          });
          this.pushStateToRenderer();
        }
      }

      this.deps.sendToRenderer(Channels.tabs.viewEvent, {
        tabId,
        type: 'did-fail-load',
        errorCode,
        errorDescription,
      });
    });

    if (options?.tabType === 'url') {
      const syncNavigatedUrl = (url: string) => {
        if (!url || url === 'about:blank') return;
        const tab = this.tabById(tabId);
        const nextTitle = tab && (!tab.title || tab.title === 'Web Page')
          ? displayHostForTitle(url)
          : undefined;
        this.presenter.updateTab(tabId, {
          target: url,
          loadError: null,
          ...(nextTitle ? { title: nextTitle } : {}),
        });
        const updated = this.tabById(tabId);
        if (updated) {
          this.recordRecentTab({
            type: 'url',
            title: updated.title || displayHostForTitle(url),
            target: url,
          });
        }
        this.pushStateToRenderer();
      };

      wc.on('did-navigate', (_event, url) => {
        this.lastFindQueryByTabId.delete(tabId);
        syncNavigatedUrl(url);
      });

      wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
        if (!isMainFrame) return;
        syncNavigatedUrl(url);
      });

      wc.on('page-title-updated', (_event, rawTitle) => {
        const trimmed = (rawTitle || '').trim();
        const tab = this.tabById(tabId);
        if (!tab) return;
        const nextTitle = trimmed || (tab.target ? displayHostForTitle(tab.target) : 'Web Page');
        if (this.presenter.updateTab(tabId, { title: nextTitle })) {
          if (tab.target) {
            this.recordRecentTab({ type: 'url', title: nextTitle, target: tab.target });
          }
          this.pushStateToRenderer();
        }
      });

      wc.on('found-in-page', (_event, result) => {
        this.deps.sendToRenderer(Channels.tabs.viewEvent, {
          tabId,
          type: 'found-in-page',
          activeMatchOrdinal: result.activeMatchOrdinal,
          matches: result.matches,
          finalUpdate: result.finalUpdate,
        });
      });

      wc.setWindowOpenHandler(({ url, disposition, features }) => {
        const isPopupFeatures = /\b(width|height)\s*=|\bpopup(?:\s*=\s*(?:1|yes|true))?(?!\s*=)/i.test(features || '');
        if (!url || url === 'about:blank' || disposition === 'new-window' || isPopupFeatures) {
          return {
            action: 'allow',
            overrideBrowserWindowOptions: {
              webPreferences: {
                session: this.deps.webSession,
                contextIsolation: true,
                nodeIntegration: false,
                webSecurity: true,
              },
            },
          };
        }

        let parsed: URL | null = null;
        try {
          parsed = new URL(url);
        } catch {
          return { action: 'deny' };
        }

        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          if (parsed.protocol !== 'javascript:' && parsed.protocol !== 'data:') {
            void shell.openExternal(url).catch(() => {});
          }
          return { action: 'deny' };
        }

        const select = disposition !== 'background-tab';
        void this.openPageView({
          source: { type: 'url', url: parsed.toString() },
          select,
          insertAfterTabId: tabId,
        }).catch((err) => {
          console.warn('[tabs] failed to open new URL tab from link:', err);
        });
        return { action: 'deny' };
      });

      wc.on('did-create-window', (childWin) => {
        this.trackPopupWindow(childWin);
      });
    }

    wc.on('render-process-gone', () => {
      if (state.loading) {
        state.loading = false;
        this.deps.sendToRenderer(Channels.tabs.viewEvent, { tabId, type: 'did-stop-loading' });
      }
    });

    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const key = String(input.key || '').toLowerCase();
      if (!key || input.isAutoRepeat) return;

      const action = this.deps.matchShortcut(key, !!input.meta, !!input.control, !!input.shift, !!input.alt);
      if (!action) return;

      event.preventDefault();
      this.deps.handleAction?.(action);
    });

    wc.on('focus', () => {
      if (this.layout.isUndoingAttachFocus(wc)) return;
      this.deps.notePageFocused(wc);
    });

    this.wireSharedWebContentsEvents(state);
    this.deps.registerSender?.(wc.id);
    this.tabViewsByTabId.set(tabId, state);

    return state;
  }

  private wireSharedWebContentsEvents(state: TabViewState): void {
    const wc = state.webContents;
    const { tabId } = state;

    wc.on('console-message', (consoleEvent) => {
      state.logs.push({
        level: WEB_CONTENTS_LOG_LEVEL_MAP[consoleEvent.level] || 'info',
        message: consoleEvent.message,
        timestamp: Date.now(),
      });

      if (state.logs.length > VIEW_LOG_BUFFER_MAX) {
        state.logs.splice(0, state.logs.length - VIEW_LOG_BUFFER_MAX);
      }
    });

    wc.once('destroyed', () => {
      this.clearHeadlessIdleTimer(tabId);
      this.clearHibernateTimer(tabId);
      this.wakePaintPromises.delete(tabId);
      this.deps.unregisterSender?.(wc.id);
      const existing = this.tabViewsByTabId.get(tabId);
      if (existing === state) {
        this.tabViewsByTabId.delete(tabId);
      }
    });
  }

  /**
   * Track an initiated navigation (`loadURL` / `reload`) from before the call
   * starts so callers immediately invoking `capturePage` / `runPageJs` never
   * race `wc.isLoading()` or observe an initial `about:blank` frame.
   */
  private trackNavigationLoad(state: TabViewState, startLoad: () => Promise<void> | void): Promise<void> {
    const wc = state.webContents;
    const seq = ++state.loadSeq;

    const loadPromise = new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        wc.removeListener('did-stop-loading', onStop);
        wc.removeListener('did-fail-load', onFail);
        wc.removeListener('destroyed', finish);
        if (state.loadSeq === seq) {
          state.loadPromise = null;
        }
        resolve();
      };

      const onStop = () => finish();
      const onFail = (_event: Electron.Event, errorCode: number, _desc: string, _url: string, isMainFrame: boolean) => {
        if (!isMainFrame) return;
        // ERR_ABORTED (-3) fires when a redirect or superseded load cancels
        // an earlier navigation; wait for the replacement navigation unless
        // this load sequence was superseded.
        if (errorCode === -3 && state.loadSeq === seq && wc.isLoading()) return;
        finish();
      };

      const timer = setTimeout(finish, PAGE_JS_MAX_TIMEOUT_MS);
      wc.on('did-stop-loading', onStop);
      wc.on('did-fail-load', onFail);
      wc.once('destroyed', finish);

      try {
        const maybePromise = startLoad();
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(
            () => {
              if (!wc.isDestroyed() && !wc.isLoading()) {
                finish();
              }
            },
            (error: unknown) => {
              if (!isAbortedLoadError(error)) {
                console.error('[tabs] loadURL failed:', error);
                finish();
              } else if (state.loadSeq !== seq || (!wc.isDestroyed() && !wc.isLoading())) {
                finish();
              }
            },
          );
        }
      } catch (error: unknown) {
        if (!isAbortedLoadError(error)) {
          console.error('[tabs] load start failed:', error);
        }
        finish();
      }
    });

    state.loadPromise = loadPromise;
    return loadPromise;
  }

  private tabById(tabId: string): TabData | undefined {
    return this.presenter.tabById(tabId);
  }

  private clearHeadlessIdleTimer(tabId: string): void {
    this.headlessIdleClose.clear(tabId);
  }

  private scheduleHeadlessIdleClose(tabId: string): void {
    this.headlessIdleClose.schedule(tabId);
  }

  touchTab(tabId: string): void {
    this.headlessIdleClose.touch(tabId);
  }

  // --- Layer 0 idle hibernation ---

  private clearHibernateTimer(tabId: string): void {
    const timer = this.hibernateTimers.get(tabId);
    if (timer) {
      clearTimeout(timer);
      this.hibernateTimers.delete(tabId);
    }
  }

  private scheduleTabHibernation(tabId: string, options?: { reset?: boolean }): void {
    const state = this.tabViewsByTabId.get(tabId);
    if (!state || state.headless || !state.view || state.webContents.isDestroyed()) {
      this.clearHibernateTimer(tabId);
      return;
    }

    const stage = this.deps.getPageStage();
    if (stage.isViewOnStage(state.view) || stage.isViewHibernated(state.view)) {
      this.clearHibernateTimer(tabId);
      return;
    }

    const { inactiveAgentMs, activeBgMs } = resolveHibernationDelays();
    const delayMs = this.layout.isAgentActive() ? activeBgMs : inactiveAgentMs;
    if (delayMs <= 0) {
      this.clearHibernateTimer(tabId);
      return;
    }

    if (!options?.reset && this.hibernateTimers.has(tabId)) {
      return;
    }

    this.clearHibernateTimer(tabId);
    const timer = setTimeout(() => {
      this.hibernateTimers.delete(tabId);
      this.tryHibernateTab(tabId);
    }, delayMs);
    this.hibernateTimers.set(tabId, timer);
  }

  private syncHibernationSchedules(options?: { resetTimers?: boolean }): void {
    for (const tabId of this.tabViewsByTabId.keys()) {
      this.scheduleTabHibernation(tabId, { reset: options?.resetTimers });
    }
  }

  private tryHibernateTab(tabId: string): void {
    const state = this.tabViewsByTabId.get(tabId);
    if (!state || state.headless || !state.view || state.webContents.isDestroyed()) return;

    const stage = this.deps.getPageStage();
    if (stage.isViewOnStage(state.view) || stage.isViewHibernated(state.view)) return;

    // Postpone while the agent has active work, an attached CDP session,
    // an in-flight navigation, or active audio playback.
    if (
      this.deps.hasActiveWork?.()
      || this.pageDebugger.hasPersistentAttachment(tabId)
      || state.webContents.isLoadingMainFrame()
      || state.webContents.isCurrentlyAudible()
    ) {
      this.scheduleTabHibernation(tabId, { reset: true });
      return;
    }

    this.layout.hibernateClientTab(state);
  }

  private waitForWakePaintFrame(tabId: string, wc: WebContents): Promise<void> {
    const existing = this.wakePaintPromises.get(tabId);
    if (existing) return existing;

    const promise = (async () => {
      if (wc.isDestroyed()) return;
      try {
        await Promise.race([
          wc.executeJavaScript(
            'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
            true,
          ),
          new Promise<void>((resolve) => setTimeout(resolve, WAKE_PAINT_TIMEOUT_MS)),
        ]);
      } catch {
        // Page may be mid-navigation or unloaded; fall through cleanly.
      }
    })().finally(() => {
      if (this.wakePaintPromises.get(tabId) === promise) {
        this.wakePaintPromises.delete(tabId);
      }
    });

    this.wakePaintPromises.set(tabId, promise);
    return promise;
  }

  private async wakeClientTabForUse(
    state: TabViewState,
    options?: { waitForPaint?: boolean },
  ): Promise<void> {
    if (state.headless || !state.view || state.webContents.isDestroyed()) return;

    const wasHibernated = this.layout.wakeClientTab(state);
    // Keep the tab warm while actively used; re-arm idle sleep if still in Layer 0.
    this.scheduleTabHibernation(state.tabId, { reset: true });

    if (options?.waitForPaint) {
      if (wasHibernated) {
        await this.waitForWakePaintFrame(state.tabId, state.webContents);
      } else {
        const inflight = this.wakePaintPromises.get(state.tabId);
        if (inflight) {
          await inflight;
        }
      }
    }
  }

  private async resolveViewUpdatedAt(viewName: string): Promise<number | null> {
    try {
      const view = await getViewByName(this.deps.cacheRoot, viewName);
      return view?.updated_at ?? null;
    } catch (error: unknown) {
      console.warn(`[tabs] failed to read view metadata for "${viewName}":`, error);
      return null;
    }
  }

  private buildTabSrc(type: TabDataType, target: string, tabId: string, params?: Record<string, string>): string {
    if (type === 'url') return target;

    const encodedPageId = encodeURIComponent(tabId);
    const rev = Date.now();
    const host = agentHostname(this.deps.agentId);
    let url: string;
    if (type === 'file') {
      url = `https://${host}/view/${encodeAgentFilePath(target)}?source=file&rev=${rev}&pageId=${encodedPageId}`;
    } else {
      url = `https://${host}/view/${encodeURIComponent(target)}?rev=${rev}&pageId=${encodedPageId}`;
    }
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        url += `&${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
      }
    }
    return url;
  }

  setTabViewBounds(payload: unknown): void {
    const input = payload && typeof payload === 'object' ? payload as Partial<TabViewSetBoundsPayload> : {};
    const tabId = toNonEmptyString(input.tabId);
    const state = this.tabViewsByTabId.get(tabId);
    if (!state || state.headless) {
      return;
    }

    const visible = Boolean(input.visible);
    const bounds = normalizeTabViewBounds(input.bounds);
    const baseBounds = input.baseBounds ? normalizeTabViewBounds(input.baseBounds) : null;
    this.layout.applyRendererBounds(state, bounds, visible, baseBounds);
    this.syncHibernationSchedules();
  }

  destroyTabView(tabId: string): void {
    const state = this.tabViewsByTabId.get(tabId);
    if (!state) {
      return;
    }

    this.clearHeadlessIdleTimer(tabId);
    this.clearHibernateTimer(tabId);
    this.wakePaintPromises.delete(tabId);
    this.lastFindQueryByTabId.delete(tabId);
    this.cleanupDebuggerForTab(tabId);

    const isUrlTab = this.tabById(tabId)?.type === 'url';
    this.tabViewsByTabId.delete(tabId);

    if (isUrlTab) {
      try { this.deps.webSession.flushStorageData(); } catch {}
    }

    if (state.headlessWindow) {
      if (!state.headlessWindow.isDestroyed()) {
        state.headlessWindow.destroy();
      }
      return;
    }

    if (state.view) {
      this.layout.detachClientTab(state);
    }

    if (!state.webContents.isDestroyed()) {
      const webContentsWithDestroy = state.webContents as WebContents & { destroy?: () => void };
      if (typeof webContentsWithDestroy.destroy === 'function') {
        webContentsWithDestroy.destroy();
      } else {
        state.webContents.close();
      }
    }
  }

  private trackPopupWindow(childWin: BrowserWindow): void {
    if (childWin.isDestroyed()) return;
    this.popupWindows.add(childWin);
    childWin.webContents.on('did-create-window', (grandchild) => {
      this.trackPopupWindow(grandchild);
    });
    childWin.once('closed', () => {
      this.popupWindows.delete(childWin);
      try { this.deps.webSession.flushStorageData(); } catch {}
    });
  }

  private closeAllPopupWindows(): void {
    for (const win of Array.from(this.popupWindows)) {
      this.popupWindows.delete(win);
      if (!win.isDestroyed()) {
        win.close();
      }
    }
  }

  destroyAllTabViews(): void {
    this.closeAllPopupWindows();
    const hadHeadless = Array.from(this.tabViewsByTabId.values()).some((s) => s.headless);
    const tabIds = Array.from(this.tabViewsByTabId.keys());
    for (const tabId of tabIds) {
      this.destroyTabView(tabId);
    }
    this.presenter.clear();
    if (hadHeadless) {
      this.deps.onHeadlessCountChanged?.();
    }
  }

  // --- Debugger (Chrome DevTools Protocol) ---

  private cleanupDebuggerForTab(tabId: string): void {
    this.pageDebugger.cleanupForTab(tabId);
  }

  async tabDebuggerSendById(request: {
    tabId: string;
    method: string;
    params?: unknown;
    sessionId?: string;
  }): Promise<unknown> {
    const state = this.tabViewsByTabId.get(request.tabId);
    if (state && !state.headless) {
      await this.wakeClientTabForUse(state, {
        waitForPaint: request.method === 'Page.captureScreenshot',
      });
    }
    return this.pageDebugger.send(request);
  }

  tabDebuggerSubscribeById(request: {
    tabId: string;
    subscriptionId: string;
    events: string[];
  }): void {
    const state = this.tabViewsByTabId.get(request.tabId);
    if (state && !state.headless) {
      this.layout.wakeClientTab(state);
      this.clearHibernateTimer(request.tabId);
    }
    this.pageDebugger.subscribe(request);
  }

  async tabDebuggerPollById(request: {
    subscriptionId: string;
    maxBatch?: number;
    maxWaitMs?: number;
  }): Promise<{ events: Array<{ method: string; params: unknown; sessionId?: string }>; dropped: number; closed: boolean }> {
    return this.pageDebugger.poll(request);
  }

  tabDebuggerUnsubscribeById(subscriptionId: string): void {
    this.pageDebugger.unsubscribe(subscriptionId);
  }

  tabDebuggerDetachById(tabId: string): void {
    this.pageDebugger.detach(tabId);
    this.syncHibernationSchedules();
  }

  // Brings this agent's selected client tab onto Layer 2 (above rendererView)
  // and pushes this agent's tab list to the renderer.
  activateViews(): void {
    this.layout.activateViews();
    this.syncHibernationSchedules({ resetTimers: true });
    this.pushStateToRenderer();
    this.deps.syncFocus();
  }

  // Inverse of activateViews. Moves this agent's client tabs to Layer 0
  // (behind opaque rendererView) while preserving their real viewport sizes
  // so background sessions can keep inspecting and capturing them, then
  // schedules idle hibernation for unused background tabs.
  deactivateViews(): void {
    this.layout.deactivateViews();
    this.syncHibernationSchedules({ resetTimers: true });
  }

  // Parks/restores client tabs in Layer 0 in response to zen mode.
  setAllTabsCollapsed(collapsed: boolean): void {
    this.layout.setAllTabsCollapsed(collapsed);
    this.syncHibernationSchedules({ resetTimers: collapsed });
  }

  reloadTabView(tabId: string): Promise<void> | null {
    const state = this.tabViewsByTabId.get(tabId);
    if (!state || state.webContents.isDestroyed()) {
      return null;
    }

    if (!state.headless) {
      this.layout.wakeClientTab(state);
      this.scheduleTabHibernation(tabId, { reset: true });
    }

    return this.trackNavigationLoad(state, () => {
      const tab = this.tabById(tabId);
      if (tab?.type === 'url' && tab.target) {
        const currentUrl = state.webContents.getURL();
        if (
          tab.loadError
          || !currentUrl
          || currentUrl === 'about:blank'
          || currentUrl.startsWith('chrome-error://')
        ) {
          return state.webContents.loadURL(tab.target);
        }
      }
      state.webContents.reload();
    });
  }

  toggleDevTools(tabId: string): void {
    const state = this.tabViewsByTabId.get(tabId);
    if (!state || state.webContents.isDestroyed()) {
      return;
    }
    if (!state.headless) {
      this.layout.wakeClientTab(state);
      this.scheduleTabHibernation(tabId, { reset: true });
    }
    state.webContents.toggleDevTools();
  }

  // --- Tab resolution ---

  resolveTabViewState(tabId: string): TabViewState {
    const state = this.tabViewsByTabId.get(tabId);
    if (!state) {
      throw new Error(`No open tab found for tabId "${tabId}"`);
    }

    if (state.webContents.isDestroyed()) {
      throw new Error(`Tab "${tabId}" webContents is destroyed`);
    }

    if (state.headless) {
      this.touchTab(tabId);
    }

    return state;
  }

  /** Resolve the tab view state AND wait for the page to finish loading. */
  private async resolveReadyTabViewState(tabId: string): Promise<TabViewState> {
    const state = this.resolveTabViewState(tabId);
    const wc = state.webContents;

    if (state.loadPromise) {
      await state.loadPromise;
      if (wc.isDestroyed()) {
        throw new Error(`Tab "${tabId}" webContents was destroyed while waiting for load`);
      }
    }

    if (wc.isLoading()) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          wc.removeListener('did-stop-loading', done);
          wc.removeListener('destroyed', done);
          resolve();
        };
        const timer = setTimeout(done, PAGE_JS_MAX_TIMEOUT_MS);
        wc.once('did-stop-loading', done);
        wc.once('destroyed', done);
      });

      if (wc.isDestroyed()) {
        throw new Error(`Tab "${tabId}" webContents was destroyed while waiting for load`);
      }
    }

    return state;
  }

  async waitForTabReady(tabId: string): Promise<void> {
    await this.resolveReadyTabViewState(tabId);
  }

  // --- Page-backed tab handlers ---

  async getTabsHandler(): Promise<TabData[]> {
    return this.presenter.listTabsForRuntime();
  }

  async getCurrentTabHandler(): Promise<TabData | null> {
    return this.presenter.currentTabForRuntime();
  }

  async openPageView(request: {
    pageId?: string;
    source: PageSource;
    title?: string;
    headless?: boolean;
    viewport?: PageViewportInput;
    width?: number;
    height?: number;
    closeAfterIdleMs?: PageCloseAfterIdleMs;
    params?: Record<string, string>;
    select?: boolean;
    insertAfterTabId?: string;
  }): Promise<{ pageId: string }> {
    const type: TabDataType = request.source.type === 'url'
      ? 'url'
      : request.source.type === 'file' ? 'file' : 'view';
    let target: string;
    if (type === 'url') {
      target = request.source.type === 'url' ? request.source.url : '';
      // A scheme-less URL makes loadURL reject with ERR_INVALID_URL after the
      // page is already attached and selected, leaving a zombie page that
      // occludes the previous one and hangs runPageJs/devtools. Validate up
      // front so callers get a synchronous error instead.
      let parsed: URL;
      try {
        parsed = new URL(target);
      } catch {
        const looksLikePath = target.startsWith('/') || target.startsWith('./') || target.startsWith('file/');
        const hint = looksLikePath ? ' Did you mean to pass source.type "file" instead of "url"?' : '';
        throw new Error(`openPage source url must be absolute with a scheme (got ${JSON.stringify(target)}).${hint}`);
      }
      // An unknown scheme (`view://`, `agent://`, …) parses fine but loadURL
      // rejects with ERR_UNKNOWN_URL_SCHEME asynchronously — the catch on
      // loadURL below merely logs it, so the agent sees a blank page with no
      // error. Reject up front with a hint pointing at the right field.
      const ALLOWED_URL_SCHEMES = new Set(['http:', 'https:', 'file:']);
      if (!ALLOWED_URL_SCHEMES.has(parsed.protocol)) {
        const hint = parsed.protocol === 'view:'
          ? ' Did you mean to pass source.type "view" instead of "url"?'
          : '';
        throw new Error(`openPage source url scheme "${parsed.protocol}" is not supported (got ${JSON.stringify(target)}). Use http(s): or file:.${hint}`);
      }
    } else if (type === 'file') {
      target = request.source.type === 'file' ? request.source.path : '';
    } else {
      target = request.source.type === 'view' ? request.source.name : '';
    }

    const tabId = request.pageId ?? this.generateTabId();
    const isHeadless = Boolean(request.headless);
    const shouldSelect = !isHeadless && request.select !== false;
    const viewport = isHeadless ? resolvePageViewport(normalizePageViewportInput(request)) : null;
    const now = Date.now();
    const closeAfterIdleMs = isHeadless ? resolvePageCloseAfterIdleMs(request.closeAfterIdleMs) : null;
    const expiresAt = typeof closeAfterIdleMs === 'number' ? now + closeAfterIdleMs : null;
    const viewUpdatedAt = type === 'view' ? await this.resolveViewUpdatedAt(target) : null;
    const defaultTitle = type === 'url'
      ? displayHostForTitle(target)
      : type === 'file'
        ? (path.posix.basename(target.replace(/\\/g, '/')) || 'File View')
        : 'Agent View';
    const tab: TabData = {
      id: tabId,
      tabId,
      type,
      title: request.title || defaultTitle,
      target,
      viewUpdatedAt,
      viewChanged: false,
      pinned: false,
      headless: isHeadless,
      viewport,
      selected: false,
      params: request.params ?? null,
      openedAt: now,
      lastUsedAt: isHeadless ? now : undefined,
      closeAfterIdleMs,
      expiresAt,
    };

    const src = this.buildTabSrc(type, target, tabId, request.params);

    if (isHeadless) {
      const state = this.createHeadlessWindowState(tabId, target, viewport!, { tabType: type });
      this.presenter.addTab(tab, { select: false });
      this.trackNavigationLoad(state, () => state.webContents.loadURL(src));
      this.scheduleHeadlessIdleClose(tabId);
      this.deps.onHeadlessCountChanged?.();
      return { pageId: tabId };
    }

    this.presenter.addTab(tab, { select: shouldSelect, insertAfterTabId: request.insertAfterTabId });
    if (type === 'view') {
      const kind: RecentTabEntry['kind'] = target.startsWith(SYSTEM_PREFIX)
        ? 'system'
        : target.startsWith(PLUGIN_PREFIX)
          ? 'plugin'
          : 'view';
      this.recordRecentTab({ type: 'view', title: tab.title, target, kind });
    }
    const state = this.createClientTabViewState(tabId, target, { tabType: type });
    this.layout.placeClientTab(state, shouldSelect);
    this.syncHibernationSchedules();
    this.trackNavigationLoad(state, () => state.webContents.loadURL(src));

    this.pushStateToRenderer();
    if (shouldSelect && this.layout.isShowingPages()) {
      this.deps.syncFocus();
    }
    return { pageId: tabId };
  }

  async closeTabHandler(request: { tabId: string; force?: boolean }): Promise<void> {
    const result = this.presenter.closeTab(request.tabId, { force: request.force });
    if (!result.closed) return;

    this.clearHeadlessIdleTimer(request.tabId);
    this.destroyTabView(request.tabId);

    if (result.tab?.headless) {
      this.deps.onHeadlessCountChanged?.();
      return;
    }

    if (result.wasSelected) {
      this.promoteSelectedToFront();
    }
    this.pushStateToRenderer();
  }

  async selectTabHandler(request: { tabId: string }): Promise<void> {
    if (!this.presenter.selectTab(request.tabId)) return;
    this.promoteSelectedToFront();
    this.pushStateToRenderer();
  }

  private promoteSelectedToFront(): void {
    this.layout.promoteSelectedToFront();
    this.syncHibernationSchedules();
    if (this.layout.isShowingPages()) {
      this.deps.syncFocus();
    }
  }

  async reloadTabHandler(request: { tabId: string }): Promise<void> {
    const tab = this.tabById(request.tabId);
    if (!tab) {
      throw new Error(`Page not found: ${request.tabId}`);
    }
    const viewUpdatedAt = tab.type === 'view' && tab.target
      ? await this.resolveViewUpdatedAt(tab.target)
      : undefined;
    if (!this.presenter.markTabFresh(request.tabId, { viewUpdatedAt })) {
      throw new Error(`Page not found: ${request.tabId}`);
    }
    const reloadPromise = this.reloadTabView(request.tabId);
    if (!tab.headless) {
      this.pushStateToRenderer();
    }
    if (reloadPromise) {
      await reloadPromise;
    }
    await this.resolveReadyTabViewState(request.tabId);
  }

  async captureTabById(request: { tabId: string }): Promise<{ base64: string; mimeType: 'image/png' }> {
    const state = await this.resolveReadyTabViewState(request.tabId);
    await this.wakeClientTabForUse(state, { waitForPaint: true });
    const wc = state.webContents;

    // Headless pages run in dedicated offscreen BrowserWindows and client tabs
    // always keep real non-zero viewport bounds (on Layer 2 when shown or
    // Layer 0 behind opaque rendererView when backgrounded). Neither needs
    // temporary setBounds mutations, negative-coordinate hacks, or sleeps,
    // so captures never flash, never reflow viewports, and never race with
    // concurrent captures or tab/agent switches.
    const attempts: Array<{ label: string; run: () => Promise<{ base64: string; mimeType: 'image/png' }> }> = [
      { label: 'capturePage', run: () => this.captureTabByCapturePage(wc, state.headless) },
      { label: 'Page.captureScreenshot', run: () => this.captureTabByCdp(request.tabId) },
    ];

    const failures: string[] = [];
    for (const attempt of attempts) {
      try {
        return await attempt.run();
      } catch (err) {
        failures.push(`${attempt.label} failed (${errorMessage(err)})`);
      }
    }
    throw new Error(failures.join('; '));
  }

  private async captureTabByCapturePage(
    wc: WebContents,
    isHeadlessOsr: boolean,
  ): Promise<{ base64: string; mimeType: 'image/png' }> {
    // Transient Chromium errors from capturePage: "UnknownVizError" (Viz
    // frame sink not registered yet) and "Current display surface not
    // available" (RWHV initializing). Retry on a short budget.
    const deadline = Date.now() + CAPTURE_PAGE_RETRY_BUDGET_MS;
    let lastCaptureError: unknown = null;
    while (true) {
      try {
        const image = await withTimeout(
          isHeadlessOsr
            ? wc.capturePage()
            : wc.capturePage(undefined, { stayHidden: true }),
          CAPTURE_PAGE_ATTEMPT_TIMEOUT_MS,
          'capturePage',
        );
        const png = image.toPNG();
        if (png.byteLength === 0) {
          throw new Error('capturePage returned an empty image');
        }
        return {
          base64: png.toString('base64'),
          mimeType: 'image/png',
        };
      } catch (err) {
        lastCaptureError = err;
        const msg = String(err);
        const retriable = msg.includes('UnknownVizError')
          || msg.includes('display surface')
          || msg.includes('empty image')
          || msg.includes('timed out');
        if (!retriable || Date.now() >= deadline || wc.isDestroyed()) {
          throw lastCaptureError;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
    }
  }

  private async captureTabByCdp(tabId: string): Promise<{ base64: string; mimeType: 'image/png' }> {
    const result = await withTimeout(
      this.pageDebugger.captureScreenshot(tabId),
      CAPTURE_CDP_TIMEOUT_MS,
      'Page.captureScreenshot',
    );

    if (typeof result.data !== 'string' || result.data.length === 0) {
      throw new Error('Page.captureScreenshot did not return image data');
    }

    return {
      base64: result.data,
      mimeType: 'image/png',
    };
  }

  async getTabConsoleLogsById(request: {
    tabId: string
    since?: number
    limit?: number
  }): Promise<Array<{ level: string; message: string; timestamp: number }>> {
    const state = this.resolveTabViewState(request.tabId);

    const since = typeof request.since === 'number' && Number.isFinite(request.since)
      ? request.since
      : undefined;
    const limit = typeof request.limit === 'number' && Number.isFinite(request.limit)
      ? Math.max(1, Math.floor(request.limit))
      : undefined;

    const filtered = typeof since === 'number'
      ? state.logs.filter((log) => log.timestamp > since)
      : state.logs.slice();

    if (typeof limit === 'number' && filtered.length > limit) {
      return filtered.slice(filtered.length - limit);
    }

    return filtered;
  }

  async execTabJsById(request: {
    tabId: string
    code: string
    timeoutMs?: number
  }): Promise<unknown> {
    const state = await this.resolveReadyTabViewState(request.tabId);
    await this.wakeClientTabForUse(state);
    if (typeof request.code !== 'string') {
      throw new Error('runPageJs requires code as a string');
    }

    // Syntax-probe in the main process, then send a fully expanded async
    // function to the tab. Creating Function/AsyncFunction inside the page is
    // blocked by strict CSPs such as TradingView's script-src without unsafe-eval.
    const { timeoutMs, wasDefault } = resolvePageJsTimeout(request.timeoutMs);
    const wrappedCode = buildPageExecutionCode(request.code);
    return withPageJsTimeout(state.webContents.executeJavaScript(wrappedCode, true), timeoutMs, wasDefault);
  }

  async sendInputById(request: {
    tabId: string
    type: string
    x?: number
    y?: number
    button?: string
    clickCount?: number
    deltaX?: number
    deltaY?: number
    keyCode?: string
    modifiers?: string[]
  }): Promise<void> {
    const state = await this.resolveReadyTabViewState(request.tabId);
    await this.wakeClientTabForUse(state);
    const wc = state.webContents;
    const input = normalizePageInput(request);

    if (input.type === 'click') {
      wc.sendInputEvent({
        type: 'mouseDown',
        x: input.x,
        y: input.y,
        button: input.button ?? 'left',
        clickCount: input.clickCount,
        modifiers: input.modifiers,
      });
      wc.sendInputEvent({
        type: 'mouseUp',
        x: input.x,
        y: input.y,
        button: input.button ?? 'left',
        clickCount: input.clickCount,
        modifiers: input.modifiers,
      });
      return;
    }

    if (input.type === 'mouseWheel') {
      wc.sendInputEvent({
        type: 'mouseWheel',
        x: input.x,
        y: input.y,
        deltaX: input.deltaX,
        deltaY: input.deltaY,
        modifiers: input.modifiers,
      });
      return;
    }

    if (PAGE_MOUSE_EVENT_TYPES.has(input.type)) {
      wc.sendInputEvent({
        type: input.type as 'mouseDown' | 'mouseUp' | 'mouseMove',
        x: input.x,
        y: input.y,
        button: input.button,
        clickCount: input.type === 'mouseDown' ? input.clickCount : undefined,
        modifiers: input.modifiers,
      });
      return;
    }

    if (PAGE_KEY_EVENT_TYPES.has(input.type)) {
      wc.sendInputEvent({
        type: input.type as 'keyDown' | 'keyUp' | 'char',
        keyCode: input.keyCode!,
        modifiers: input.modifiers,
      });
      return;
    }
  }

  async inspectElementById(request: {
    tabId: string
    selector: string
  }): Promise<unknown> {
    return this.execTabJsById({
      tabId: request.tabId,
      code: buildInspectElementCode(request.selector),
    });
  }

  // --- Tab state mutations ---

  markViewChanged(viewName: string): void {
    if (this.presenter.markViewChanged(viewName)) {
      this.pushStateToRenderer();
    }
  }

  togglePin(tabId: string): void {
    this.presenter.togglePin(tabId);
  }

  reorderTabs(fromIndex: number, toIndex: number): void {
    this.presenter.reorderTabs(fromIndex, toIndex);
  }

  closeCurrentTab(): void {
    const selectedTabId = this.presenter.getSelectedTabId();
    if (!selectedTabId) return;
    this.closeTabHandler({ tabId: selectedTabId });
  }

  reloadCurrentTab(): void {
    const selectedTabId = this.presenter.getSelectedTabId();
    if (!selectedTabId) return;
    this.reloadTabHandler({ tabId: selectedTabId });
  }

  /** Switch to the Nth visible tab (0-based index). */
  switchToTabByIndex(index: number): void {
    if (!this.presenter.selectVisibleTabByIndex(index)) return;
    this.promoteSelectedToFront();
    this.pushStateToRenderer();
  }

  /** Switch to the next visible tab, wrapping around. */
  nextTab(): void {
    if (!this.presenter.selectNextVisibleTab()) return;
    this.promoteSelectedToFront();
    this.pushStateToRenderer();
  }

  /** Switch to the previous visible tab, wrapping around. */
  previousTab(): void {
    if (!this.presenter.selectPreviousVisibleTab()) return;
    this.promoteSelectedToFront();
    this.pushStateToRenderer();
  }

  // --- Browser navigation, zoom, find & recent tabs ---

  private recordRecentTab(entry: {
    type: 'url' | 'view';
    title: string;
    target: string;
    kind?: 'view' | 'system' | 'plugin';
  }): void {
    if (!entry.target) return;
    const existingIdx = this.recentTabs.findIndex(
      (r) => r.type === entry.type && r.target === entry.target,
    );
    if (existingIdx >= 0) {
      this.recentTabs.splice(existingIdx, 1);
    }
    this.recentTabs.unshift({
      type: entry.type,
      title: entry.title || (entry.type === 'url' ? displayHostForTitle(entry.target) : entry.target),
      target: entry.target,
      kind: entry.kind,
      visitedAt: Date.now(),
    });
    if (this.recentTabs.length > RECENT_TABS_MAX) {
      this.recentTabs.length = RECENT_TABS_MAX;
    }
  }

  getRecentTabs(): RecentTabEntry[] {
    return this.recentTabs.map((r) => ({ ...r }));
  }

  private resolveClientUrlTab(tabId: string): { tab: TabData; state: TabViewState } | null {
    const tab = this.tabById(tabId);
    if (!tab || tab.headless || tab.type !== 'url') return null;
    const state = this.tabViewsByTabId.get(tabId);
    if (!state || state.headless || state.webContents.isDestroyed()) return null;
    return { tab, state };
  }

  async navigateTab(tabId: string, rawUrl: string): Promise<void> {
    const resolved = this.resolveClientUrlTab(tabId);
    if (!resolved) return;
    const normalized = normalizeUserUrl(rawUrl);
    if (!normalized) {
      throw new Error(`Invalid URL: ${rawUrl}`);
    }
    const { state } = resolved;
    this.layout.wakeClientTab(state);
    this.scheduleTabHibernation(tabId, { reset: true });
    this.presenter.updateTab(tabId, {
      target: normalized,
      title: displayHostForTitle(normalized),
      loadError: null,
    });
    this.pushStateToRenderer();
    await this.trackNavigationLoad(state, () => state.webContents.loadURL(normalized));
  }

  goBack(tabId: string): void {
    const resolved = this.resolveClientUrlTab(tabId);
    if (!resolved) return;
    const wc = resolved.state.webContents;
    if (!wc.navigationHistory.canGoBack()) return;
    this.layout.wakeClientTab(resolved.state);
    wc.navigationHistory.goBack();
  }

  goForward(tabId: string): void {
    const resolved = this.resolveClientUrlTab(tabId);
    if (!resolved) return;
    const wc = resolved.state.webContents;
    if (!wc.navigationHistory.canGoForward()) return;
    this.layout.wakeClientTab(resolved.state);
    wc.navigationHistory.goForward();
  }

  goBackCurrentTab(): void {
    const id = this.presenter.getSelectedTabId();
    if (id) this.goBack(id);
  }

  goForwardCurrentTab(): void {
    const id = this.presenter.getSelectedTabId();
    if (id) this.goForward(id);
  }

  stopLoading(tabId: string): void {
    const state = this.tabViewsByTabId.get(tabId);
    if (!state || state.headless || state.webContents.isDestroyed()) return;
    state.webContents.stop();
  }

  private applyZoomStep(tabId: string, direction: 1 | -1 | 0): void {
    const resolved = this.resolveClientUrlTab(tabId);
    if (!resolved) return;
    const wc = resolved.state.webContents;
    if (direction === 0) {
      wc.setZoomFactor(1);
    } else {
      const current = wc.getZoomFactor();
      let next = current;
      if (direction > 0) {
        next = ZOOM_STEPS.find((z) => z > current + 0.01) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
      } else {
        for (let i = ZOOM_STEPS.length - 1; i >= 0; i--) {
          if (ZOOM_STEPS[i] < current - 0.01) {
            next = ZOOM_STEPS[i];
            break;
          }
        }
      }
      wc.setZoomFactor(next);
    }
    this.pushStateToRenderer();
  }

  zoomIn(tabId: string): void { this.applyZoomStep(tabId, 1); }
  zoomOut(tabId: string): void { this.applyZoomStep(tabId, -1); }
  zoomReset(tabId: string): void { this.applyZoomStep(tabId, 0); }

  zoomCurrentTab(direction: 1 | -1 | 0): void {
    const id = this.presenter.getSelectedTabId();
    if (id) this.applyZoomStep(id, direction);
  }

  findInPage(
    tabId: string,
    text: string,
    options?: { forward?: boolean; findNext?: boolean },
  ): void {
    const resolved = this.resolveClientUrlTab(tabId);
    if (!resolved) return;
    const wc = resolved.state.webContents;
    const query = text ?? '';
    if (!query) {
      this.lastFindQueryByTabId.delete(tabId);
      wc.stopFindInPage('clearSelection');
      this.deps.sendToRenderer(Channels.tabs.viewEvent, {
        tabId,
        type: 'found-in-page',
        activeMatchOrdinal: 0,
        matches: 0,
        finalUpdate: true,
      });
      return;
    }
    // Electron's `findNext` maps directly to Blink's `new_session`:
    //   true  = begin a new find session (initial search / query change)
    //   false = step forward/backward within the active find session
    const isNewSession = !options?.findNext || this.lastFindQueryByTabId.get(tabId) !== query;
    this.lastFindQueryByTabId.set(tabId, query);
    wc.findInPage(query, {
      forward: options?.forward ?? true,
      findNext: isNewSession,
    });
  }

  stopFindInPage(tabId: string): void {
    this.lastFindQueryByTabId.delete(tabId);
    const resolved = this.resolveClientUrlTab(tabId);
    if (!resolved) return;
    resolved.state.webContents.stopFindInPage('clearSelection');
  }

  async duplicateTab(tabId: string): Promise<void> {
    const tab = this.tabById(tabId);
    if (!tab || tab.headless || !tab.target) return;
    const source: PageSource = tab.type === 'url'
      ? { type: 'url', url: tab.target }
      : tab.type === 'file'
        ? { type: 'file', path: tab.target, ...(tab.params ? { params: tab.params } : {}) }
        : { type: 'view', name: tab.target, ...(tab.params ? { params: tab.params } : {}) };
    await this.openPageView({
      source,
      title: tab.title,
      select: true,
      insertAfterTabId: tabId,
    });
  }

  // --- Browser data clearing (per-site & per-agent) ---

  async confirmAndClearSiteData(tabId: string, site: ClearableSite): Promise<boolean> {
    const ownerWindow = this.deps.getMainWindow();
    const msgOptions: Electron.MessageBoxOptions = {
      type: 'warning',
      title: 'Clear Site Data',
      message: `Clear site data for ${site.host}?`,
      detail: 'This will sign you out and remove cookies, local storage, and cached data for this site in this agent. Other sites and other agents will not be affected.',
      buttons: ['Cancel', 'Clear Site Data'],
      defaultId: 0,
      cancelId: 0,
    };
    try {
      const { response } = ownerWindow && !ownerWindow.isDestroyed()
        ? await dialog.showMessageBox(ownerWindow, msgOptions)
        : await dialog.showMessageBox(msgOptions);
      if (response !== 1) return false;

      await clearSiteBrowserData(this.deps.webSession, site.origin);

      const tabsToReload = new Set<string>();
      if (this.resolveClientUrlTab(tabId)) tabsToReload.add(tabId);
      for (const tab of this.presenter.getState().tabs) {
        if (tab.headless || tab.type !== 'url') continue;
        const tabState = this.tabViewsByTabId.get(tab.id);
        if (!tabState || tabState.webContents.isDestroyed()) continue;
        const tabSite = parseClearableSite(tabState.webContents.getURL()) ?? parseClearableSite(tab.target ?? '');
        if (tabSite?.origin === site.origin) {
          tabsToReload.add(tab.id);
        }
      }
      for (const id of tabsToReload) {
        void this.reloadTabHandler({ tabId: id }).catch(() => {});
      }
      return true;
    } finally {
      this.deps.syncFocus();
    }
  }

  async confirmAndClearAgentBrowserData(): Promise<boolean> {
    const ownerWindow = this.deps.getMainWindow();
    const agentName = path.basename(this.deps.agentId) || 'this agent';
    const msgOptions: Electron.MessageBoxOptions = {
      type: 'warning',
      title: 'Clear Browser Data',
      message: `Clear all browser data for "${agentName}"?`,
      detail: 'This will sign you out of all websites and remove cookies, local storage, and cached data for this agent. Other agents will not be affected.',
      buttons: ['Cancel', 'Clear Browser Data'],
      defaultId: 0,
      cancelId: 0,
    };
    try {
      const { response } = ownerWindow && !ownerWindow.isDestroyed()
        ? await dialog.showMessageBox(ownerWindow, msgOptions)
        : await dialog.showMessageBox(msgOptions);
      if (response !== 1) return false;

      this.closeAllPopupWindows();
      await clearAgentBrowserData(this.deps.webSession);

      for (const tab of this.presenter.getState().tabs) {
        if (tab.headless || tab.type !== 'url') continue;
        void this.reloadTabHandler({ tabId: tab.id }).catch(() => {});
      }
      return true;
    } finally {
      this.deps.syncFocus();
    }
  }

  // --- Context menus ---

  showNativeBrowserMenu(
    event: IpcMainInvokeEvent,
    payload: unknown,
  ): Promise<BrowserMenuAction> {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender) ?? this.deps.getMainWindow();
    if (!ownerWindow || ownerWindow.isDestroyed()) {
      return Promise.resolve(null);
    }

    const { x, y, tabId } = normalizeTabContextMenuPayload(payload);
    if (!tabId) return Promise.resolve(null);
    const resolved = this.resolveClientUrlTab(tabId);
    if (!resolved) return Promise.resolve(null);

    const zoomPct = Math.round(resolved.state.webContents.getZoomFactor() * 100);
    const siteTarget = parseClearableSite(resolved.state.webContents.getURL())
      ?? parseClearableSite(resolved.tab.target ?? '');
    let selectedAction: BrowserMenuAction = null;

    const template: MenuItemConstructorOptions[] = [
      {
        label: 'Zoom In',
        click: () => {
          selectedAction = 'zoom-in';
          this.zoomIn(tabId);
        },
      },
      {
        label: 'Zoom Out',
        click: () => {
          selectedAction = 'zoom-out';
          this.zoomOut(tabId);
        },
      },
      {
        label: zoomPct === 100 ? 'Actual Size (100%)' : `Reset Zoom (${zoomPct}%)`,
        enabled: zoomPct !== 100,
        click: () => {
          selectedAction = 'zoom-reset';
          this.zoomReset(tabId);
        },
      },
      { type: 'separator' },
      {
        label: 'Find in Page',
        click: () => {
          selectedAction = 'find-in-page';
          this.deps.handleAction?.('find-in-page');
        },
      },
      {
        label: 'Toggle DevTools',
        click: () => {
          selectedAction = 'toggle-devtools';
          this.toggleDevTools(tabId);
        },
      },
      { type: 'separator' },
      ...(siteTarget ? [{
        label: `Clear Site Data (${siteTarget.host})…`,
        click: () => {
          selectedAction = 'clear-site-data';
          void this.confirmAndClearSiteData(tabId, siteTarget).catch((err) => {
            console.error('[tabs] clearSiteData failed:', err);
          });
        },
      }] : []),
      {
        label: 'Clear Agent Browser Data…',
        click: () => {
          selectedAction = 'clear-browser-data';
          void this.confirmAndClearAgentBrowserData().catch((err) => {
            console.error('[tabs] clearAgentBrowserData failed:', err);
          });
        },
      },
    ];

    const menu = Menu.buildFromTemplate(template);
    return new Promise<BrowserMenuAction>((resolve) => {
      try {
        menu.popup({
          window: ownerWindow,
          x,
          y,
          callback: () => resolve(selectedAction),
        });
      } catch {
        resolve(null);
      }
    });
  }

  showNativeTabContextMenu(
    event: IpcMainInvokeEvent,
    payload: unknown,
  ): Promise<TabContextMenuAction> {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender) ?? this.deps.getMainWindow();
    if (!ownerWindow || ownerWindow.isDestroyed()) {
      return Promise.resolve(null);
    }

    const { x, y, tabId } = normalizeTabContextMenuPayload(payload);
    const tab = tabId ? this.tabById(tabId) : undefined;
    const pinned = tab?.pinned ?? false;
    const viewChanged = tab?.viewChanged ?? false;
    const isUrlTab = tab?.type === 'url';
    let selectedAction: TabContextMenuAction = null;

    const template: MenuItemConstructorOptions[] = [];

    if (isUrlTab && tabId) {
      const resolved = this.resolveClientUrlTab(tabId);
      const wc = resolved?.state.webContents;
      const canBack = Boolean(wc && wc.navigationHistory.canGoBack());
      const canFwd = Boolean(wc && wc.navigationHistory.canGoForward());
      template.push(
        {
          label: 'Back',
          enabled: canBack,
          click: () => {
            selectedAction = 'back';
            this.goBack(tabId);
          },
        },
        {
          label: 'Forward',
          enabled: canFwd,
          click: () => {
            selectedAction = 'forward';
            this.goForward(tabId);
          },
        },
        {
          label: 'Reload',
          click: () => {
            selectedAction = 'reload';
            void this.reloadTabHandler({ tabId });
          },
        },
        { type: 'separator' },
        {
          label: 'Copy URL',
          enabled: Boolean(tab.target),
          click: () => {
            selectedAction = 'copy-url';
            if (tab.target) clipboard.writeText(tab.target);
          },
        },
        {
          label: 'Open in Default Browser',
          enabled: Boolean(tab.target),
          click: () => {
            selectedAction = 'open-external';
            if (tab.target) void shell.openExternal(tab.target).catch(() => {});
          },
        },
        {
          label: 'Duplicate Tab',
          click: () => {
            selectedAction = 'duplicate-tab';
            void this.duplicateTab(tabId).catch(() => {});
          },
        },
        { type: 'separator' },
      );
    } else if (viewChanged && tabId) {
      template.push({
        label: 'Reload',
        click: () => {
          selectedAction = 'reload';
          void this.reloadTabHandler({ tabId });
        },
      });
    }

    template.push({
      label: pinned ? 'Unpin Tab' : 'Pin Tab',
      click: () => {
        selectedAction = 'toggle-pin';
        if (tabId) this.togglePin(tabId);
      },
    });

    if (tabId) {
      template.push({
        label: 'Toggle DevTools',
        click: () => {
          selectedAction = 'toggle-devtools';
          this.toggleDevTools(tabId);
        },
      });
    }

    const menu = Menu.buildFromTemplate(template);
    return new Promise<TabContextMenuAction>((resolve) => {
      try {
        menu.popup({
          window: ownerWindow,
          x,
          y,
          callback: () => resolve(selectedAction),
        });
      } catch {
        resolve(null);
      }
    });
  }
}
