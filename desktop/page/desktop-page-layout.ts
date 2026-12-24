import type { BaseWindow, Rectangle, WebContents } from 'electron';
import type { DesktopPageStage } from './desktop-page-stage.js';
import type { TabData, TabViewState } from './desktop-page-types.js';

export { FALLBACK_VIEW_HEIGHT, FALLBACK_VIEW_WIDTH } from './desktop-page-stage.js';

interface DesktopPageLayoutDeps {
  getMainWindow: () => BaseWindow | null;
  getStage: () => DesktopPageStage;
  getSelectedTabId: () => string | null;
  getTabById: (tabId: string) => TabData | undefined;
  getTabViewState: (tabId: string) => TabViewState | undefined;
  listTabViewStates: () => Iterable<TabViewState>;
  /** Height in CSS pixels of the browser toolbar shown above URL tabs (0 when hidden). */
  getBrowserBarHeight: () => number;
}

/**
 * Per-agent client-tab placement policy backed by the shared window-level
 * DesktopPageStage.
 *
 * Only client tabs (`state.view !== null`) participate in layout. Headless
 * pages live in their own offscreen BrowserWindows and never touch mainWindow.
 */
export class DesktopPageLayout {
  private readonly deps: DesktopPageLayoutDeps;
  // Per-agent remembered base tab-area bounds (excluding per-tab chrome such
  // as the URL browser bar) so switching between agents or between view and
  // URL tabs places the incoming WebContentsView at its exact final bounds on
  // frame 0 with zero vertical jump.
  private baseTabAreaBounds: Rectangle | null = null;
  // True while zen mode hides the tab area. Placement paths keep every tab
  // parked in Layer 0 (behind rendererView) at real non-zero bounds.
  private collapsed = false;
  // True only for the agent currently displayed in mainWindow.
  private isActive = false;

  constructor(deps: DesktopPageLayoutDeps) {
    this.deps = deps;
  }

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
    const mainWindow = this.deps.getMainWindow();
    const stage = this.deps.getStage();
    const children = mainWindow && !mainWindow.isDestroyed() ? mainWindow.contentView.children : [];
    const rendererZIndex = stage.getRendererZIndex();
    const selectedTabId = this.deps.getSelectedTabId();

    const tabs = Array.from(this.deps.listTabViewStates()).map((state) => {
      if (state.headless || !state.view) {
        const [w, h] = state.headlessWindow && !state.headlessWindow.isDestroyed()
          ? state.headlessWindow.getContentSize()
          : [0, 0];
        return {
          tabId: state.tabId,
          viewName: state.viewName,
          headless: true,
          bounds: { x: 0, y: 0, width: w, height: h },
          zIndex: -1,
          visible: false,
          isSelected: false,
          onStage: false,
          hibernated: false,
        };
      }

      const zIndex = children.indexOf(state.view);
      return {
        tabId: state.tabId,
        viewName: state.viewName,
        headless: false,
        bounds: state.view.getBounds(),
        zIndex,
        visible: state.view.getVisible(),
        isSelected: state.tabId === selectedTabId,
        onStage: zIndex >= 0 && rendererZIndex >= 0 && zIndex > rendererZIndex,
        hibernated: stage.isViewHibernated(state.view),
      };
    });

    return {
      selectedTabId,
      selectedBounds: this.getSelectedBounds(),
      rendererZIndex,
      totalChildren: children.length,
      tabs,
    };
  }

  getBoundsForTab(tabId: string | null): Rectangle | null {
    const base = this.baseTabAreaBounds
      ? { ...this.baseTabAreaBounds }
      : this.deps.getStage().getTabAreaBounds();
    if (!base) return null;

    const tab = tabId ? this.deps.getTabById(tabId) : undefined;
    if (tab?.type === 'url') {
      const barH = this.deps.getBrowserBarHeight();
      if (barH > 0) {
        return {
          x: base.x,
          y: base.y + barH,
          width: base.width,
          height: Math.max(1, base.height - barH),
        };
      }
    }
    return base;
  }

  getSelectedBounds(): Rectangle | null {
    return this.getBoundsForTab(this.deps.getSelectedTabId());
  }

  /** Whether the selected page is drawn at all — false for an inactive agent
   *  and while zen mode has parked every page behind rendererView. */
  isShowingPages(): boolean {
    return this.isActive && !this.collapsed;
  }

  isAgentActive(): boolean {
    return this.isActive;
  }

  hibernateClientTab(state: TabViewState): boolean {
    if (state.headless || !state.view) return false;
    return this.deps.getStage().hibernateView(state.view);
  }

  wakeClientTab(state: TabViewState): boolean {
    if (state.headless || !state.view) return false;
    return this.deps.getStage().wakeView(state.view);
  }

  isUndoingAttachFocus(contents: WebContents): boolean {
    return this.deps.getStage().isUndoingAttachFocus(contents);
  }

  /** Place a newly opened or newly selected client tab according to current agent/zen state. */
  placeClientTab(state: TabViewState, shouldSelect: boolean): void {
    if (state.headless || !state.view) return;
    const stage = this.deps.getStage();
    const targetBounds = this.getBoundsForTab(state.tabId);

    if (shouldSelect && this.isShowingPages()) {
      stage.showOnStage(state.view, targetBounds, {
        allowReplacingOwnPageFocus: true,
        isSameAgentPage: (wc) => this.isOwnPage(wc),
      });
    } else {
      stage.parkInBackground(state.view, targetBounds);
    }
  }

  /** Handle a renderer-reported bounds sync for a client tab. */
  applyRendererBounds(
    state: TabViewState,
    bounds: Rectangle,
    visible: boolean,
    baseBounds?: Rectangle | null,
  ): void {
    if (state.headless || !state.view) return;
    const stage = this.deps.getStage();

    // Ignore stale bounds updates from an inactive agent.
    if (!this.isActive) return;

    // Only the currently selected client tab governs the on-stage viewport.
    // Non-selected tabs stay parked in Layer 0 at their real viewport size
    // (never collapsed to 0x0 and never allowed to hijack Layer 2 via a stale
    // visible:true IPC frame).
    if (state.tabId !== this.deps.getSelectedTabId()) {
      stage.parkInBackground(state.view);
      return;
    }

    if (this.collapsed) {
      stage.parkInBackground(state.view);
      return;
    }

    if (visible && bounds.width > 0 && bounds.height > 0) {
      const nextBase = baseBounds && baseBounds.width > 0 && baseBounds.height > 0
        ? { ...baseBounds }
        : this.deriveBaseBounds(state.tabId, bounds);
      this.baseTabAreaBounds = nextBase;
      stage.setTabAreaBounds(nextBase);
      stage.showOnStage(state.view, bounds, {
        allowReplacingOwnPageFocus: true,
        isSameAgentPage: (wc) => this.isOwnPage(wc),
      });
    } else {
      // Selected tab area is hidden or squeezed below minimum width (e.g. wide
      // sidebar drag): park behind rendererView without collapsing viewport to 0x0.
      stage.parkInBackground(state.view);
    }
  }

  private deriveBaseBounds(tabId: string, bounds: Rectangle): Rectangle {
    const tab = this.deps.getTabById(tabId);
    if (tab?.type === 'url') {
      const barH = this.deps.getBrowserBarHeight();
      if (barH > 0) {
        return {
          x: bounds.x,
          y: Math.max(0, bounds.y - barH),
          width: bounds.width,
          height: bounds.height + barH,
        };
      }
    }
    return { ...bounds };
  }

  promoteSelectedToFront(): void {
    const stage = this.deps.getStage();
    if (!this.isShowingPages()) {
      if (this.isActive) {
        stage.clearStage();
      }
      return;
    }

    const selectedTabId = this.deps.getSelectedTabId();
    if (!selectedTabId) {
      stage.clearStage();
      return;
    }

    const state = this.deps.getTabViewState(selectedTabId);
    if (!state || state.headless || !state.view) {
      stage.clearStage();
      return;
    }

    stage.showOnStage(state.view, this.getSelectedBounds(), {
      allowReplacingOwnPageFocus: true,
      isSameAgentPage: (wc) => this.isOwnPage(wc),
    });
  }

  activateViews(): void {
    this.isActive = true;
    this.promoteSelectedToFront();
  }

  deactivateViews(): void {
    this.isActive = false;
    const stage = this.deps.getStage();
    for (const state of this.deps.listTabViewStates()) {
      if (!state.headless && state.view) {
        stage.parkInBackground(state.view);
      }
    }
  }

  setAllTabsCollapsed(collapsed: boolean): void {
    this.collapsed = collapsed;
    if (collapsed) {
      if (this.isActive) {
        this.deps.getStage().clearStage();
      } else {
        const stage = this.deps.getStage();
        for (const state of this.deps.listTabViewStates()) {
          if (!state.headless && state.view) {
            stage.parkInBackground(state.view);
          }
        }
      }
    } else if (this.isActive) {
      this.promoteSelectedToFront();
    }
  }

  detachClientTab(state: TabViewState): void {
    if (state.view) {
      this.deps.getStage().detachView(state.view);
    }
  }

  private isOwnPage(contents: WebContents): boolean {
    for (const state of this.deps.listTabViewStates()) {
      if (state.webContents === contents) return true;
    }
    return false;
  }
}
