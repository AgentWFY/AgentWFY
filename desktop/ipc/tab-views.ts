import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { TabViewManager, toNonEmptyString } from '../tab-view-manager.js';
import { Channels } from './channels.cjs';

export function registerTabViewHandlers(
  getTabViewManager: (e: IpcMainInvokeEvent) => TabViewManager,
): void {
  ipcMain.handle(Channels.tabs.updateViewBounds, async (event, payload: unknown) => {
    getTabViewManager(event).setTabViewBounds(payload);
  });

  ipcMain.handle(Channels.tabs.showContextMenu, async (event, payload: unknown) => {
    return getTabViewManager(event).showNativeTabContextMenu(event, payload);
  });

  ipcMain.handle(Channels.tabs.showBrowserMenu, async (event, payload: unknown) => {
    return getTabViewManager(event).showNativeBrowserMenu(event, payload);
  });

  ipcMain.handle(Channels.tabs.getState, async (event) => {
    return getTabViewManager(event).getState();
  });

  ipcMain.handle(Channels.tabs.selectTab, async (event, payload: unknown) => {
    const tabId = toNonEmptyString(payload);
    await getTabViewManager(event).selectTabHandler({ tabId });
  });

  ipcMain.handle(Channels.tabs.reorderTabs, async (event, payload: unknown) => {
    const input = payload && typeof payload === 'object' ? payload as { fromIndex?: number; toIndex?: number } : {};
    const fromIndex = typeof input.fromIndex === 'number' ? input.fromIndex : -1;
    const toIndex = typeof input.toIndex === 'number' ? input.toIndex : -1;
    getTabViewManager(event).reorderTabs(fromIndex, toIndex);
  });

  ipcMain.handle(Channels.tabs.togglePin, async (event, payload: unknown) => {
    const tabId = toNonEmptyString(payload);
    getTabViewManager(event).togglePin(tabId);
  });

  ipcMain.handle(Channels.tabs.toggleDevTools, async (event, payload: unknown) => {
    const tabId = toNonEmptyString(payload);
    getTabViewManager(event).toggleDevTools(tabId);
  });

  ipcMain.handle(Channels.tabs.navigate, async (event, payload: unknown) => {
    const input = payload && typeof payload === 'object' ? payload as { tabId?: unknown; url?: unknown } : {};
    const tabId = toNonEmptyString(input.tabId);
    const url = toNonEmptyString(input.url);
    await getTabViewManager(event).navigateTab(tabId, url);
  });

  ipcMain.handle(Channels.tabs.goBack, async (event, payload: unknown) => {
    const tabId = toNonEmptyString(payload);
    getTabViewManager(event).goBack(tabId);
  });

  ipcMain.handle(Channels.tabs.goForward, async (event, payload: unknown) => {
    const tabId = toNonEmptyString(payload);
    getTabViewManager(event).goForward(tabId);
  });

  ipcMain.handle(Channels.tabs.stopLoading, async (event, payload: unknown) => {
    const tabId = toNonEmptyString(payload);
    getTabViewManager(event).stopLoading(tabId);
  });

  ipcMain.handle(Channels.tabs.zoomIn, async (event, payload: unknown) => {
    const tabId = toNonEmptyString(payload);
    getTabViewManager(event).zoomIn(tabId);
  });

  ipcMain.handle(Channels.tabs.zoomOut, async (event, payload: unknown) => {
    const tabId = toNonEmptyString(payload);
    getTabViewManager(event).zoomOut(tabId);
  });

  ipcMain.handle(Channels.tabs.zoomReset, async (event, payload: unknown) => {
    const tabId = toNonEmptyString(payload);
    getTabViewManager(event).zoomReset(tabId);
  });

  ipcMain.handle(Channels.tabs.findInPage, async (event, payload: unknown) => {
    const input = payload && typeof payload === 'object'
      ? payload as { tabId?: unknown; text?: unknown; forward?: unknown; findNext?: unknown }
      : {};
    const tabId = toNonEmptyString(input.tabId);
    const text = typeof input.text === 'string' ? input.text : '';
    getTabViewManager(event).findInPage(tabId, text, {
      forward: typeof input.forward === 'boolean' ? input.forward : undefined,
      findNext: typeof input.findNext === 'boolean' ? input.findNext : undefined,
    });
  });

  ipcMain.handle(Channels.tabs.stopFindInPage, async (event, payload: unknown) => {
    const tabId = toNonEmptyString(payload);
    getTabViewManager(event).stopFindInPage(tabId);
  });

  ipcMain.handle(Channels.tabs.describe, async (event) => {
    return getTabViewManager(event).describeState();
  });
}
