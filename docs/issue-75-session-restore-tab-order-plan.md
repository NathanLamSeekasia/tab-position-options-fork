# Plan: Fix Tab Order Reversal on Browser Startup / Session Restore (Issue #75)

## Context & Problem Summary

In [Issue #75](https://github.com/proshunsuke/tab-position-options-fork/issues/75), starting the browser (reported on Vivaldi with `New Tab = Right of the current tab`, and reproducible without `vidIQ Vision`) causes the order of restored tabs in each browser window to completely reverse on startup. Setting `New Tab = Default` avoids the reversal, and configuring only a YouTube URL rule reverses only YouTube tabs.

## Root Cause Analysis

1. **One-shot startup snapshot assumption:** Current session-restore protection in [src/state/initializer.ts](../src/state/initializer.ts), [src/tabs/loadingPage.ts](../src/tabs/loadingPage.ts), and [src/tabs/sessionRestoreDetector.ts](../src/tabs/sessionRestoreDetector.ts) calls `chrome.tabs.query({})` once during initial Service Worker startup (`initializeAllStates`) and `chrome.runtime.onStartup` (`handleLoadingPageStartup`), passing that snapshot to `markSessionRestoreTabs(tabs)`. This assumes every restored tab already exists before those initial `chrome.tabs.query({})` calls resolve, and that session restoration only happens when `chrome.storage.session` is empty at cold process start.
2. **Asynchronous startup restoration & warm-process session reopen:**
   - **Cold start with delayed UI/session restore (e.g., Vivaldi):** Chromium starts the profile, wakes the Service Worker, and fires `chrome.runtime.onStartup` before the browser UI finishes reading its session store and creating restored tabs. At snapshot time, `chrome.tabs.query({})` sees either `[]` or a single temporary placeholder tab `T_init` (`index: 0, active: true`) per window. Moments later, restored tabs `A, B, C, D, E` arrive sequentially via `chrome.tabs.onCreated` at indices `1..5`, after which `T_init` is removed.
   - **Warm-process reopen / post-startup window restore (e.g., macOS Dock reopen or Windows background-app keep-alive):** If the browser process remained alive after windows were closed, `chrome.storage.session` still holds the previous `sessionRestoreState` and `chrome.runtime.onStartup` does not fire when session windows are restored.
3. **Why `vidIQ Vision` was not the cause:** Having another extension installed only shifted extension host / startup timing in the reporter's profile; the underlying race is entirely in how post-snapshot restored tabs are classified.
4. **Exact reversal mechanism:** Because `isSessionRestoreTab(tabId)` returns `false` for `A, B, C, D, E`, [src/tabs/handleNewTab.ts](../src/tabs/handleNewTab.ts) treats each restored tab as a brand-new tab. While `T_init` (at index `0`) remains active, `calculateNewTabIndex("right", tabs, T_init.id)` returns `1` for every restored tab, moving each subsequent tab to index `1`: `[T_init, A]` -> `[T_init, B, A]` -> `[T_init, C, B, A]` -> `[T_init, D, C, B, A]` -> `[T_init, E, D, C, B, A]`. Removing `T_init` leaves `[E, D, C, B, A]`.

## Design Constraints & Non-Negotiable Principles

- **Immediate tab operations (zero flicker):** On the initialized path, normal new-tab positioning in [src/tabs/handleNewTab.ts](../src/tabs/handleNewTab.ts) must remain strictly synchronous before `chrome.tabs.move()` / `chrome.tabs.update()`. Do not add `await`, `chrome.tabs.query()`, or fixed delay timers ahead of tab movement.
- **Minimal permissions:** By default in [wxt.config.ts](../wxt.config.ts), only `"storage"` is a required permission (`"tabs"` and `"webNavigation"` are optional). Detection must rely on permissionless `chrome.tabs.Tab` fields (`id`, `windowId`, `index`, `active`, `pinned`, `discarded`, `status`, `openerTabId`) and session/window lifecycle state rather than requiring `tab.url` or `tab.pendingUrl`.
- **Service Worker restart resilience:** Any startup or restore-window state needed across events must be updated synchronously in memory and persisted asynchronously to `chrome.storage.session`, never blocking tab operations.
- **Preserve existing `#66` guarantees & E2E compatibility:**
  - Keep snapshot-based `markSessionRestoreTabs(tabs)` so tabs already present at startup remain protected even if their `onCreated` / `onActivated` events arrive late (`> 200 ms`) or after a Service Worker restart.
  - Never skip the user's first genuine new tab after startup (`Ctrl+T`, `+`, link click, or single programmatic `chrome.tabs.create` in E2E tests).
  - Do not misclassify mid-session E2E test setup helpers such as `createWindowWithTabs` in [e2e/utils/helpers.ts](../e2e/utils/helpers.ts) (which run after `clearExtensionStorage` has marked the session as an active non-startup session) as session-restore tabs.

## Step-by-Step Implementation Plan

### Step 1: Verify Exact Runtime Event Sequence in the Reproducing Browser

- Temporarily instrument `initializeAllStates`, `handleLoadingPageStartup`, `handleWindowCreated`, `handleNewTab`, `handleTabActivated`, and `handleTabRemoved` with [src/utils/debugLogger.ts](../src/utils/debugLogger.ts) (without adding manifest permissions and with Service Worker DevTools closed during reproduction).
- Confirm on startup reproduction:
  - Whether `chrome.storage.session` is empty (`isFirstRestoreInitialization === true`) and `chrome.runtime.onStartup` fires, or whether the browser process stayed warm (`tabSnapshot` empty when windows reopen).
  - Exact `chrome.tabs.Tab` fields at `tabs.onCreated` time (`discarded`, `status`, `pinned`, `active`, `openerTabId`, `index`, `windowId`) and whether a temporary initial tab `T_init` is created and later removed.
- Remove all temporary `debugLogger` calls and clear `debug_logs` before finalizing code changes.

### Step 2: Extend Session-Restore Detection in `src/tabs/sessionRestoreDetector.ts`

- Retain existing `markSessionRestoreTabs`, `isSessionRestoreTab`, `consumeSessionRestoreActivation`, `isSessionRestoreWindow`, and `clearSessionRestoreTab` semantics for snapshot-captured tabs.
- Add synchronous post-snapshot classification for `tabs.onCreated` tabs (e.g., `detectSessionRestoreTab(tab: chrome.tabs.Tab, context)`), invoked after `consumeExternalLinkTab(tab)` so extension-created external-link tabs are never treated as restored tabs:
  1. **Intrinsic restored-tab states (always synchronous, permissionless):** If a newly observed tab (`!newTabs.has(tab.id)`) arrives at `tabs.onCreated` with `tab.discarded === true`, `tab.status === "unloaded"`, or `tab.pinned === true`, immediately register it via `markSessionRestoreTabs([tab])` and return `true`.
  2. **Asynchronous startup & empty-session restore window / burst tracking:**
     - Record startup-restore eligibility in `SessionRestoreState` (persisted to `chrome.storage.session`) when `initializeSessionRestoreState()` sees a fresh browser session (`stored.sessionRestoreState === undefined`), when `chrome.runtime.onStartup` runs, or when tabs are created into a browser state that previously had zero open tabs across all windows (warm reopen after closing all windows).
     - If a window had `<= 1` tab in the initial startup snapshot (i.e., multi-tab restoration had not yet populated that window) and sequential `tabs.onCreated` events arrive for that window without a non-restored `openerTabId` (allowing `openerTabId` only when it points to another tab already marked as restored in the same session restore), mark those tabs (and any rapid consecutive tabs in the same restore burst, including the window's restored active tab) as session-restore tabs in `state.tabs` and `state.activations`.
     - End startup-restore eligibility for a window as soon as user interaction occurs (normal user tab activation after restore, link-opened tab from a non-restored tab, or post-burst idle threshold elapsed after at least one multi-tab restore batch has completed) so subsequent single `chrome.tabs.create` or `Ctrl+T` actions are positioned immediately.
  3. **Placeholder tab cleanup & late `onStartup` safety:**
     - Ensure `clearSessionRestoreTab(tabId)` in `handleTabRemoved` cleanly removes temporary startup placeholder tabs (`T_init`) and does not leave stale `state.activations[windowId]` pointing to a closed placeholder tab, allowing the true restored active tab in `windowId` to preserve its selection.

### Step 3: Update Tab, Activation, Popup, and Loading Page Handlers

- **[src/tabs/handleNewTab.ts](../src/tabs/handleNewTab.ts):** Replace the snapshot-only `isSessionRestoreTab(tabId)` check with the combined synchronous restore check (after `consumeExternalLinkTab(tab)` and `initializeAllStates()` if needed). When matched, call `markRestoredLoadingTab(tabId)`, trigger `void refreshWindowTabSnapshot(windowId)` without awaiting, and return before `handlePopupTabCreated`, `chrome.tabs.update`, or `chrome.tabs.move`.
- **[src/tabs/loadingPage.ts](../src/tabs/loadingPage.ts):** Notify `sessionRestoreDetector` when `handleLoadingPageStartup` (`chrome.runtime.onStartup`) runs so startup-restore state is refreshed even if the Service Worker had already initialized slightly earlier, and ensure post-snapshot restored tabs marked via `markRestoredLoadingTab(tabId)` do not trigger Loading Page URL rules during initial restore navigation.
- **[src/tabs/handleTabActivated.ts](../src/tabs/handleTabActivated.ts) & [src/tabs/popup.ts](../src/tabs/popup.ts):** Verify that post-snapshot restored tabs update `state.activations[windowId]` (when restored active or when a temporary `T_init` placeholder is replaced by the restored active tab) and `isSessionRestoreWindow(windowId)` so `Tab on Activate` and `Popup` rules do not reposition restored tabs or windows during startup.

### Step 4: Add Focused Unit Tests

- **[src/tabs/sessionRestoreDetector.test.ts](../src/tabs/sessionRestoreDetector.test.ts):**
  - Post-snapshot `tabs.onCreated` with `discarded: true`, `status: "unloaded"`, and `pinned: true` (without `"tabs"` permission / `url` undefined).
  - Asynchronous startup restoration where initial `markSessionRestoreTabs` receives `[]` or `[T_init]`, followed by sequential `[A, B, C, D, E]` creations (both lazy/discarded and non-discarded loading tabs, including restored `openerTabId` pointing to an earlier restored tab) and removal of `T_init`.
  - Service Worker restart mid-burst (`chrome.storage.session` round-trip).
  - Warm reopen when all windows were previously closed (`0` open tabs -> multi-tab window restored without `onStartup`).
  - Immediate eligibility of normal tabs after restore (`Ctrl+T` active tab, link click with non-restored `openerTabId`, single background tab after restore settles, and E2E reset via `markSessionRestoreTabs([])` after `resetSessionRestoreState()`).
- **[src/tabs/handler.test.ts](../src/tabs/handler.test.ts):**
  - Verify `handleNewTab` makes zero `chrome.tabs.move` or `chrome.tabs.update` calls across `[T_init, A, B, C, D, E]` under `New Tab = Right`, `Left`, `First`, `Open in background`, and URL rules, preserving `[A, B, C, D, E]` order once `T_init` closes, and then synchronously moves the next user-opened tab with no added pre-move `chrome.tabs.query` or `await`.

### Step 5: Add E2E Regression Coverage & Run Validation Suite

- **[e2e/specs/browser-startup-tab-order.spec.ts](../e2e/specs/browser-startup-tab-order.spec.ts) (and/or [e2e/specs/session-restore-activation.spec.ts](../e2e/specs/session-restore-activation.spec.ts)):**
  - Add an E2E test simulating asynchronous post-startup session restoration: initialize startup with only a single initial placeholder tab in the window, create 5 tabs `[A, B, C, D, E]` sequentially (including an active tab and URL-rule targets) with `New Tab = Right of the current tab`, close the placeholder tab, assert final tab order is `[A, B, C, D, E]` (not reversed), and assert the immediately following normal new tab is positioned right of the active tab.
- **Validation commands:**
  1. `npx wxt prepare && npm run typecheck`
  2. `npm run lint:check`
  3. `npm run test:unit`
  4. `npm run build && npx playwright test e2e/specs/browser-startup-tab-order.spec.ts e2e/specs/session-restore-activation.spec.ts e2e/specs/popup-session-restore.spec.ts e2e/specs/loading-page.spec.ts e2e/specs/new-tab-url-rules.spec.ts`

## Expected Files to Touch

| File | Purpose |
| --- | --- |
| [src/tabs/sessionRestoreDetector.ts](../src/tabs/sessionRestoreDetector.ts) | Add synchronous post-snapshot restore detection (`discarded`/`unloaded`/`pinned` + async startup / empty-session restore burst & placeholder handling) persisted in `chrome.storage.session` |
| [src/tabs/handleNewTab.ts](../src/tabs/handleNewTab.ts) | Use combined synchronous restore detection before tab positioning / backgrounding / popup checks |
| [src/tabs/loadingPage.ts](../src/tabs/loadingPage.ts) | Coordinate `onStartup` restore state refresh with post-snapshot restore detection |
| [src/tabs/sessionRestoreDetector.test.ts](../src/tabs/sessionRestoreDetector.test.ts) | Unit tests for post-snapshot async restore, intrinsic restore flags, SW restarts, and normal-tab boundary |
| [src/tabs/handler.test.ts](../src/tabs/handler.test.ts) | Unit tests verifying tab order preservation and synchronous move immediacy |
| [e2e/specs/browser-startup-tab-order.spec.ts](../e2e/specs/browser-startup-tab-order.spec.ts) | E2E regression test for Vivaldi-style asynchronous post-`onStartup` tab restoration |

## Risks & Open Questions to Confirm in Step 1

- **Cold start vs. warm-process reopen:** Confirm via Step 1 logging (or browser reproduction details) whether your environment hits cold-start delayed restoration (`onStartup` fires before tabs exist), warm-process reopen (all windows closed while browser stays running in macOS Dock / Windows tray, then reopened without `onStartup`), or both — Step 2 accounts for both paths.
- **Non-discarded restore timing:** Confirm the observed inter-tab `tabs.onCreated` interval when "Lazy Load Restored Tabs" is disabled vs. enabled so burst bounds neither cut off slow disk restores nor swallow rapid user shortcuts after startup.
