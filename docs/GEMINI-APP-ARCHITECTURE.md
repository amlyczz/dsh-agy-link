# Gemini App (Task Mode) Cross-Platform Architecture

> **Status: Experimental / Off by Default.** Gemini App's built-in Task Mode harness is significantly weaker than native `agy` CLI for coding tasks and relies on fragile desktop UIA selectors. It stays disabled by default (`enabled: false`), hidden from the account grid and add-account modal until opted in under **Features & UI → Experimental**, and is retained for users who want to test it or community contributors iterating on it.

## 1. Overview & Design Principles

This document specifies how **Gemini App (Task Mode)** is integrated into `dsh-agy-link` as a first-class, peer channel alongside `Antigravity (agy CLI)` — with multi-account pooling, per-account proxy isolation, cooldown/failover, and native DSH integration.

### Core Guardrails
1. **Strict Decoupling from `agy`**: Zero `if (isGeminiApp)` branching inside `AgyAdapter` or `AccountPoolManager`. Gemini App lives in its own modular vertical (`common`, `domain/gemini-app`, `runtime/gemini-app`, `provider/gemini-app`, `features/gemini-app`, `transport/http/routes/gemini-app`, `client/sections/gemini-app`).
2. **Modular Monolith Compliance**: Strictly respects `scripts/check-architecture.mjs` (one-way DAG, zero cycles, zero ratchet regressions) and `scripts/check-budgets.mjs` (files <= 600 lines, functions/methods <= 120 lines, test files <= 600 lines, no grab-bag filenames).
3. **Zero-Cost Opt-In**: When `geminiApp.enabled` is `false` (default), no provider is registered, no proxy gateway binds a port, and no desktop process is probed.
4. **No Private API Reverse-Engineering**: Never extracts OAuth tokens from `Gemini.app`, scrapes browser cookies, or calls undocumented `gemini.google.com` RPCs.

---

## 2. Cross-Platform Capability Negotiation

Instead of branching on `process.platform` across business logic, every platform backend implements `GeminiDesktopDriver` and advertises a `DriverCapabilities` manifest at runtime:

| Platform | Driver | Execution Mode | Local Folder Support | Multi-Account Strategy |
| --- | --- | --- | --- | --- |
| **macOS** (Apple Silicon, 15+) | `MacOsGeminiDriver` | Native `/Applications/Gemini.app` (`com.google.GeminiMacOS`) driven by the system `osascript` Accessibility bridge — no third-party binary; falls back to `open -g -a` when the app is not running | Native Connected Folders (deepest authorized repo mount) | Single-instance slot hot-switch + dynamic upstream proxy gateway (or optional Remote VM Worker) |
| **Windows** | `WindowsGeminiDriver` | Native `Gemini.exe` inside kernel-isolated Win32 desktop (`WinSta0\DshGeminiBg`, zero focus steal) with pure C# 5 UIA native chat/thinking/Markdown reader, `session-threads.json` persistence, `Usage limits` scraping, and `TryApprovePendingAuth` | Native Connected Folders (or `Connect Folders · Allow` auto-approval); `Gemini.exe 1.29.2` blocks `--proxy-server` | Versioned `app-X.Y.Z\Gemini.exe` with `--user-data-dir` + isolated `LOCALAPPDATA`, proxy via `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` env vars + `Config\sys_preferences.json` |
| **Linux / Any OS** | `RemoteGeminiWorkerDriver` | HTTP + SSE over LAN/loopback (Bearer token auth) | Path-mapped shared workspace (VirtioFS / SMB / rsync) | Dedicated remote macOS/Windows/VM worker per account (true parallel multi-IP) |

---

## 3. Two-Level Locking & Identity-RefCounted Slot Lease

Borrowing the proven `CredentialSlot` pattern from `src/domain/credentials/slot.ts`, Gemini App scheduling splits concurrency into two orthogonal locks (`src/domain/gemini-app/slot.ts`):

1. **`identitySlot` (Ref-Counted Identity Lease)**:
   - **Same-Account Fast Path**: When the active slot already holds the target account and no cross-account switch is pending, concurrent tasks immediately increment `holders` up to `maxConcurrentTasks` (official Task Mode limit: 15).
   - **Cross-Account Serialized Handoff**: A request targeting Account B registers a `switchPending` barrier (preventing new Account A tasks from starving the switch), waits for Account A's active leases to drain (or reaches a safe switch boundary), atomically switches the active identity + upstream proxy, and wakes all queued Account B waiters together.
2. **`dispatchLock` (Short-Lived UI Submission Mutex, ~3-6s)**:
   - Held **only** during the brief UI dispatch step (opening a task, attaching the folder, submitting the handoff prompt), then released immediately. Long-running tasks (minutes) execute concurrently without blocking subsequent dispatches.

---

## 4. Zero-Restart Dynamic Upstream Proxy Gateway

Desktop apps cannot swap `HTTPS_PROXY` per child process without restarting. For single-instance macOS/Windows setups, `src/runtime/net/dynamic-proxy-gateway.ts` runs a lightweight loopback proxy (HTTP CONNECT + SOCKS5):
- The user's system proxy (Clash / Surge / Mihomo / Proxifier) routes `Gemini` process traffic to `127.0.0.1:<port>` with one static rule.
- On every cross-account handoff, the slot coordinator invokes `onProxySwitch(account.proxyUrl)` to atomically swap the gateway's upstream target and reset idle upstream sockets — achieving per-account egress IP isolation with zero app restarts.

---

## 5. Passive Health State Machine & Fault Isolation

Because `Gemini.app` does not expose a `/usage` quota API, health and rotation rely on structured passive signals (`src/domain/gemini-app/handoff-contract.ts` & `pool.ts`):

- **Account-Scoped Faults** (`RATE_LIMITED`, `QUOTA_EXHAUSTED`, `AUTH_REQUIRED`): Apply cooldown or auth-required flag **only** to that account and automatically fail over to the next eligible account.
- **Environment-Scoped Faults** (`DRIVER_UNAVAILABLE`, `PERMISSION_DENIED`, `UI_SELECTOR_DRIFT`, `PROXY_GATEWAY_ERROR`): **Trip circuit immediately without rotating or punishing healthy accounts.**
- **Takeover Pause** (`TAKEOVER_REQUIRED`): Task pauses in `awaiting_takeover` state (not counted as a failure, does not rotate). DSH renders a takeover prompt card that focuses the desktop window on click so the user can approve the action.

---

## 6. File-Based Handoff Contract (Event-Driven & Git-Clean)

- One **stable** directory per workspace: `<workdir>/.gemini-handoff/`. Gemini.app grants folder access per directory, so a per-job subdirectory would raise a permission dialog on every task; job-scoped FILE names keep concurrent jobs apart:
  - `prompt-<job-id>.md` — structured task prompt & output contract (avoids clipboard/input truncation).
  - `progress-<job-id>.jsonl` — append-only incremental status events watched via `fs.watch` (<50ms latency, near-zero CPU).
  - `result-<job-id>.md` — final lossless Markdown deliverable.
  - `cleanupHandoffJob()` deletes only that job's three files, never the shared directory.
- `.gemini-handoff/` is added strictly to `.git/info/exclude` (never mutating tracked `.gitignore`).
- The first dispatch in a workspace raises Gemini.app's own folder-access dialog once; approving it is a user action the driver never performs silently.

---

## 6b. Model Lineup & Route Ownership

- `src/common/gemini-app-models.ts` is the ONLY place naming desktop models: `gemini-helium` (日常帮助), `gemini-4-neon` (更深入的分析), `gemini-4-carbon` (代码和复杂工作), with legacy `gemini-4-hydrogen` recognized for older macOS builds and existing history. The provider adapter, the console model catalog and the dispatch guard all read it.
- Model ids are shared with the `agy` catalog, so a session keeps its model memory and history when it switches channels.
- `GeminiAppConfig.active` is the single Gemini-family ownership flag: **设为当前** on a Gemini App card sets it (and hides the OAuth cards' 当前使用), making an OAuth account active clears it, disabling the channel clears it. While it is set, `AgyAdapter.stream()` delegates Gemini-family chat turns to `GeminiTaskAdapter` instead of spawning the CLI.

---

## 7. Phased Rollout

- **Phase 1 (Current)**: `common/gemini-app-types.ts`, `domain/gemini-app/*` (handoff contract, pool state machine, two-level slot coordinator), `runtime/gemini-app/driver.ts` interface/registry, and full offline unit tests.
- **Phase 2**: `MacOsGeminiDriver` + `handoff-watcher` + peer `GeminiTaskAdapter` + Takeover card integration.
- **Phase 3**: `dynamic-proxy-gateway`, multi-account hot-switching, HTTP routes (`/plugins/agy-link/gemini-app/*`), and 4-tab console UI section.
- **Phase 4**: `WindowsGeminiDriver` (auto-probing Task/Chat) and `RemoteGeminiWorkerDriver` (LAN / Apple Silicon VM worker pool).
