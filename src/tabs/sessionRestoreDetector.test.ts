import { beforeEach, expect, test, vi } from "vitest";
import {
  clearSessionRestoreTab,
  commitStartupSnapshot,
  consumeSessionRestoreActivation,
  detectSessionRestoreTab,
  initializeSessionRestoreState,
  isSessionRestoreTab,
  isSessionRestoreWindow,
  markSessionRestoreTabs,
  noteBrowserEmpty,
  noteRestoreUserActivation,
  recordNewSessionTab,
  resetSessionRestoreState,
} from "@/src/tabs/sessionRestoreDetector";

const tabs = [
  { id: 1, windowId: 10, active: false },
  { id: 2, windowId: 10, active: true },
  { id: 3, windowId: 20, active: true },
];
let storage: Record<string, unknown>;

beforeEach(() => {
  storage = {};
  vi.stubGlobal("chrome", {
    storage: {
      session: {
        get: async () => structuredClone(storage),
        set: async (value: Record<string, unknown>) => {
          Object.assign(storage, structuredClone(value));
        },
      },
    },
  });
  resetSessionRestoreState();
});

test("restored tab identities do not expire and unrelated new tabs are immediately eligible", async () => {
  expect(await initializeSessionRestoreState()).toBe(true);
  markSessionRestoreTabs(tabs);
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
  try {
    expect(isSessionRestoreTab(1)).toBe(true);
    expect(isSessionRestoreTab(2)).toBe(true);
    expect(isSessionRestoreTab(4)).toBe(false);
    expect(isSessionRestoreWindow(20)).toBe(true);
    expect(isSessionRestoreWindow(30)).toBe(false);
  } finally {
    now.mockRestore();
  }
});

test("startup selection is consumed once per window without suppressing subsequent user activation", () => {
  markSessionRestoreTabs(tabs);
  expect(consumeSessionRestoreActivation(10, 2)).toBe(true);
  expect(consumeSessionRestoreActivation(10, 2)).toBe(false);
  expect(consumeSessionRestoreActivation(20, 3)).toBe(true);
  markSessionRestoreTabs(tabs);
  expect(consumeSessionRestoreActivation(10, 2)).toBe(false);
});

test("a different user selection clears a pending startup selection", () => {
  markSessionRestoreTabs(tabs);
  expect(consumeSessionRestoreActivation(10, 1)).toBe(false);
  expect(consumeSessionRestoreActivation(10, 2)).toBe(false);
});

test("worker restart retains restored identities and consumed selections", async () => {
  markSessionRestoreTabs(tabs);
  consumeSessionRestoreActivation(10, 2);
  await vi.waitFor(() =>
    expect(storage.sessionRestoreState).toEqual({
      tabs: { 1: 10, 2: 10, 3: 20 },
      activations: { 20: 3 },
    }),
  );
  resetSessionRestoreState();
  expect(await initializeSessionRestoreState()).toBe(false);
  expect(isSessionRestoreTab(1)).toBe(true);
  expect(isSessionRestoreTab(4)).toBe(false);
  expect(consumeSessionRestoreActivation(10, 2)).toBe(false);
  expect(consumeSessionRestoreActivation(20, 3)).toBe(true);
});

test("late startup snapshots do not suppress already observed normal tabs", () => {
  recordNewSessionTab(2);
  markSessionRestoreTabs(tabs);
  expect(isSessionRestoreTab(2)).toBe(false);
  expect(consumeSessionRestoreActivation(10, 2)).toBe(false);
});

test("closing restored tabs cleans up their window and pending selection", () => {
  markSessionRestoreTabs(tabs);
  clearSessionRestoreTab(3);
  expect(isSessionRestoreTab(3)).toBe(false);
  expect(isSessionRestoreWindow(20)).toBe(false);
  expect(consumeSessionRestoreActivation(20, 3)).toBe(false);
  expect(isSessionRestoreTab(1)).toBe(true);
});

test("an empty initialized session is distinct from browser startup", async () => {
  markSessionRestoreTabs([]);
  await vi.waitFor(() => expect(storage.sessionRestoreState).toBeDefined());
  resetSessionRestoreState();
  expect(await initializeSessionRestoreState()).toBe(false);
  expect(isSessionRestoreTab(1)).toBe(false);
});

const createdTab = (id: number, overrides: Partial<chrome.tabs.Tab> = {}) =>
  ({
    id,
    windowId: 1,
    index: id,
    active: false,
    pinned: false,
    discarded: false,
    status: "loading",
    ...overrides,
  }) as chrome.tabs.Tab;

test("discarded, unloaded, and pinned tabs are restored without a url", () => {
  expect(detectSessionRestoreTab(createdTab(1, { discarded: true, active: true }))).toBe(true);
  expect(detectSessionRestoreTab(createdTab(2, { status: "unloaded" }))).toBe(true);
  expect(detectSessionRestoreTab(createdTab(3, { pinned: true }))).toBe(true);
  expect(detectSessionRestoreTab(createdTab(4))).toBe(false);
  expect(isSessionRestoreTab(1)).toBe(true);
  expect(isSessionRestoreWindow(1)).toBe(true);
});

test("tabs created after a placeholder snapshot keep order until the placeholder closes", () => {
  commitStartupSnapshot([{ id: 1, windowId: 1, active: true }]);
  expect(detectSessionRestoreTab(createdTab(2, { active: true }))).toBe(false);
  expect(detectSessionRestoreTab(createdTab(3))).toBe(true);
  expect(detectSessionRestoreTab(createdTab(4, { openerTabId: 3 }))).toBe(true);
  expect(detectSessionRestoreTab(createdTab(5, { active: true }))).toBe(true);
  expect(detectSessionRestoreTab(createdTab(6, { openerTabId: 1 }))).toBe(false);
  recordNewSessionTab(7);
  expect(detectSessionRestoreTab(createdTab(8, { openerTabId: 7 }))).toBe(false);
  clearSessionRestoreTab(1);
  expect(detectSessionRestoreTab(createdTab(9))).toBe(false);
  expect(consumeSessionRestoreActivation(1, 5)).toBe(true);
  expect(consumeSessionRestoreActivation(1, 5)).toBe(false);
  expect(isSessionRestoreWindow(1)).toBe(true);
});

test("an empty startup snapshot restores a burst, then a later tab is normal", () => {
  let now = 1_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    commitStartupSnapshot([]);
    expect(detectSessionRestoreTab(createdTab(1))).toBe(true);
    expect(detectSessionRestoreTab(createdTab(2, { active: true }))).toBe(true);
    now += 501;
    expect(detectSessionRestoreTab(createdTab(3, { active: false }))).toBe(false);
    expect(detectSessionRestoreTab(createdTab(4, { active: true }))).toBe(false);
  } finally {
    clock.mockRestore();
  }
});

test("a worker restart in the middle of a restore burst keeps classifying tabs", async () => {
  commitStartupSnapshot([{ id: 1, windowId: 1, active: true }]);
  expect(detectSessionRestoreTab(createdTab(2))).toBe(true);
  expect(detectSessionRestoreTab(createdTab(3))).toBe(true);
  await vi.waitFor(() => expect(storage.sessionRestoreState).toBeDefined());
  resetSessionRestoreState();
  expect(await initializeSessionRestoreState()).toBe(false);
  expect(isSessionRestoreTab(2)).toBe(true);
  expect(detectSessionRestoreTab(createdTab(4))).toBe(true);
  expect(detectSessionRestoreTab(createdTab(5, { active: true }))).toBe(true);
});

test("reopening a closed browser restores the next burst without onStartup", () => {
  let now = 1_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    noteBrowserEmpty();
    expect(detectSessionRestoreTab(createdTab(1, { active: true }))).toBe(false);
    recordNewSessionTab(1);
    expect(detectSessionRestoreTab(createdTab(2))).toBe(true);
    expect(detectSessionRestoreTab(createdTab(3, { active: true }))).toBe(true);
    now += 501;
    expect(detectSessionRestoreTab(createdTab(4))).toBe(false);
    expect(isSessionRestoreTab(1)).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

test("a session marked active does not treat later tabs as restored", () => {
  markSessionRestoreTabs([]);
  expect(detectSessionRestoreTab(createdTab(1))).toBe(false);
  expect(detectSessionRestoreTab(createdTab(2, { active: true }))).toBe(false);
});

test("a one-tab startup stops treating later tabs as restored", () => {
  let now = 1_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    commitStartupSnapshot([{ id: 1, windowId: 1, active: true }]);
    now += 5_001;
    expect(detectSessionRestoreTab(createdTab(2))).toBe(false);

    resetSessionRestoreState();
    now = 1_000;
    commitStartupSnapshot([{ id: 1, windowId: 1, active: true }]);
    now += 1_000;
    expect(detectSessionRestoreTab(createdTab(2))).toBe(true);
    now += 501;
    expect(detectSessionRestoreTab(createdTab(3, { active: true }))).toBe(false);
    expect(detectSessionRestoreTab(createdTab(4))).toBe(false);

    resetSessionRestoreState();
    now = 1_000;
    commitStartupSnapshot([{ id: 1, windowId: 1, active: true }]);
    noteRestoreUserActivation(1, 8);
    expect(detectSessionRestoreTab(createdTab(9))).toBe(false);
  } finally {
    clock.mockRestore();
  }
});

test("the first active tab of an empty or reopened window stays with the restore burst", () => {
  let now = 1_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    commitStartupSnapshot([]);
    expect(detectSessionRestoreTab(createdTab(1, { active: true, index: 0 }))).toBe(false);
    recordNewSessionTab(1);
    expect(detectSessionRestoreTab(createdTab(6, { active: true }))).toBe(false);
    resetSessionRestoreState();
    now = 1_000;
    commitStartupSnapshot([]);
    expect(detectSessionRestoreTab(createdTab(1, { active: true, index: 0 }))).toBe(false);
    recordNewSessionTab(1);
    for (const id of [2, 3, 4, 5]) {
      expect(detectSessionRestoreTab(createdTab(id, { active: id === 4 }))).toBe(true);
    }
    expect(isSessionRestoreTab(1)).toBe(true);

    resetSessionRestoreState();
    now = 1_000;
    noteBrowserEmpty();
    now += 10 * 60 * 1000;
    expect(detectSessionRestoreTab(createdTab(11, { active: true, index: 0 }))).toBe(false);
    recordNewSessionTab(11);
    for (const id of [12, 13, 14, 15]) {
      expect(detectSessionRestoreTab(createdTab(id, { active: id === 14 }))).toBe(true);
    }
    expect(isSessionRestoreTab(11)).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

test("a window created during startup joins the restore and a popup does not", () => {
  let now = 1_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    commitStartupSnapshot([{ id: 1, windowId: 1, active: true }]);
    expect(detectSessionRestoreTab(createdTab(2))).toBe(true);
    expect(detectSessionRestoreTab(createdTab(3))).toBe(true);
    now += 400;
    const secondWindow = (id: number, active: boolean) =>
      createdTab(id, { windowId: 2, active, index: id - 10 });
    expect(detectSessionRestoreTab(secondWindow(10, true))).toBe(false);
    recordNewSessionTab(10);
    for (const id of [11, 12, 13]) {
      expect(detectSessionRestoreTab(secondWindow(id, false))).toBe(true);
    }
    expect(isSessionRestoreTab(10)).toBe(true);
    expect(isSessionRestoreWindow(1)).toBe(true);
    expect(isSessionRestoreWindow(2)).toBe(true);
    expect(detectSessionRestoreTab(createdTab(20, { windowId: 3, active: true }))).toBe(false);
    expect(isSessionRestoreWindow(3)).toBe(false);
  } finally {
    clock.mockRestore();
  }
});

test("closing a restored tab after the burst does not keep the startup selection", () => {
  commitStartupSnapshot([{ id: 1, windowId: 1, active: true }]);
  expect(detectSessionRestoreTab(createdTab(2))).toBe(true);
  expect(detectSessionRestoreTab(createdTab(3, { active: true }))).toBe(true);
  expect(clearSessionRestoreTab(3)).toBe(false);
  expect(consumeSessionRestoreActivation(1, 2)).toBe(false);
});

test("a startup snapshot that arrives during the burst keeps the remaining tabs", () => {
  commitStartupSnapshot([{ id: 1, windowId: 1, active: true }]);
  expect(detectSessionRestoreTab(createdTab(2))).toBe(true);
  commitStartupSnapshot([
    { id: 1, windowId: 1, active: true },
    { id: 2, windowId: 1, active: false },
  ]);
  expect(detectSessionRestoreTab(createdTab(3))).toBe(true);
});
