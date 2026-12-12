import { webContents } from 'electron';
import type { BaseWindow, Rectangle, View, WebContents, WebContentsView } from 'electron';

export const FALLBACK_VIEW_WIDTH = 1280;
export const FALLBACK_VIEW_HEIGHT = 720;

// How long after attaching / finishing initial load of an on-stage view we keep
// handing focus back to whoever held it (unless the user clicks into the view
// or FocusManager intentionally focuses it).
const ATTACH_FOCUS_GRACE_MS = 250;
// Safety cap so a page with a never-ending load (e.g. streaming document)
// cannot stay guarded indefinitely once on stage.
const ATTACH_FOCUS_MAX_MS = 2500;
// Window during which an asynchronous wc.focus() call (2-5ms roundtrip on
// macOS) is treated as in-flight so overlay blur handlers don't race it.
const RESTORE_FOCUS_WINDOW_MS = 150;

export interface DesktopPageStageDeps {
  getMainWindow: () => BaseWindow | null;
  getRendererView: () => WebContentsView | null;
  getOverlayViews?: () => ReadonlyArray<WebContentsView>;
  /** Visible interactive overlay (e.g. command palette or confirmation dialog)
   *  that owns keyboard focus whenever shown. */
  getKeyboardOverlay?: () => WebContents | null;
  syncFocus?: () => void;
}

interface InitialFocusGuard {
  previousFocus: WebContents;
  allowReplacingOwnPageFocus: boolean;
  isSameAgentPage?: (wc: WebContents) => boolean;
  disarm: () => void;
}

/**
 * Window-level owner of `mainWindow.contentView.children` z-order for all
 * client tab WebContentsViews across every agent.
 *
 * Enforces a strict 4-layer stack inside the single main BaseWindow:
 *   Layer 0 (below rendererView): all background client tabs (non-selected tabs
 *     of the active agent, all tabs of inactive agents, all tabs in zen mode),
 *     kept at real non-zero viewport bounds so they never collapse to 0x0,
 *     never reflow on switch, keep compositing, and can be captured directly
 *     without flashing (the opaque full-window rendererView occludes them).
 *   Layer 1: rendererView (full window, opaque app chrome).
 *   Layer 2 (above rendererView, below overlays): at most ONE on-screen client
 *     tab — the active agent's currently selected tab when not in zen mode.
 *   Layer 3 (topmost): overlay views (command palette, confirmation, cursor).
 *
 * Headless pages never enter this stage — they run in dedicated offscreen
 * BrowserWindows completely isolated from mainWindow.
 */
export class DesktopPageStage {
  private readonly deps: DesktopPageStageDeps;
  private tabAreaBounds: Rectangle | null = null;
  private activeView: WebContentsView | null = null;
  private pendingStageView: WebContentsView | null = null;

  private readonly managedViews = new Map<WebContents, WebContentsView>();
  private readonly observedNonTabViews = new WeakSet<WebContents>();
  private readonly hibernatedViews = new WeakSet<WebContentsView>();
  private readonly initialFocusGuards = new Map<WebContents, InitialFocusGuard>();

  private lastLegitimateFocus: WebContents | null = null;
  private restoringFocusTarget: WebContents | null = null;
  private restoringFocusTimer: NodeJS.Timeout | null = null;

  constructor(deps: DesktopPageStageDeps) {
    this.deps = deps;
  }

  getTabAreaBounds(): Rectangle | null {
    return this.tabAreaBounds ? { ...this.tabAreaBounds } : null;
  }

  getActiveView(): WebContentsView | null {
    if (this.activeView && this.activeView.webContents.isDestroyed()) {
      this.activeView = null;
    }
    return this.activeView;
  }

  getRendererZIndex(): number {
    const mainWindow = this.deps.getMainWindow();
    const rendererView = this.deps.getRendererView();
    if (!mainWindow || mainWindow.isDestroyed() || !rendererView) return -1;
    return mainWindow.contentView.children.indexOf(rendererView);
  }

  isViewOnStage(view: WebContentsView): boolean {
    const mainWindow = this.deps.getMainWindow();
    const rendererView = this.deps.getRendererView();
    if (!mainWindow || mainWindow.isDestroyed() || !rendererView) return false;
    const children = mainWindow.contentView.children;
    const viewIdx = children.indexOf(view);
    const rendererIdx = children.indexOf(rendererView);
    return viewIdx >= 0 && rendererIdx >= 0 && viewIdx > rendererIdx;
  }

  isViewHibernated(view: WebContentsView): boolean {
    return this.hibernatedViews.has(view);
  }

  /**
   * Put a Layer 0 background client tab into low-power hibernation without
   * altering its real viewport bounds (zero 0x0 collapse, zero resize reflow,
   * scroll position preserved). Stops rAF compositing (0 fps) and enables
   * Chromium background timer/process throttling until woken on demand.
   */
  hibernateView(view: WebContentsView): boolean {
    if (view.webContents.isDestroyed()) return false;
    if (this.activeView === view || this.pendingStageView === view) return false;
    if (this.isViewOnStage(view)) return false;
    if (this.hibernatedViews.has(view)) return false;
    if (view.webContents.isLoadingMainFrame() || view.webContents.isCurrentlyAudible()) return false;

    this.hibernatedViews.add(view);
    view.webContents.setBackgroundThrottling(true);
    view.setVisible(false);
    return true;
  }

  /**
   * Wake a hibernated client tab in place (staying in Layer 0 if backgrounded,
   * so waking never flashes over the active UI or changes viewport bounds).
   * Returns true if the view transitioned from hibernated -> awake.
   */
  wakeView(view: WebContentsView): boolean {
    if (view.webContents.isDestroyed()) return false;
    const wasHibernated = this.hibernatedViews.delete(view) || !view.getVisible();
    if (!wasHibernated) return false;

    view.webContents.setBackgroundThrottling(false);
    view.setVisible(true);
    return true;
  }

  /**
   * True when a focus event on `contents` is an illegitimate Chromium focus
   * steal (either the view is parked in Layer 0 behind rendererView, or it is a
   * newly attached Layer 2 view still inside its initial-load focus guard).
   */
  isUndoingAttachFocus(contents: WebContents): boolean {
    if (this.initialFocusGuards.has(contents)) return true;
    const view = this.managedViews.get(contents);
    return !!view && !this.isViewOnStage(view);
  }

  /**
   * True while an asynchronous focus restoration to `contents` is in flight
   * after a background/newly-attached tab stole native focus, or while a Layer 0
   * / guarded tab currently holds stolen focus. Overlay blur handlers check
   * this so a 2-5ms macOS focus roundtrip never dismisses an open palette or
   * confirmation dialog.
   */
  isRestoringFocusTo(contents: WebContents): boolean {
    if (this.restoringFocusTarget === contents) return true;
    const focused = webContents.getFocusedWebContents();
    if (focused && focused !== contents && this.isUndoingAttachFocus(focused)) {
      return true;
    }
    return false;
  }

  /**
   * Called by FocusManager immediately before intentionally focusing an
   * on-stage page so an active initial-load guard never fights explicit user
   * navigation (clicking a tab, picking a view in the palette, etc.).
   */
  allowFocusOnStage(contents: WebContents): void {
    const guard = this.initialFocusGuards.get(contents);
    if (guard) {
      guard.disarm();
    }
  }

  defaultContentBounds(): Rectangle {
    const mainWindow = this.deps.getMainWindow();
    const [w, h] = mainWindow && !mainWindow.isDestroyed()
      ? mainWindow.getContentSize()
      : [FALLBACK_VIEW_WIDTH, FALLBACK_VIEW_HEIGHT];
    return {
      x: 0,
      y: 0,
      width: w > 0 ? w : FALLBACK_VIEW_WIDTH,
      height: h > 0 ? h : FALLBACK_VIEW_HEIGHT,
    };
  }

  /** Fallback viewport for a background tab when no tab area has been measured yet. */
  defaultBackgroundBounds(): Rectangle {
    return this.clampBackgroundBounds(this.tabAreaBounds ?? this.defaultContentBounds());
  }

  /**
   * Update the shared last-known visible tab area rect (reported by the
   * renderer for the active agent's selected tab). If a tab was waiting for
   * the first measured bounds on launch, promote it onto the stage now.
   */
  setTabAreaBounds(bounds: Rectangle): boolean {
    if (bounds.width <= 0 || bounds.height <= 0) return false;
    const changed =
      !this.tabAreaBounds ||
      this.tabAreaBounds.x !== bounds.x ||
      this.tabAreaBounds.y !== bounds.y ||
      this.tabAreaBounds.width !== bounds.width ||
      this.tabAreaBounds.height !== bounds.height;
    this.tabAreaBounds = { ...bounds };

    const active = this.getActiveView();
    if (active) {
      active.setBounds(bounds);
      active.setVisible(true);
    }

    if (this.pendingStageView) {
      const pending = this.pendingStageView;
      this.pendingStageView = null;
      if (!pending.webContents.isDestroyed()) {
        this.showOnStage(pending, bounds);
      }
    }

    return changed;
  }

  /**
   * Place a client tab strictly behind rendererView (Layer 0) at real non-zero
   * viewport bounds. Used for non-selected tabs, inactive agents' tabs, and
   * tabs hidden during zen mode.
   */
  parkInBackground(view: WebContentsView, preferredBounds?: Rectangle | null): void {
    const mainWindow = this.deps.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed() || view.webContents.isDestroyed()) return;

    this.observeKnownViews();
    const previousFocus = this.snapshotCurrentLegitimateFocus(view.webContents);
    this.ensureManagedViewObserved(view);

    // Clear any on-stage initial guard; Layer 0's persistent shield handles it.
    this.initialFocusGuards.get(view.webContents)?.disarm();

    if (this.activeView === view) {
      this.activeView = null;
    }
    if (this.pendingStageView === view) {
      this.pendingStageView = null;
    }

    const current = view.getBounds();
    const targetBounds = this.clampBackgroundBounds(
      preferredBounds && preferredBounds.width > 0 && preferredBounds.height > 0
        ? preferredBounds
        : current.width > 0 && current.height > 0
          ? current
          : this.defaultBackgroundBounds(),
    );

    const alreadyAttached = mainWindow.contentView.children.includes(view);
    const wasHibernatedInLayer0 = alreadyAttached && this.hibernatedViews.has(view) && !this.isViewOnStage(view);
    view.setBounds(targetBounds);
    if (!wasHibernatedInLayer0) {
      this.hibernatedViews.delete(view);
      view.webContents.setBackgroundThrottling(false);
      view.setVisible(true);
    }

    if (!alreadyAttached) {
      try {
        mainWindow.contentView.addChildView(view, 0);
      } catch {
        // defensive: Electron may still consider it a child
      }
      if (webContents.getFocusedWebContents() === view.webContents) {
        this.restoreFocusAfterSteal(view.webContents, previousFocus);
      }
    } else {
      this.moveToBackground(mainWindow, view);
    }
  }

  /**
   * Place a client tab onto Layer 2 (strictly above rendererView, strictly
   * below overlays) and demote any previously staged view to Layer 0.
   *
   * On initial startup before the renderer has reported any tabAreaBounds, the
   * view waits in Layer 0 (`pendingStageView`) until the first bounds report
   * arrives so it never covers the chrome at full-window bounds.
   */
  showOnStage(
    view: WebContentsView,
    preferredBounds?: Rectangle | null,
    options?: { allowReplacingOwnPageFocus?: boolean; isSameAgentPage?: (wc: WebContents) => boolean },
  ): void {
    const mainWindow = this.deps.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed() || view.webContents.isDestroyed()) return;

    const bounds = preferredBounds && preferredBounds.width > 0 && preferredBounds.height > 0
      ? preferredBounds
      : this.tabAreaBounds;

    if (!bounds) {
      // Very first tab before renderer has measured the tab area: park behind
      // rendererView at full window size so it loads without covering chrome,
      // and promote automatically when setTabAreaBounds arrives.
      this.parkInBackground(view, this.defaultContentBounds());
      this.pendingStageView = view;
      return;
    }

    this.observeKnownViews();
    const previousFocus = this.snapshotCurrentLegitimateFocus(view.webContents);
    this.ensureManagedViewObserved(view);

    this.pendingStageView = null;

    const previousActive = this.getActiveView();
    const alreadyAttached = mainWindow.contentView.children.includes(view);

    if (!alreadyAttached || view.webContents.isLoadingMainFrame()) {
      this.armInitialFocusGuard(
        view,
        previousFocus,
        Boolean(options?.allowReplacingOwnPageFocus),
        options?.isSameAgentPage,
      );
    }

    this.hibernatedViews.delete(view);
    view.webContents.setBackgroundThrottling(false);
    view.setBounds(bounds);
    view.setVisible(true);

    const stageInsertIndex = this.computeStageInsertIndex(mainWindow, alreadyAttached ? view : null);
    if (!alreadyAttached) {
      try {
        mainWindow.contentView.addChildView(view, stageInsertIndex);
      } catch {
        // defensive: Electron may still consider it a child
      }
      if (this.initialFocusGuards.has(view.webContents) && webContents.getFocusedWebContents() === view.webContents) {
        this.restoreFocusAfterSteal(view.webContents, previousFocus);
      }
    } else {
      this.moveToStage(mainWindow, view);
    }

    this.activeView = view;

    // Demote any previous on-stage tab to Layer 0 AFTER promoting the new tab
    // so there is never an intermediate blank frame between tabs.
    if (previousActive && previousActive !== view && !previousActive.webContents.isDestroyed()) {
      this.moveToBackground(mainWindow, previousActive);
    }

    // Defensive sweep: ensure no stray non-overlay tab view sits above rendererView.
    this.demoteStrayViewsAboveRenderer(mainWindow, view);
  }

  /** Demote whatever tab is currently on Layer 2 back to Layer 0 (zen mode, empty agent). */
  clearStage(): void {
    const mainWindow = this.deps.getMainWindow();
    const active = this.getActiveView();
    this.activeView = null;
    this.pendingStageView = null;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (active && !active.webContents.isDestroyed()) {
      this.moveToBackground(mainWindow, active);
    }
    this.demoteStrayViewsAboveRenderer(mainWindow, null);
  }

  /** Remove a destroyed/closed tab view from mainWindow. */
  detachView(view: WebContentsView): void {
    const wc = view.webContents;
    this.managedViews.delete(wc);
    this.hibernatedViews.delete(view);
    this.initialFocusGuards.get(wc)?.disarm();
    if (this.lastLegitimateFocus === wc) {
      this.lastLegitimateFocus = null;
    }
    if (this.restoringFocusTarget === wc) {
      this.clearRestoringFocus();
    }
    if (this.activeView === view) {
      this.activeView = null;
    }
    if (this.pendingStageView === view) {
      this.pendingStageView = null;
    }
    const mainWindow = this.deps.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      mainWindow.contentView.removeChildView(view);
    } catch {
      // Ignore if already detached.
    }
  }

  /**
   * Called on mainWindow resize: keep Layer 0 background views within the new
   * window content bounds so they can never extend past rendererView. Skips
   * when content size is 0x0 (e.g. minimized window on Windows) so viewports
   * are never collapsed to zero.
   */
  reclampBackgroundViews(): void {
    const mainWindow = this.deps.getMainWindow();
    const rendererView = this.deps.getRendererView();
    if (!mainWindow || mainWindow.isDestroyed() || !rendererView) return;

    const [winW, winH] = mainWindow.getContentSize();
    if (winW <= 0 || winH <= 0) return;

    const children = mainWindow.contentView.children;
    const rendererIdx = children.indexOf(rendererView);
    if (rendererIdx <= 0) return;

    for (let i = 0; i < rendererIdx; i++) {
      const child = children[i];
      if (!child || child === rendererView) continue;
      const b = child.getBounds();
      if (b.width <= 0 || b.height <= 0) continue;
      const clamped = this.clampBackgroundBounds(b, winW, winH);
      if (clamped.x !== b.x || clamped.y !== b.y || clamped.width !== b.width || clamped.height !== b.height) {
        child.setBounds(clamped);
      }
    }
  }

  /** Reset all references (called when mainWindow closes). */
  reset(): void {
    for (const guard of this.initialFocusGuards.values()) {
      guard.disarm();
    }
    this.initialFocusGuards.clear();
    this.managedViews.clear();
    this.clearRestoringFocus();
    this.lastLegitimateFocus = null;
    this.activeView = null;
    this.pendingStageView = null;
    this.tabAreaBounds = null;
  }

  // --- Internal z-order primitives ---

  private getOverlaySet(): Set<View> {
    return new Set<View>(this.deps.getOverlayViews?.() ?? []);
  }

  /**
   * Compute the insertion index that lands `view` directly below the first
   * overlay (and above rendererView + any outgoing staged tab).
   */
  private computeStageInsertIndex(mainWindow: BaseWindow, movingView: View | null): number {
    const children = mainWindow.contentView.children;
    const overlaySet = this.getOverlaySet();

    // Count how many non-overlay children sit before the first overlay.
    let firstOverlayIdx = children.length;
    for (let i = 0; i < children.length; i++) {
      if (overlaySet.has(children[i])) {
        firstOverlayIdx = i;
        break;
      }
    }

    if (!movingView) {
      return firstOverlayIdx;
    }

    const currentIdx = children.indexOf(movingView);
    if (currentIdx < 0) return firstOverlayIdx;
    // addChildView on an existing child removes it first, shifting indices > currentIdx left by 1.
    return currentIdx < firstOverlayIdx ? Math.max(0, firstOverlayIdx - 1) : firstOverlayIdx;
  }

  private moveToStage(mainWindow: BaseWindow, view: WebContentsView): void {
    const rendererView = this.deps.getRendererView();
    if (!rendererView) return;

    const children = mainWindow.contentView.children;
    const currentIdx = children.indexOf(view);
    const rendererIdx = children.indexOf(rendererView);
    if (currentIdx < 0 || rendererIdx < 0) return;

    const overlaySet = this.getOverlaySet();
    // Already above rendererView and everything above it is an overlay? Nothing to do!
    if (currentIdx > rendererIdx && children.slice(currentIdx + 1).every((c) => overlaySet.has(c))) {
      return;
    }

    const targetIdx = this.computeStageInsertIndex(mainWindow, view);
    try {
      mainWindow.contentView.addChildView(view, targetIdx);
    } catch {
      return;
    }

    // Verify in-place reorder succeeded (defensive guard across Electron platforms).
    const afterChildren = mainWindow.contentView.children;
    const afterIdx = afterChildren.indexOf(view);
    const afterRendererIdx = afterChildren.indexOf(rendererView);
    if (afterIdx <= afterRendererIdx || afterChildren.slice(afterIdx + 1).some((c) => !overlaySet.has(c))) {
      this.fallbackReparentToStage(mainWindow, view, overlaySet);
    }
  }

  private fallbackReparentToStage(mainWindow: BaseWindow, view: WebContentsView, overlaySet: Set<View>): void {
    const bounds = view.getBounds();
    try {
      mainWindow.contentView.removeChildView(view);
      const insertIdx = this.computeStageInsertIndex(mainWindow, null);
      mainWindow.contentView.addChildView(view, insertIdx);
      view.setBounds(bounds);
      view.setVisible(true);
      // Ensure overlays stay above if insertIdx wasn't honored.
      const after = mainWindow.contentView.children;
      const viewIdx = after.indexOf(view);
      if (viewIdx >= 0 && after.slice(viewIdx + 1).some((c) => !overlaySet.has(c))) {
        const overlays = after.filter((c) => overlaySet.has(c));
        for (const overlay of overlays) {
          mainWindow.contentView.removeChildView(overlay);
          mainWindow.contentView.addChildView(overlay);
        }
      }
    } catch {
      // defensive: view may have been detached concurrently
    }
  }

  private moveToBackground(mainWindow: BaseWindow, view: WebContentsView): void {
    const rendererView = this.deps.getRendererView();
    if (!rendererView) return;

    const children = mainWindow.contentView.children;
    const currentIdx = children.indexOf(view);
    const rendererIdx = children.indexOf(rendererView);
    if (currentIdx < 0 || rendererIdx < 0) return;

    // Already strictly below rendererView? Keep it where it is.
    if (currentIdx >= rendererIdx) {
      try {
        mainWindow.contentView.addChildView(view, 0);
      } catch {
        return;
      }

      const afterChildren = mainWindow.contentView.children;
      const afterIdx = afterChildren.indexOf(view);
      const afterRendererIdx = afterChildren.indexOf(rendererView);
      if (afterIdx < 0 || afterIdx >= afterRendererIdx) {
        const bounds = view.getBounds();
        try {
          mainWindow.contentView.removeChildView(view);
          mainWindow.contentView.addChildView(view, 0);
          view.setBounds(bounds);
          view.setVisible(true);
        } catch {
          // defensive
        }
      }
    }

    // Never leave keyboard focus stranded on a Layer 0 background view after demotion.
    if (!view.webContents.isDestroyed() && webContents.getFocusedWebContents() === view.webContents) {
      if (this.lastLegitimateFocus === view.webContents) {
        this.lastLegitimateFocus = null;
      }
      if (mainWindow.isFocused()) {
        if (this.deps.syncFocus) {
          this.deps.syncFocus();
        } else if (!rendererView.webContents.isDestroyed()) {
          rendererView.webContents.focus();
        }
      }
    }
  }

  private demoteStrayViewsAboveRenderer(mainWindow: BaseWindow, keepOnStage: WebContentsView | null): void {
    const rendererView = this.deps.getRendererView();
    if (!rendererView) return;

    const overlaySet = this.getOverlaySet();
    const children = mainWindow.contentView.children;
    const rendererIdx = children.indexOf(rendererView);
    if (rendererIdx < 0) return;

    const stray: WebContentsView[] = [];
    for (let i = rendererIdx + 1; i < children.length; i++) {
      const child = children[i];
      if (child === keepOnStage || overlaySet.has(child)) continue;
      // Only WebContentsView instances with live webContents are tabs.
      if ('webContents' in child) {
        stray.push(child as WebContentsView);
      }
    }
    for (const view of stray) {
      if (!view.webContents.isDestroyed()) {
        this.moveToBackground(mainWindow, view);
      }
    }
  }

  private clampBackgroundBounds(rect: Rectangle, explicitWinW?: number, explicitWinH?: number): Rectangle {
    const mainWindow = this.deps.getMainWindow();
    let winW = explicitWinW ?? 0;
    let winH = explicitWinH ?? 0;
    if ((winW <= 0 || winH <= 0) && mainWindow && !mainWindow.isDestroyed()) {
      [winW, winH] = mainWindow.getContentSize();
    }

    const width = Math.max(1, Math.floor(rect.width || FALLBACK_VIEW_WIDTH));
    const height = Math.max(1, Math.floor(rect.height || FALLBACK_VIEW_HEIGHT));
    let x = Math.max(0, Math.floor(rect.x || 0));
    let y = Math.max(0, Math.floor(rect.y || 0));

    if (winW > 0 && winH > 0) {
      const clampedW = Math.min(width, winW);
      const clampedH = Math.min(height, winH);
      if (x + clampedW > winW) x = Math.max(0, winW - clampedW);
      if (y + clampedH > winH) y = Math.max(0, winH - clampedH);
      return { x, y, width: clampedW, height: clampedH };
    }

    return { x, y, width, height };
  }

  // --- Focus shield & restoration ---

  /**
   * Observe rendererView and current overlay views lazily (overlays like
   * CommandPalette / Confirmation create their WebContentsView on first open).
   */
  private observeKnownViews(): void {
    const rendererView = this.deps.getRendererView();
    if (rendererView && !rendererView.webContents.isDestroyed()) {
      this.observeNonTabView(rendererView, /* isOverlay */ false);
    }
    for (const overlay of this.deps.getOverlayViews?.() ?? []) {
      if (!overlay.webContents.isDestroyed()) {
        this.observeNonTabView(overlay, /* isOverlay */ true);
      }
    }
  }

  private observeNonTabView(view: WebContentsView, isOverlay: boolean): void {
    const wc = view.webContents;
    if (this.observedNonTabViews.has(wc)) return;
    this.observedNonTabViews.add(wc);

    wc.on('focus', () => {
      if (this.restoringFocusTarget === wc) {
        this.clearRestoringFocus();
      }
      if (!isOverlay || view.getVisible()) {
        this.lastLegitimateFocus = wc;
      }
    });

    wc.once('destroyed', () => {
      if (this.lastLegitimateFocus === wc) {
        this.lastLegitimateFocus = null;
      }
      if (this.restoringFocusTarget === wc) {
        this.clearRestoringFocus();
      }
    });
  }

  private snapshotCurrentLegitimateFocus(exclude: WebContents): WebContents | null {
    const current = webContents.getFocusedWebContents();
    if (current && this.isValidFocusTarget(current, exclude)) {
      this.lastLegitimateFocus = current;
      return current;
    }
    if (this.isValidFocusTarget(this.lastLegitimateFocus, exclude)) {
      return this.lastLegitimateFocus;
    }
    return null;
  }

  /**
   * Attach a persistent focus shield to every client tab WebContents managed by
   * the stage. Chromium on macOS steals native focus whenever a WebContentsView
   * commits an initial load, cross-origin navigation, or reload — even when the
   * view sits behind rendererView in Layer 0. A Layer 0 tab can NEVER
   * legitimately hold focus, so every steal is immediately bounced back to the
   * rightful owner (overlay, renderer chat, or on-stage tab).
   */
  private ensureManagedViewObserved(view: WebContentsView): void {
    const wc = view.webContents;
    if (this.managedViews.has(wc)) return;
    this.managedViews.set(wc, view);

    wc.on('focus', () => {
      if (wc.isDestroyed()) return;

      // Refresh overlay observers in case a lazy overlay was opened after this tab.
      this.observeKnownViews();

      // Rule 1: Layer 0 views behind rendererView can never legitimately hold focus.
      if (!this.isViewOnStage(view)) {
        this.restoreFocusAfterSteal(wc, null);
        return;
      }

      // Rule 2: Newly attached / initially loading Layer 2 view inside guard window.
      const guard = this.initialFocusGuards.get(wc);
      if (guard) {
        if (guard.allowReplacingOwnPageFocus && guard.isSameAgentPage?.(guard.previousFocus)) {
          guard.disarm();
          this.lastLegitimateFocus = wc;
          return;
        }
        this.restoreFocusAfterSteal(wc, guard.previousFocus);
        return;
      }

      // Rule 3: Legitimate focus on the on-stage tab.
      if (this.restoringFocusTarget === wc) {
        this.clearRestoringFocus();
      }
      this.lastLegitimateFocus = wc;
    });

    wc.once('destroyed', () => {
      this.managedViews.delete(wc);
      this.initialFocusGuards.get(wc)?.disarm();
      if (this.lastLegitimateFocus === wc) {
        this.lastLegitimateFocus = null;
      }
      if (this.restoringFocusTarget === wc) {
        this.clearRestoringFocus();
      }
    });
  }

  private armInitialFocusGuard(
    view: WebContentsView,
    previousFocus: WebContents | null,
    allowReplacingOwnPageFocus: boolean,
    isSameAgentPage?: (wc: WebContents) => boolean,
  ): void {
    const wc = view.webContents;
    if (!previousFocus || previousFocus.isDestroyed() || previousFocus === wc) return;
    if (allowReplacingOwnPageFocus && isSameAgentPage?.(previousFocus)) return;

    this.initialFocusGuards.get(wc)?.disarm();

    let disarmed = false;
    let postLoadTimer: NodeJS.Timeout | null = null;
    let maxTimer: NodeJS.Timeout | null = null;

    const disarm = () => {
      if (disarmed) return;
      disarmed = true;
      if (postLoadTimer) clearTimeout(postLoadTimer);
      if (maxTimer) clearTimeout(maxTimer);
      this.initialFocusGuards.delete(wc);
      if (!wc.isDestroyed()) {
        wc.removeListener('before-input-event', onInput);
        wc.removeListener('did-start-loading', onStartLoading);
        wc.removeListener('did-stop-loading', onStopLoading);
      }
    };

    const onInput = (_event: Electron.Event, input: Electron.Input) => {
      if (input.type === 'mouseDown') {
        disarm();
      }
    };

    const onStartLoading = () => {
      if (postLoadTimer) {
        clearTimeout(postLoadTimer);
        postLoadTimer = null;
      }
    };

    const onStopLoading = () => {
      if (postLoadTimer) clearTimeout(postLoadTimer);
      postLoadTimer = setTimeout(disarm, ATTACH_FOCUS_GRACE_MS);
    };

    wc.on('before-input-event', onInput);
    wc.on('did-start-loading', onStartLoading);
    wc.on('did-stop-loading', onStopLoading);
    maxTimer = setTimeout(disarm, ATTACH_FOCUS_MAX_MS);
    if (!wc.isLoadingMainFrame()) {
      postLoadTimer = setTimeout(disarm, ATTACH_FOCUS_GRACE_MS);
    }

    this.initialFocusGuards.set(wc, {
      previousFocus,
      allowReplacingOwnPageFocus,
      isSameAgentPage,
      disarm,
    });
  }

  private isValidFocusTarget(wc: WebContents | null, exclude: WebContents): wc is WebContents {
    if (!wc || wc.isDestroyed() || wc === exclude) return false;
    if (wc === this.deps.getKeyboardOverlay?.()) {
      return true;
    }
    const rendererView = this.deps.getRendererView();
    if (rendererView && !rendererView.webContents.isDestroyed() && wc === rendererView.webContents) {
      return true;
    }
    for (const overlay of this.deps.getOverlayViews?.() ?? []) {
      if (!overlay.webContents.isDestroyed() && overlay.webContents === wc) {
        return overlay.getVisible();
      }
    }
    const managed = this.managedViews.get(wc);
    if (managed) {
      return this.isViewOnStage(managed) && !this.initialFocusGuards.has(wc);
    }
    return false;
  }

  private restoreFocusAfterSteal(stolenBy: WebContents, preferredTarget: WebContents | null): void {
    const mainWindow = this.deps.getMainWindow();
    // Never call wc.focus() while the app window is not focused — on macOS
    // focusing a WebContents of a background window pulls the app to front.
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isFocused()) return;

    const keyboardOverlay = this.deps.getKeyboardOverlay?.() ?? null;
    const rendererWc = this.deps.getRendererView()?.webContents ?? null;
    const target = this.isValidFocusTarget(keyboardOverlay, stolenBy)
      ? keyboardOverlay
      : this.isValidFocusTarget(preferredTarget, stolenBy)
        ? preferredTarget
        : this.isValidFocusTarget(this.lastLegitimateFocus, stolenBy)
          ? this.lastLegitimateFocus
          : this.isValidFocusTarget(rendererWc, stolenBy)
            ? rendererWc
            : null;

    if (!target) {
      this.deps.syncFocus?.();
      return;
    }

    this.restoringFocusTarget = target;
    if (this.restoringFocusTimer) clearTimeout(this.restoringFocusTimer);
    this.restoringFocusTimer = setTimeout(() => {
      this.clearRestoringFocus();
    }, RESTORE_FOCUS_WINDOW_MS);

    target.focus();
  }

  private clearRestoringFocus(): void {
    if (this.restoringFocusTimer) {
      clearTimeout(this.restoringFocusTimer);
      this.restoringFocusTimer = null;
    }
    this.restoringFocusTarget = null;
  }
}
