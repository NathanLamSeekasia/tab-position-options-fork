import { beforeEach, expect, test, vi } from "vitest";
import { resetAppDataState, saveSettingsWithVersion } from "@/src/settings/state/appData";
import { initializeAllStates, resetInitializationState } from "@/src/state/initializer";
import { handleNewTab } from "@/src/tabs/handleNewTab";
import { setupTabHandlers } from "@/src/tabs/handler";
import { handleTabActivated } from "@/src/tabs/handleTabActivated";
import { handleTabRemoved } from "@/src/tabs/handleTabRemoved";
import {
  clearSessionRestoreTab,
  resetSessionRestoreState,
} from "@/src/tabs/sessionRestoreDetector";
import { resetActivationHistory } from "@/src/tabs/state/activationHistory";
import { resetLoadingPageState } from "@/src/tabs/state/loadingPage";
import { resetPopupState } from "@/src/tabs/state/popup";
import {
  addTabToSnapshot,
  getTabSnapshot,
  removeTabFromSnapshot,
  resetTabSnapshotState,
  setActiveTabInSnapshot,
} from "@/src/tabs/state/tabSnapshot";
import { DEFAULT_SETTINGS, type Settings } from "@/src/types";

const createEvent = () => ({ addListener: vi.fn() });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("chrome", {
    windows: {
      onCreated: createEvent(),
      onFocusChanged: createEvent(),
      onRemoved: createEvent(),
    },
    tabs: {
      onDetached: createEvent(),
      onAttached: createEvent(),
      onCreated: createEvent(),
      onActivated: createEvent(),
      onRemoved: createEvent(),
      onMoved: createEvent(),
      onUpdated: createEvent(),
    },
    permissions: { onAdded: createEvent() },
    runtime: { onStartup: createEvent() },
    storage: {
      session: { get: async () => ({}), set: async () => {} },
      local: { get: async () => ({}), set: async () => {} },
    },
  });
});

test("registers webNavigation listeners when that optional permission is added", () => {
  const webNavigation = {
    onCreatedNavigationTarget: { addListener: vi.fn(), hasListener: vi.fn(() => false) },
    onBeforeNavigate: { addListener: vi.fn(), hasListener: vi.fn(() => false) },
    onCommitted: { addListener: vi.fn(), hasListener: vi.fn(() => false) },
    onErrorOccurred: { addListener: vi.fn(), hasListener: vi.fn(() => false) },
  };

  setupTabHandlers();
  expect(webNavigation.onCreatedNavigationTarget.addListener).not.toHaveBeenCalled();

  const onAdded = vi.mocked(chrome.permissions.onAdded.addListener).mock.calls[0][0];
  onAdded({ permissions: ["tabs"] });
  expect(webNavigation.onCreatedNavigationTarget.addListener).not.toHaveBeenCalled();

  vi.stubGlobal("chrome", { ...chrome, webNavigation });
  onAdded({ permissions: ["webNavigation"] });

  expect(webNavigation.onCreatedNavigationTarget.addListener).toHaveBeenCalledOnce();
  expect(webNavigation.onBeforeNavigate.addListener).toHaveBeenCalledOnce();
  expect(webNavigation.onCommitted.addListener).toHaveBeenCalledOnce();
  expect(webNavigation.onErrorOccurred.addListener).toHaveBeenCalledOnce();
});

const restoreTab = (
  id: number,
  index: number,
  active: boolean,
  pendingUrl?: string,
): chrome.tabs.Tab =>
  ({
    id,
    windowId: 1,
    index,
    active,
    pinned: false,
    discarded: false,
    status: "loading",
    pendingUrl,
    openerTabId: undefined,
  }) as chrome.tabs.Tab;

const installStartupChrome = (live: chrome.tabs.Tab[]) => {
  let moved = false;
  let queriesBeforeMove = 0;
  const move = vi.fn(async () => {
    moved = true;
    return [];
  });
  const update = vi.fn(async () => ({}));
  const query = vi.fn(async (info?: chrome.tabs.QueryInfo) => {
    if (!moved) {
      queriesBeforeMove += 1;
    }
    if (info && "windowId" in info && info.windowId !== undefined) {
      return live.filter(tab => tab.windowId === info.windowId);
    }
    return [...live];
  });
  vi.stubGlobal("chrome", {
    storage: {
      session: {
        get: async () => ({}),
        set: async () => {},
      },
      local: {
        get: async () => ({}),
        set: async () => {},
      },
    },
    windows: {
      getAll: async () => [{ id: 1, type: "normal", focused: true, incognito: false }],
    },
    tabs: { query, move, update },
  });
  return {
    move,
    update,
    queriesBeforeMove: () => queriesBeforeMove,
    armMoveCount: () => {
      moved = false;
      queriesBeforeMove = 0;
    },
  };
};

const resetHandlerState = () => {
  resetInitializationState();
  resetSessionRestoreState();
  resetTabSnapshotState();
  resetAppDataState();
  resetLoadingPageState();
  resetPopupState();
  resetActivationHistory();
};

test("post-snapshot session restore keeps order and the next user tab still moves", async () => {
  resetHandlerState();
  const placeholder = restoreTab(1, 0, true);
  placeholder.status = "complete";
  const restored = [2, 3, 4, 5, 6].map((id, index) =>
    restoreTab(id, index + 1, id === 4, id === 6 ? "https://example.com/restored" : undefined),
  );
  const live = [placeholder];
  const chromeApi = installStartupChrome(live);
  await initializeAllStates();
  saveSettingsWithVersion({
    ...DEFAULT_SETTINGS,
    newTab: {
      ...DEFAULT_SETTINGS.newTab,
      position: "right",
      openInBackground: true,
      urlRules: [{ url: "example.com", position: "first", active: "foreground" }],
    },
  });

  for (const tab of restored) {
    await handleNewTab(tab);
  }

  expect(chromeApi.move).not.toHaveBeenCalled();
  expect(chromeApi.update).not.toHaveBeenCalled();

  await new Promise(resolve => setTimeout(resolve, 0));
  clearSessionRestoreTab(placeholder.id!);
  removeTabFromSnapshot(1, placeholder.id!);
  for (const [index, tab] of restored.entries()) {
    addTabToSnapshot({ ...tab, index, active: tab.id === 4 });
  }
  expect(getTabSnapshot(1).map(tab => tab.id)).toEqual([2, 3, 4, 5, 6]);

  saveSettingsWithVersion({
    ...DEFAULT_SETTINGS,
    newTab: { ...DEFAULT_SETTINGS.newTab, position: "right", openInBackground: false },
  });
  chromeApi.armMoveCount();
  const userTab = restoreTab(7, 5, false);
  userTab.openerTabId = 4;
  await handleNewTab(userTab);

  expect(chromeApi.move).toHaveBeenCalledExactlyOnceWith(7, { index: 3 });
  expect(chromeApi.queriesBeforeMove()).toBe(0);
});

test.each([
  ["left", { position: "left" }],
  ["first", { position: "first" }],
  ["background", { position: "right", openInBackground: true }],
] as const)(
  "post-snapshot session restore is not repositioned for %s",
  async (_name, overrides: Partial<Settings["newTab"]>) => {
    resetHandlerState();
    const placeholder = restoreTab(1, 0, true);
    placeholder.status = "complete";
    const restored = [2, 3, 4, 5, 6].map((id, index) => restoreTab(id, index + 1, false));
    const chromeApi = installStartupChrome([placeholder]);
    await initializeAllStates();
    saveSettingsWithVersion({
      ...DEFAULT_SETTINGS,
      newTab: { ...DEFAULT_SETTINGS.newTab, ...overrides },
    });

    for (const tab of restored) {
      await handleNewTab(tab);
    }

    expect(chromeApi.move).not.toHaveBeenCalled();
    expect(chromeApi.update).not.toHaveBeenCalled();
  },
);

test("closing the startup placeholder does not activate or move restored tabs", async () => {
  resetHandlerState();
  const placeholder = restoreTab(1, 0, true);
  placeholder.status = "complete";
  const restored = [2, 3, 4, 5].map((id, index) => restoreTab(id, index + 1, id === 4));
  const live = [placeholder];
  const chromeApi = installStartupChrome(live);
  await initializeAllStates();
  saveSettingsWithVersion({
    ...DEFAULT_SETTINGS,
    newTab: { ...DEFAULT_SETTINGS.newTab, position: "right" },
    afterTabClosing: { activateTab: "last" },
    tabOnActivate: { behavior: "first" },
  });
  for (const tab of restored) {
    await handleNewTab(tab);
  }
  await new Promise(resolve => setTimeout(resolve, 0));
  live.splice(
    0,
    live.length,
    ...restored.map((tab, index) => ({ ...tab, index, active: tab.id === 4 })),
  );
  chromeApi.move.mockClear();
  chromeApi.update.mockClear();

  await handleTabRemoved(placeholder.id!, { windowId: 1, isWindowClosing: false });
  await handleTabActivated({ windowId: 1, tabId: 4 });
  await new Promise(resolve => setTimeout(resolve, 0));

  expect(chromeApi.move).not.toHaveBeenCalled();
  expect(chromeApi.update).not.toHaveBeenCalled();
  expect(getTabSnapshot(1).map(tab => tab.id)).toEqual([2, 3, 4, 5]);

  setActiveTabInSnapshot(1, 4);
  await handleTabRemoved(4, { windowId: 1, isWindowClosing: false });
  expect(chromeApi.update).toHaveBeenCalledWith(5, { active: true });
});
