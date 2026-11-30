type StartupTab = { id?: number; windowId: number; active: boolean };
type PendingRestoreWindow = {
  baselineIds: number[];
  startedAt: number;
  windowMs: number;
  lastAt: number;
  batch: boolean;
};
type SessionRestoreState = {
  tabs: Record<string, number>;
  activations: Record<string, number>;
  pending?: Record<string, PendingRestoreWindow>;
  browserEmpty?: boolean;
  openWindowUntil?: number;
  selecting?: Record<string, true>;
};

// いずれも Date.now() との比較だけに使い、タブ移動の前には待たない。
const STARTUP_PENDING_WINDOW_MS = 5000;
const REOPEN_PENDING_WINDOW_MS = 1500;
const BURST_GAP_MS = 500;

let state: SessionRestoreState = { tabs: {}, activations: {} };
let pendingStorageWrite = Promise.resolve();
const newTabs = new Set<number>();

export const initializeSessionRestoreState = async () => {
  const stored = await chrome.storage.session
    .get<{ sessionRestoreState?: SessionRestoreState }>("sessionRestoreState")
    .catch(() => ({ sessionRestoreState: undefined }));
  const restored = stored.sessionRestoreState;
  state = {
    tabs: restored?.tabs ?? {},
    activations: restored?.activations ?? {},
    pending: normalizePending(restored?.pending),
    browserEmpty: restored?.browserEmpty,
    openWindowUntil: restored?.openWindowUntil,
    selecting: restored?.selecting,
  };
  return restored === undefined;
};

export const commitStartupSnapshot = (tabs: StartupTab[]) => {
  recordStartupWindows(tabs);
  markSessionRestoreTabs(tabs);
};

export const markSessionRestoreTabs = (tabs: StartupTab[]) => {
  for (const tab of tabs) {
    if (tab.id === undefined || newTabs.has(tab.id) || state.tabs[tab.id] !== undefined) {
      continue;
    }
    state.tabs[tab.id] = tab.windowId;
    if (tab.active) {
      state.activations[tab.windowId] = tab.id;
      clearSelecting(tab.windowId);
    }
  }
  // 空でも保存し、ブラウザ起動と同じセッション内のWorker再起動を区別する。
  persistState();
};

export const isSessionRestoreTab = (tabId: number) => state.tabs[tabId] !== undefined;

export const detectSessionRestoreTab = (tab: chrome.tabs.Tab) => {
  const tabId = tab.id;
  if (tabId === undefined || newTabs.has(tabId)) {
    return false;
  }
  if (state.tabs[tabId] !== undefined) {
    return true;
  }
  // 破棄・未読込・ピン留めは作成時点で復元タブにしか付かない。
  if (tab.discarded === true || tab.status === "unloaded" || tab.pinned === true) {
    acceptRestoredTab(tab);
    return true;
  }

  if (beginUnseenWindow(tab) === "baseline") {
    return false;
  }
  const pending = state.pending?.[String(tab.windowId)];
  if (!pending) {
    return false;
  }
  if (pendingWindowExpired(pending)) {
    endWindow(tab.windowId);
    return false;
  }
  if (tab.openerTabId !== undefined && disqualifyingOpener(tab.openerTabId, pending)) {
    return false;
  }
  // 最初のアクティブタブは新しいウィンドウの index 0 であり、復元の打ち切りには使わない。
  const burstOpen = pending.lastAt > 0 && Date.now() - pending.lastAt <= BURST_GAP_MS;
  if (tab.active && !burstOpen) {
    return false;
  }

  acceptRestoredTab(tab);
  return true;
};

export const recordNewSessionTab = (tabId: number) => {
  // onStartupのquery完了が後着しても、処理済みの通常タブを復元対象にしない。
  newTabs.add(tabId);
};

export const consumeSessionRestoreActivation = (windowId: number, tabId: number) => {
  const key = String(windowId);
  if (state.selecting?.[key]) {
    clearSelecting(windowId);
    persistState();
    return state.tabs[tabId] !== undefined;
  }
  const expected = state.activations[windowId];
  if (expected === undefined) {
    return false;
  }
  // 別タブへのユーザー操作が先に来た場合も解除し、その後の再選択を抑止しない。
  delete state.activations[windowId];
  persistState();
  return expected === tabId;
};

export const isSessionRestoreWindow = (windowId: number) =>
  Object.values(state.tabs).includes(windowId) ||
  (state.pending?.[String(windowId)]?.lastAt ?? 0) > 0;

export const noteBrowserEmpty = () => {
  if (state.browserEmpty && !state.pending && state.openWindowUntil === undefined) {
    return;
  }
  // 閉じている間は期限を始めない。次に開いたタブで再開ウィンドウを切る。
  state.browserEmpty = true;
  state.pending = undefined;
  state.openWindowUntil = undefined;
  persistState();
};

export const noteRestoreUserActivation = (windowId: number, tabId: number) => {
  const pending = state.pending?.[String(windowId)];
  if (!pending || state.tabs[tabId] !== undefined || pending.baselineIds.includes(tabId)) {
    return;
  }
  endWindow(windowId);
};

export const clearSessionRestoreTab = (tabId: number) => {
  newTabs.delete(tabId);
  const windowId = state.tabs[tabId];
  if (windowId === undefined) {
    return false;
  }
  const key = String(windowId);
  const pending = state.pending?.[key];
  const wasBaseline = pending?.baselineIds.includes(tabId) ?? false;
  const hasRestoredBeyond =
    pending !== undefined &&
    Object.entries(state.tabs).some(
      ([id, restoredWindowId]) =>
        restoredWindowId === windowId &&
        Number(id) !== tabId &&
        !pending.baselineIds.includes(Number(id)),
    );
  if (pending) {
    pending.baselineIds = pending.baselineIds.filter(id => id !== tabId);
  }
  delete state.tabs[tabId];
  const wasPlaceholderRemoval = wasBaseline && hasRestoredBeyond;
  if (state.activations[windowId] === tabId) {
    delete state.activations[windowId];
    if (wasPlaceholderRemoval && Object.values(state.tabs).includes(windowId)) {
      state.selecting = { ...state.selecting, [key]: true };
    } else {
      clearSelecting(windowId);
    }
  }
  // プレースホルダが消え、復元タブが届いた後は、直後の通常タブを待たずに配置する。
  if (wasPlaceholderRemoval) {
    endWindow(windowId);
    return true;
  }
  persistState();
  return false;
};

export const resetSessionRestoreState = () => {
  state = { tabs: {}, activations: {} };
  newTabs.clear();
  pendingStorageWrite = Promise.resolve();
};

const beginUnseenWindow = (tab: chrome.tabs.Tab) => {
  const key = String(tab.windowId);
  if (state.pending?.[key]) {
    return "pending";
  }
  const tabId = tab.id;
  if (tabId === undefined || windowHasRestoredTabs(tab.windowId)) {
    return "absent";
  }
  const now = Date.now();
  if (state.browserEmpty) {
    state.browserEmpty = false;
    state.openWindowUntil = now + REOPEN_PENDING_WINDOW_MS;
  }
  if (state.openWindowUntil === undefined || now > state.openWindowUntil) {
    return "absent";
  }
  const created: PendingRestoreWindow = {
    baselineIds: tab.active ? [tabId] : [],
    startedAt: now,
    windowMs: Math.max(0, state.openWindowUntil - now),
    lastAt: 0,
    batch: false,
  };
  state.pending = { ...state.pending, [key]: created };
  if (tab.active) {
    // index 0 のアクティブタブは移動しない。後続の復元だけを pending に残す。
    persistState();
    return "baseline";
  }
  return "pending";
};

const pendingWindowExpired = (pending: PendingRestoreWindow) => {
  const now = Date.now();
  if (pending.lastAt === 0) {
    return now - pending.startedAt > pending.windowMs;
  }
  return now - pending.lastAt > BURST_GAP_MS;
};

const acceptRestoredTab = (tab: chrome.tabs.Tab) => {
  const pending = state.pending?.[String(tab.windowId)];
  if (pending) {
    const alreadyBeyond = Object.entries(state.tabs).some(
      ([id, windowId]) => windowId === tab.windowId && !pending.baselineIds.includes(Number(id)),
    );
    if (!alreadyBeyond) {
      for (const id of pending.baselineIds) {
        newTabs.delete(id);
        if (state.tabs[id] === undefined) {
          state.tabs[id] = tab.windowId;
          if (state.activations[tab.windowId] === undefined) {
            state.activations[tab.windowId] = id;
          }
        }
      }
    }
    pending.lastAt = Date.now();
  }
  markSessionRestoreTabs([tab]);
  if (!pending) {
    return;
  }
  let restored = 0;
  for (const [id, windowId] of Object.entries(state.tabs)) {
    if (windowId === tab.windowId && !pending.baselineIds.includes(Number(id))) {
      restored += 1;
    }
  }
  const batch = restored >= 2;
  if (pending.batch === batch) {
    return;
  }
  pending.batch = batch;
  persistState();
};

const disqualifyingOpener = (openerId: number, pending: PendingRestoreWindow) =>
  newTabs.has(openerId) || pending.baselineIds.includes(openerId);

const recordStartupWindows = (tabs: StartupTab[]) => {
  const idsByWindow = new Map<number, number[]>();
  for (const tab of tabs) {
    if (tab.id === undefined) {
      continue;
    }
    const ids = idsByWindow.get(tab.windowId) ?? [];
    ids.push(tab.id);
    idsByWindow.set(tab.windowId, ids);
  }

  const now = Date.now();
  const hasMultiTabWindow = [...idsByWindow.values()].some(ids => ids.length > 1);
  if (!hasMultiTabWindow) {
    state.openWindowUntil = Math.max(state.openWindowUntil ?? 0, now + STARTUP_PENDING_WINDOW_MS);
  }

  const next: Record<string, PendingRestoreWindow> = {};
  for (const [windowId, ids] of idsByWindow) {
    const key = String(windowId);
    const existing = state.pending?.[key];
    if (existing) {
      // 進行中のバーストは、タブが増えた後着 snapshot でも残す。期限後は作り直さない。
      if (!pendingWindowExpired(existing) && (existing.lastAt > 0 || ids.length <= 1)) {
        next[key] = existing;
      }
      continue;
    }
    if (ids.length > 1) {
      continue;
    }
    const restoredBeyondSnapshot = Object.entries(state.tabs).some(
      ([id, restoredWindowId]) => restoredWindowId === windowId && !ids.includes(Number(id)),
    );
    if (restoredBeyondSnapshot) {
      continue;
    }
    next[key] = {
      baselineIds: ids,
      startedAt: now,
      windowMs: STARTUP_PENDING_WINDOW_MS,
      lastAt: 0,
      batch: false,
    };
  }
  for (const [key, pending] of Object.entries(state.pending ?? {})) {
    if (!next[key] && pending.lastAt > 0 && !pendingWindowExpired(pending)) {
      next[key] = pending;
    }
  }

  state.pending = Object.keys(next).length > 0 ? next : undefined;
};

const windowHasRestoredTabs = (windowId: number) => Object.values(state.tabs).includes(windowId);

const normalizePending = (pending: Record<string, PendingRestoreWindow> | undefined) => {
  if (!pending) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(pending).map(([windowId, entry]) => [
      windowId,
      {
        baselineIds: entry.baselineIds ?? [],
        startedAt: entry.startedAt ?? 0,
        windowMs: entry.windowMs ?? STARTUP_PENDING_WINDOW_MS,
        lastAt: entry.lastAt ?? 0,
        batch: entry.batch ?? false,
      },
    ]),
  );
};

const endWindow = (windowId: number) => {
  const key = String(windowId);
  if (!state.pending?.[key]) {
    return;
  }
  const pending = { ...state.pending };
  delete pending[key];
  state.pending = Object.keys(pending).length > 0 ? pending : undefined;
  persistState();
};

const clearSelecting = (windowId: number) => {
  const key = String(windowId);
  if (!state.selecting?.[key]) {
    return;
  }
  const selecting = { ...state.selecting };
  delete selecting[key];
  state.selecting = Object.keys(selecting).length > 0 ? selecting : undefined;
};

const persistState = () => {
  const sessionRestoreState: SessionRestoreState = {
    tabs: state.tabs,
    activations: state.activations,
  };
  if (state.pending && Object.keys(state.pending).length > 0) {
    sessionRestoreState.pending = state.pending;
  }
  if (state.browserEmpty) {
    sessionRestoreState.browserEmpty = true;
  }
  if (state.openWindowUntil !== undefined) {
    sessionRestoreState.openWindowUntil = state.openWindowUntil;
  }
  if (state.selecting && Object.keys(state.selecting).length > 0) {
    sessionRestoreState.selecting = state.selecting;
  }
  // 判定はメモリで同期的に行い、保存をタブ操作の前提にしない。
  pendingStorageWrite = pendingStorageWrite.finally(() =>
    chrome.storage.session.set({ sessionRestoreState }).catch(() => {}),
  );
};
