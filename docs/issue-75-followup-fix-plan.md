# Follow-Up Plan: Harden Post-Snapshot Session Restore State Machine (After `8fe03a3`)

## Context & Goal

Commit `8fe03a3b06b872d88c961e9d8113309913e48b48` implemented the initial fix from [issue-75-session-restore-tab-order-plan.md](./issue-75-session-restore-tab-order-plan.md), adding intrinsic restored-tab checks (`discarded`, `status === "unloaded"`, `pinned`) and placeholder/burst tracking in [src/tabs/sessionRestoreDetector.ts](../src/tabs/sessionRestoreDetector.ts). While it preserves synchronous tab-move immediacy and fixes default lazy-discarded tabs in a single window, verification identified five concrete state-machine bugs and gaps that must be resolved before shipping.

## Summary of the 5 Bugs to Fix

1. **Bug #1 (Blocker — 1-tab normal startup regression):** When a user starts the browser normally with 1 tab (e.g., "Open the New Tab page" on startup or a 1-tab session), `recordStartupWindows` creates `state.pending[windowId]` with `baselineIds: [tab1]` and no expiration. Because `tab1` is a real tab that remains open and `noteRestoreUserActivation` ignores windows where `batch === false`, `state.pending[windowId]` never clears. Opening a single background tab without `openerTabId` (such as middle-clicking a bookmark) gets misclassified as a restored tab, sets `pending.lastAt > 0` while `batch` stays `false`, and makes `burstOpen = pending.lastAt > 0 && (placeholderOpen || now - pending.lastAt <= BURST_GAP_MS)` permanently `true` — causing subsequent `Ctrl+T` foreground tabs to also be swallowed as restored tabs.
2. **Bug #2 (High — Empty-snapshot cold start & warm reopen fail on real windows):** In Chromium and Vivaldi, the first tab (`index: 0`) created in any new window always has `tab.active === true`. When `state.empty === true` (from `commitStartupSnapshot([])` or `noteBrowserEmpty()`), `detectSessionRestoreTab` hits `if (tab.active && !burstOpen)` and calls `endWindow(tab.windowId)`, immediately deleting `state.pending` and clearing `state.empty` before the remaining restored tabs `T1..Tn` arrive. In addition, `noteBrowserEmpty()` runs when the last window closes rather than when the user later reopens the browser, so any reopen window timer must start on the first reopened tab rather than on window closure.
3. **Bug #3 (High — Multi-window startup restore misses `Window 2+`):** If `Window 1` already has its placeholder tab when `commitStartupSnapshot` runs, `idsByWindow.size === 1` sets `state.empty = false`, so `pendingWindow(windowId)` returns `undefined` for `Window 2`, `Window 3`, etc. created asynchronously afterward during the same startup restore.
4. **Bug #4 (High — Closing placeholder `T_init` triggers `Activate Tab After Tab Closing` & `Tab on Activate`):** [src/tabs/handleTabRemoved.ts](../src/tabs/handleTabRemoved.ts) calls `clearSessionRestoreTab(tabId)` and then runs normal active-tab close handling on `T_init`. When `Activate Tab After Tab Closing` is not `"default"`, closing `T_init` arms `pendingCloseTarget`, calls `chrome.tabs.update(nextActiveTabId, { active: true })`, and invokes `moveActivatedTab`, overriding the restored active tab selection and potentially moving a restored tab. Conversely, setting `state.selecting` whenever any restored active tab closes later in a session can suppress `Tab on Activate` on a normal user `Ctrl+W`.
5. **Bug #5 (Medium — Mid-burst `onStartup` snapshot wipes out `state.pending`):** If `initializeAllStates()` records `state.pending[windowId]` on `[T_init]` and `handleLoadingPageStartup()` resolves its `chrome.tabs.query({})` mid-burst after the first restored tab arrives (`ids.length >= 2`), both loops in `recordStartupWindows` skip `ids.length > 1` and delete `state.pending[windowId]` while remaining restored tabs are still arriving.

## Design Constraints

- **Strict synchronous immediacy:** Keep all checks in [src/tabs/handleNewTab.ts](../src/tabs/handleNewTab.ts), [src/tabs/handleTabActivated.ts](../src/tabs/handleTabActivated.ts), and [src/tabs/handleTabRemoved.ts](../src/tabs/handleTabRemoved.ts) synchronous in memory on the initialized path, with zero added `await`, `chrome.tabs.query()`, or timers before `chrome.tabs.move()` / `chrome.tabs.update()`.
- **Permissionless operation:** Continue relying only on standard permissionless `chrome.tabs.Tab` fields (`id`, `windowId`, `index`, `active`, `pinned`, `discarded`, `status`, `openerTabId`).
- **Session storage persistence:** Persist updated `SessionRestoreState` fields asynchronously to `chrome.storage.session` so Service Worker restarts mid-restore retain exact state.
- **Zero E2E regressions:** Preserve popup conversion after startup in [e2e/specs/popup-session-restore.spec.ts](../e2e/specs/popup-session-restore.spec.ts), immediate post-restore background tab positioning in [e2e/specs/browser-startup-tab-order.spec.ts](../e2e/specs/browser-startup-tab-order.spec.ts), and mid-session test setup via `createWindowWithTabs` after `clearExtensionStorage`.

## Step-by-Step Implementation Plan

### Step 1: Redesign `SessionRestoreState` Window & Burst Lifecycle in `src/tabs/sessionRestoreDetector.ts`

1. **Add bounded timestamps to `PendingRestoreWindow` and `SessionRestoreState`:**
   - Extend `PendingRestoreWindow` to `{ baselineIds: number[]; startedAt: number; windowMs: number; lastAt: number; batch: boolean }`.
   - Define explicit time bounds: `STARTUP_PENDING_WINDOW_MS = 5000`, `REOPEN_PENDING_WINDOW_MS = 1500`, and `BURST_GAP_MS = 500` (used purely for synchronous `Date.now()` comparisons, never delaying tab operations).
   - Replace fragile `empty?: boolean` handling with:
     - `browserEmpty?: boolean` — set by `noteBrowserEmpty()` when all tabs across all windows close, with no premature expiry while the browser stays closed.
     - `openWindowUntil?: number` — timestamp allowing newly created unseen windows (`Window 2+` during startup, `Window 1+` on empty startup snapshot, or `Window 1+` right after `browserEmpty` transitions on reopen) to initialize a `PendingRestoreWindow`.
2. **Fix Bug #1 (Enforce `BURST_GAP_MS` & expire idle 1-tab startup windows):**
   - Change `burstOpen` in `detectSessionRestoreTab` from `pending.lastAt > 0 && (placeholderOpen || now - pending.lastAt <= BURST_GAP_MS)` to strictly `pending.lastAt > 0 && now - pending.lastAt <= BURST_GAP_MS`.
   - When `pending.lastAt === 0` and `now - pending.startedAt > pending.windowMs`, call `endWindow(tab.windowId)` and return `false`.
   - When `pending.lastAt > 0` and `now - pending.lastAt > BURST_GAP_MS`, call `endWindow(tab.windowId)` and return `false` even if `baselineIds` is still open.
   - In `noteRestoreUserActivation(windowId, tabId)`, remove the `!state.pending?.[String(windowId)]?.batch` guard so activating any non-restored tab (`state.tabs[tabId] === undefined`) immediately calls `endWindow(windowId)`.
3. **Fix Bugs #2 & #3 (Handle first `active: true` tab in new startup / warm-reopen / multi-window restores):**
   - In `recordStartupWindows(tabs)`: if `tabs` has no multi-tab window (`ids.length > 1`) yet (i.e., `tabs` is empty or every window has `<= 1` placeholder tab), set `state.openWindowUntil = Math.max(state.openWindowUntil ?? 0, now + STARTUP_PENDING_WINDOW_MS)`.
   - When `detectSessionRestoreTab(tab)` sees a tab in a `windowId` that has no existing `pending` entry and has not already been populated by prior `state.tabs` or `newTabs`:
     - If `state.browserEmpty === true`, transition `state.browserEmpty = false` and set `state.openWindowUntil = now + REOPEN_PENDING_WINDOW_MS`.
     - If `state.openWindowUntil !== undefined && now <= state.openWindowUntil`:
       - If `tab.active === true` (the mandatory first active tab at `index: 0` of a newly created Chromium/Vivaldi window), create `state.pending[key] = { baselineIds: [tabId], startedAt: now, windowMs, lastAt: 0, batch: false }`, persist state, and return `false` **without** calling `endWindow`. Because a 1-tab window at `index: 0` neither moves nor deactivates in `handleNewTab`, normal single-tab windows and popups (including `popup-session-restore.spec.ts`) behave normally if no restore burst follows.
       - If `tab.active === false`, create `state.pending[key] = { baselineIds: [], startedAt: now, windowMs, lastAt: 0, batch: false }` and proceed to `acceptRestoredTab(tab)` so synthetic/background-first tests also continue to pass.
   - In `acceptRestoredTab(tab)`: when the first restored tab beyond `baselineIds` arrives in `pending`, promote any `pending.baselineIds` IDs out of `newTabs` (`newTabs.delete(id)`) into `state.tabs[id] = tab.windowId` (and `state.activations[tab.windowId] ??= id` if no restored active tab has been recorded yet) so that `T0` / `T_init` is tracked as part of the restored window.
   - Keep `isSessionRestoreWindow(windowId)` scoped to windows that actually have restored tabs (`Object.values(state.tabs).includes(windowId)`) or a startup-snapshot baseline (`state.pending?.[String(windowId)]` from startup snapshot or `lastAt > 0`), so newly opened user popup windows after startup (`popup-session-restore.spec.ts`) are still converted into tabs.
4. **Fix Bug #4 (Return placeholder-removal signal from `clearSessionRestoreTab` & scope `selecting`):**
   - Update `clearSessionRestoreTab(tabId)` to detect whether `tabId` is a baseline placeholder closing after at least one restored tab arrived in that window (`wasBaseline && hasRestoredBeyondBaseline`).
   - Only set `state.selecting[key] = true` when `wasPlaceholderRemoval` is `true` and `state.activations[windowId] === tabId`, preventing `state.selecting` from firing on a manual `Ctrl+W` later in the session.
   - Return `wasPlaceholderRemoval` (`boolean`) from `clearSessionRestoreTab(tabId)`.
5. **Fix Bug #5 (Preserve active mid-burst `pending` entries in `recordStartupWindows`):**
   - In `recordStartupWindows(tabs)`, if `state.pending?.[key]` already exists with `existing.lastAt > 0 && now - existing.lastAt <= BURST_GAP_MS`, preserve `existing` in `next[key]` even when `ids.length > 1` so a late `onStartup` `chrome.tabs.query({})` resolving mid-burst cannot drop an in-progress window restore.

### Step 2: Guard Placeholder Closure in `src/tabs/handleTabRemoved.ts`

- Capture `const isRestorePlaceholderRemoval = clearSessionRestoreTab(tabId);` at the start of [src/tabs/handleTabRemoved.ts](../src/tabs/handleTabRemoved.ts).
- When `isRestorePlaceholderRemoval` is `true`:
  - Still execute state cleanup (`clearLoadingTab(tabId)`, `clearPopupTab(tabId)`, `cleanupTabData(windowId, tabId)`, `removeTabFromSnapshot(windowId, tabId)`), check `if (getAllTabIds().length === 0) noteBrowserEmpty()`, and call `if (!removeInfo.isWindowClosing) void refreshWindowTabSnapshot(windowId)`.
  - Return early **before** computing/applying `nextActiveTabId`, `recordPendingCloseTarget`, `applyPendingCloseTargetActivation`, or `moveActivatedTab`, so closing `T_init` never hijacks the restored active tab or triggers `Tab on Activate`.

### Step 3: Expand Unit Tests in `src/tabs/sessionRestoreDetector.test.ts` and `src/tabs/handler.test.ts`

- **[src/tabs/sessionRestoreDetector.test.ts](../src/tabs/sessionRestoreDetector.test.ts):**
  - **Bug #1 regression test:** `commitStartupSnapshot([{ id: 1, windowId: 1, active: true }])` where Tab `1` never closes -> after `STARTUP_PENDING_WINDOW_MS`, a background bookmark tab (`active: false, openerTabId: undefined`) returns `false`; and even if a single background tab arrived before `STARTUP_PENDING_WINDOW_MS`, after `BURST_GAP_MS` subsequent `Ctrl+T` (`active: true`) and background tabs return `false`. Also verify `noteRestoreUserActivation` on a non-restored tab immediately ends `pending` even when `batch === false`.
  - **Bug #2 real-window test:** `commitStartupSnapshot([])` and `noteBrowserEmpty()` (including reopening 10 minutes after `noteBrowserEmpty()`) where the first tab in the window has `active: true` (`index: 0`), followed within `BURST_GAP_MS` by `[T1, T2, T3(active: true), T4]` -> all `T1..T4` return `true` and `T0` is promoted into `state.tabs`; whereas a single `active: true` tab followed by `Ctrl+T` (`active: true`) returns `false`.
  - **Bug #3 multi-window test:** `commitStartupSnapshot([{ id: 1, windowId: 1, active: true }])` followed `400 ms` later by `Window 2` (`windowId: 2`) creating `[T2_0(active: true), T2_1, T2_2, T2_3]` -> both `Window 1` and `Window 2` preserve restored tabs, while a popup window with a single `active: true` tab is not suppressed.
  - **Bug #4 `selecting` scoping test:** Closing an active restored tab manually after restore has ended returns `false` from `clearSessionRestoreTab` and does not set `state.selecting`.
  - **Bug #5 mid-burst `onStartup` test:** `commitStartupSnapshot([T_init])` -> `detectSessionRestoreTab(T1)` (`true`) -> `commitStartupSnapshot([T_init, T1])` mid-burst -> `detectSessionRestoreTab(T2)` still returns `true`.
- **[src/tabs/handler.test.ts](../src/tabs/handler.test.ts):**
  - Add a test with `afterTabClosing.activateTab: "last"` and `tabOnActivate.behavior: "first"` during `[T_init(active), A, B, C(active), D]` restoration followed by `handleTabRemoved(T_init.id, { windowId: 1, isWindowClosing: false })` and `handleTabActivated({ windowId: 1, tabId: C.id })`: assert zero `chrome.tabs.update` and zero `chrome.tabs.move` calls occur during placeholder removal and restored active selection, while closing a normal active tab afterward still activates `"last"`.

### Step 4: Expand E2E Coverage & Run Full Verification

- **[e2e/specs/browser-startup-tab-order.spec.ts](../e2e/specs/browser-startup-tab-order.spec.ts):**
  - Extend or add an E2E case covering **multi-window** post-startup restoration (`Window 1` present at `onStartup` with placeholder, `Window 2` created asynchronously after `onStartup`) with `New Tab = Right of the current tab`, `Activate Tab After Tab Closing = Last Tab`, and `Tab on Activate = First`, asserting both windows preserve exact tab order and restored active tabs when placeholders close, and subsequent normal tabs move immediately.
- **Validation commands:**
  1. `npm run typecheck`
  2. `npm run lint:check`
  3. `npm run test:unit`
  4. `npm run build && npx playwright test e2e/specs/browser-startup-tab-order.spec.ts e2e/specs/session-restore-activation.spec.ts e2e/specs/popup-session-restore.spec.ts e2e/specs/loading-page.spec.ts e2e/specs/new-tab-url-rules.spec.ts e2e/specs/tab-closing-behavior.spec.ts e2e/specs/tab-on-activate.spec.ts e2e/specs/multi-window-behavior.spec.ts`

## Expected Files to Touch

| File | Purpose |
| --- | --- |
| [src/tabs/sessionRestoreDetector.ts](../src/tabs/sessionRestoreDetector.ts) | Fix Bugs #1, #2, #3, #4 (`selecting` & placeholder return value), and #5 via bounded `PendingRestoreWindow`, `browserEmpty` / `openWindowUntil` transitions, baseline promotion, and mid-burst preservation |
| [src/tabs/handleTabRemoved.ts](../src/tabs/handleTabRemoved.ts) | Fix Bug #4 by skipping `Activate Tab After Tab Closing` and `Tab on Activate` when removing a session-restore baseline placeholder |
| [src/tabs/sessionRestoreDetector.test.ts](../src/tabs/sessionRestoreDetector.test.ts) | Unit tests for all 5 bug scenarios and boundary conditions |
| [src/tabs/handler.test.ts](../src/tabs/handler.test.ts) | Unit test for placeholder removal with `afterTabClosing` + `tabOnActivate` enabled |
| [e2e/specs/browser-startup-tab-order.spec.ts](../e2e/specs/browser-startup-tab-order.spec.ts) | E2E regression test for multi-window post-startup restore + placeholder close with `afterTabClosing` / `tabOnActivate` |
