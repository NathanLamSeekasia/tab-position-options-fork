type StartupTab = { id?: number; windowId: number; active: boolean };
type PendingRestoreWindow = {
  baselineIds: number[];
  lastAt: number;
  batch: boolean;
};
type SessionRestoreState = {
  tabs: Record<string, number>;
  activations: Record<string, number>;
  pending?: Record<string, PendingRestoreWindow>;
  empty?: boolean;
  selecting?: Record<string, true>;
};

// 復元タブの onCreated は連続する。プレースホルダが無いとき、この間隔を超えた作成だけを通常タブにする。
// 判定は時刻の比較だけで、タブ移動の前に待ちは入れない。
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
    pending: restored?.pending,
    empty: restored?.empty,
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

  const pending = pendingWindow(tab.windowId);
  if (!pending) {
    return false;
  }

  const now = Date.now();
  const placeholderOpen = pending.baselineIds.length > 0;
  const burstOpen = pending.lastAt > 0 && (placeholderOpen || now - pending.lastAt <= BURST_GAP_MS);
  if (!placeholderOpen && pending.lastAt > 0 && now - pending.lastAt > BURST_GAP_MS) {
    endWindow(tab.windowId);
    return false;
  }
  if (tab.openerTabId !== undefined && disqualifyingOpener(tab.openerTabId, pending)) {
    return false;
  }
  if (tab.active && !burstOpen) {
    // 空のブラウザで最初に開くアクティブタブは、ユーザーの新しいウィンドウ。
    if (state.empty && pending.baselineIds.length === 0 && pending.lastAt === 0) {
      endWindow(tab.windowId);
    }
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
  state.empty === true ||
  state.pending?.[String(windowId)] !== undefined ||
  Object.values(state.tabs).includes(windowId);

export const noteBrowserEmpty = () => {
  if (state.pending && Object.keys(state.pending).length > 0) {
    return;
  }
  if (state.empty) {
    return;
  }
  state.empty = true;
  persistState();
};

export const noteRestoreUserActivation = (windowId: number, tabId: number) => {
  if (state.tabs[tabId] !== undefined || !state.pending?.[String(windowId)]?.batch) {
    return;
  }
  endWindow(windowId);
};

export const clearSessionRestoreTab = (tabId: number) => {
  newTabs.delete(tabId);
  const windowId = state.tabs[tabId];
  if (windowId === undefined) {
    return;
  }
  const key = String(windowId);
  const pending = state.pending?.[key];
  const wasBaseline = pending?.baselineIds.includes(tabId) ?? false;
  if (pending) {
    pending.baselineIds = pending.baselineIds.filter(id => id !== tabId);
  }
  delete state.tabs[tabId];
  if (state.activations[windowId] === tabId) {
    delete state.activations[windowId];
    if (Object.values(state.tabs).includes(windowId)) {
      state.selecting = { ...state.selecting, [key]: true };
    } else {
      clearSelecting(windowId);
    }
  }
  // プレースホルダが消え、複数タブの復元が済んだら、直後の通常タブを待たずに配置する。
  if (wasBaseline && pending?.batch) {
    endWindow(windowId);
    return;
  }
  persistState();
};

export const resetSessionRestoreState = () => {
  state = { tabs: {}, activations: {} };
  newTabs.clear();
  pendingStorageWrite = Promise.resolve();
};

const pendingWindow = (windowId: number) => {
  const key = String(windowId);
  const existing = state.pending?.[key];
  if (existing) {
    return existing;
  }
  if (!state.empty) {
    return undefined;
  }
  const created: PendingRestoreWindow = { baselineIds: [], lastAt: 0, batch: false };
  state.pending = { ...state.pending, [key]: created };
  return created;
};

const acceptRestoredTab = (tab: chrome.tabs.Tab) => {
  const pending = tab.windowId === undefined ? undefined : state.pending?.[String(tab.windowId)];
  if (pending) {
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

  const next: Record<string, PendingRestoreWindow> = {};
  for (const [windowId, ids] of idsByWindow) {
    if (ids.length > 1) {
      continue;
    }
    const key = String(windowId);
    const existing = state.pending?.[key];
    if (existing?.lastAt) {
      next[key] = existing;
      continue;
    }
    const restoredBeyondSnapshot = Object.entries(state.tabs).some(
      ([id, restoredWindowId]) => restoredWindowId === windowId && !ids.includes(Number(id)),
    );
    if (restoredBeyondSnapshot) {
      continue;
    }
    next[key] = { baselineIds: ids, lastAt: 0, batch: false };
  }
  for (const [key, pending] of Object.entries(state.pending ?? {})) {
    if (next[key] || !pending.lastAt) {
      continue;
    }
    const ids = idsByWindow.get(Number(key)) ?? [];
    if (ids.length <= 1) {
      next[key] = pending;
    }
  }

  state.pending = Object.keys(next).length > 0 ? next : undefined;
  state.empty = !state.pending && idsByWindow.size === 0 && Object.keys(state.tabs).length === 0;
};

const endWindow = (windowId: number) => {
  const key = String(windowId);
  if (state.pending?.[key]) {
    const pending = { ...state.pending };
    delete pending[key];
    state.pending = Object.keys(pending).length > 0 ? pending : undefined;
  }
  if (!state.pending) {
    state.empty = false;
  }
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
  if (state.empty) {
    sessionRestoreState.empty = true;
  }
  if (state.selecting && Object.keys(state.selecting).length > 0) {
    sessionRestoreState.selecting = state.selecting;
  }
  // 判定はメモリで同期的に行い、保存をタブ操作の前提にしない。
  pendingStorageWrite = pendingStorageWrite.finally(() =>
    chrome.storage.session.set({ sessionRestoreState }).catch(() => {}),
  );
};
