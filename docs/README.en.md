<h1 align="center">🛰️ dsh-agy-link</h1>

<p align="center">
  <b>DeepSeek Harness × Google Antigravity / Gemini App / Gemini API Key</b> — unified multi-credential pooling and native bridge for DSH
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-agy-link"><img src="https://img.shields.io/npm/v/dsh-agy-link?color=cb3837&label=npm&logo=npm" alt="npm"/></a>
  <a href="https://www.npmjs.com/package/dsh-agy-link"><img src="https://img.shields.io/npm/dm/dsh-agy-link?color=2563eb&label=downloads" alt="npm downloads"/></a>
  <a href="https://github.com/amlyczz/dsh-agy-link/stargazers"><img src="https://img.shields.io/github/stars/amlyczz/dsh-agy-link?style=flat&logo=github&color=f59e0b" alt="GitHub stars"/></a>
  <a href="https://github.com/amlyczz/dsh-agy-link/network/members"><img src="https://img.shields.io/github/forks/amlyczz/dsh-agy-link?style=flat&logo=github" alt="GitHub forks"/></a>
  <a href="https://github.com/amlyczz/dsh-agy-link/actions/workflows/ci.yml"><img src="https://github.com/amlyczz/dsh-agy-link/actions/workflows/ci.yml/badge.svg" alt="CI"/></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.0-red.svg" alt="License: MITNC-1.0"/></a>
  <img src="https://img.shields.io/badge/node-%3E%3D24-green" alt="node"/>
  <img src="https://img.shields.io/badge/agy-%3E%3D1.5-purple" alt="agy >=1.5"/>
</p>

<p align="center">
  <b>🌐 Language:</b>
  <a href="../README.md">中文</a> ·
  English ·
  <a href="./CONFIGURATION.md">Configuration</a> ·
  <a href="./ARCHITECTURE.md">Architecture</a> ·
  <a href="./SECURITY-NOTES.md">Security</a>
</p>

---

Bring **Google Antigravity, Gemini App, Gemini API Keys, and related channels into DeepSeek Harness (DSH)** through a unified multi-credential pool and the official, unmodified `agy` CLI: drag-to-reorder card scheduling, streaming, thinking, rich native tool cards, Generative UI embeds, 1M physical context metering, in-GUI OAuth login, per-family multi-account pooling with automatic failover, CLI-first multi-bucket quota tracking (5h rolling + 7d weekly), in-chat and CLI image generation, and multi-account ecosystem sync.

<p align="center">
  <img src="./assets/console.png" alt="Antigravity 4-tab console — multi-account pool, 3-tier waterfall routing, and multi-bucket quota bars" width="760" />
</p>
<p align="center">
  <img src="./assets/model-picker.png" alt="Antigravity (agy CLI) model list in the DSH model picker" width="240" />
  &nbsp;&nbsp;
  <img src="./assets/models-orchestrator.png" alt="Models & Orchestrator Planner/Executor settings tab" width="520" />
</p>
<p align="center">
  <img src="./assets/settings.png" alt="Features & UI tab: /tsl, image generation, /atw side questions, /a* quick commands, and UI toggles" width="380" />
  &nbsp;&nbsp;
  <img src="./assets/runtime-ecosystem.png" alt="Runtime & Ecosystem tab: ACP stats, reverse MCP bridge, ecosystem sync, and conversation storage" width="380" />
</p>
<p align="center">
  <img src="./assets/btw-dock.png" alt="/atw streaming read-only side-question dock card above the composer" width="440" />
  &nbsp;&nbsp;
  <img src="./assets/orchestration.png" alt="Orchestrator right-sidebar view: seats, plan, checklist, subagents, and 1M context metering" width="310" />
</p>
<p align="center">
  <img src="./assets/token-usage.png" alt="Native context cache and token usage breakdown" width="330" />
  &nbsp;&nbsp;
  <img src="./assets/context-metering.png" alt="1M physical context metering breakdown" width="310" />
</p>

---

## ✨ Features

| | |
| --- | --- |
| 🤖 **Antigravity models, 4-tab console & Orchestrator** | Syncs the `agy 1.6.x` lineup (`Gemini Helium`, `Gemini 4 Neon / Carbon / Hydrogen`, unified `Orchestrator` row with per-account wire-slug selection, `Claude Opus/Sonnet 5.5`), tick-list allow-list (`selectedModels`), `poolWideCatalog` routing, `--effort` refusal learning, family-branded active card borders, and Planner/Executor overrides across the 4-tab console. |
| 🔁 **3-tier waterfall & per-family multi-account pool** | Supports `google_pool`, `pool_fallback`, and multi-key `gemini_api_key` modes with `expiry_first` or mixed `manual_order` (`credentialOrder`), AI Credits overage (`useG1Credits` / `/agy credits`), banked quota resets (`/agy reset-card`), `RoutingChangeBus` live wake-up, independent `Gemini`/`Claude` family pins/cooldowns, isolated HOMEs + proxies, Windows `agy 1.5.30+` / `1.6.4` unified credential slot leases, and macOS `macFileAuthOnly` with boot-id hygiene. |
| 📊 **CLI-first quota console & busy deferral** | Prefers `agy -p /usage` (`quotaViaCli: true`) with official summary fallback; tracks 5h rolling and 7d weekly buckets, reconciles mid-window quota refills, auto-defers background refreshes while turns are active, and drives host-backed `WarmupStatusBar`. |
| 🛡️ **4 permission modes, ACP steer, multi-folder & MCP bridge** | `permissionMode` supports `skip`, `auto`, `accept-edits`, and `plan` (`/aplan` enforces one-shot read-only); defaults to persistent `agy acp` stdio pool with **native mid-turn ACP steer**, async hold for background tasks/subagents/swarms, **DSH v0.4 multi-folder workspaces**, **SSH/WSL Execution Host (`host: 'independent'`)** support, cross-session `conversationId` collision guards, and warm-cache preservation across `dsh-live-compact` pruning and `@restregular/dsh-memory` recalls; reverse MCP bridge supports `mcpConfigScope: 'acp'`, `host-only` basic-tool filtering (including Windows `win_bash`), `mcpNativeWeb` (native AGY web search/fetch), tool-name compression, `mcpSchemaDoctor`, and `askQuestionBridge`. |
| 🃏 **Extended tool cards & Generative UI** | Native Terminal/Diff/Read/Search/MCP cards (with `alwaysLoad` byte cap, `React.memo` caching, and `run_code` unwrapping) plus dedicated cards for `swarm`, `run_workflow`, `schedule`, `manage_task`, subagent lifecycle, `image-generator`, and DevTools; strips agy status envelopes, decodes MCP `CallToolResult` payloads (inline images included), includes an O(N) streaming URL circuit breaker against runaway search links, and renders `<agent-embed>` HTML widgets inside strict-CSP sandboxed `<iframe>`s. |
| 🧭 **Orchestrator page (right sidebar)** | A dedicated “Orchestration” page plus a session-panel activity (merged into the “Show session panel” area, rendered like a running native subagent in the session island and activity list; falls back to the header chip on hosts without the activity service): seat cards (planner / executor with model, call count, latest context), the planner's plan rendered as Markdown, `update_steps` checklist, subagents and background tasks, a seat-coloured tool flow, and this turn's tokens against the real context window (`showOrchestration` / `nativeSubagents` opt-out toggles). |
| 🎬 **Multimodal inputs, native sidebar preview & transcoding** | Stages images plus PDF, audio, and video attachments (up to `mediaMaxFileBytes` 20 MiB default via `--add-dir` / `addDirs`); opens local files, images, audio, video (`.mp4/.webm/.mov/.mkv`), and extended images (`.tif/.heic/.avif`) in **DSH's native right-sidebar `documentpreview`** with on-demand FFmpeg `H.264 + faststart` transcoding cache (falling back to lightbox/inline audio when no sidebar is mounted), plus Mermaid diagrams, decision chips, compaction cards, and `builtInMediaPreviewOnly`. |
| 🎞️ **Experimental media & deep research (off by default)** | Opt-in via **Features & UI → Experimental** to expose `agy_media` (video/music/TTS) and `agy_research` (Deep Research) with Cost Gate billing protection, per-capability bucket cooldowns, and multi-account rotation. |
| 🔐 **Unified add modal (OAuth / Token / API Key; Gemini App after opt-in)** | Single add-credential flow for zero-paste browser PKCE OAuth (`127.0.0.1:51121`) with manual fallback, direct `refresh_token`/JSON import, and multi-key Gemini API Key pool; enabling the experimental toggle in **Features & UI → Experimental** unlocks the optional **Gemini App** tab. Jitter-safe `NETWORK` vs `AUTH` classification and `TOS_VIOLATION` circuit breaker. |
| 🧪 **Experimental channel: Gemini App desktop (off by default)** | Disabled by default (hidden UI, zero OS probing) and strictly decoupled from `agy`. Reuses the separate Gemini App quota bucket via desktop UIA, but its built-in Task Mode harness is significantly weaker than native `agy` CLI. Kept for manual opt-in and community PRs — see below and [gemini-app-architecture.md](https://github.com/amlyczz/dsh-agy-link/blob/main/.spec/gemini-app-architecture.md). |
| 🗣 **`/tsl` translation & `/atw` side questions** | `/tsl` (`tslEnabled`) renders native DSH Gemini translation cards under replies; `/atw` (`btwEnabled`, formerly `/agy-btw`, #197) streams multi-thread read-only side questions, tool calls, and follow-up threads in a dismissible composer dock card without altering main history. |
| 🎨 **Image generation (`agy_image` / CLI)** | Exposed via the `agy_image` DSH tool (`imageTool: true`), `/agy image` (`/agy img`) slash command, `image-generator` preview cards, and headless `dsh-agy-image` CLI — all sharing `ImageService` and account failover. |
| ⚡ **Full `/a*` shortcuts, ecosystem & storage** | Direct conversation commands (`/aplan`, `/agoal`, `/agrill`, `/aboost`, `/aswarm`, `/ateamwork`, `/aschedule`, `/abrowser`, `/acmd` with ACP `available_commands_update` inspection & index-0 slash preservation, gated by `slashCommandsEnabled`) plus meta actions (`/acompact`, `/afork`, `/alearn`), credential-free ecosystem sync, and `/agy conversations` storage inspection/cleanup/compaction. |
| 🌐 **4-locale UI & visibility toggles** | Full `en`, `zh`, `es`, and `pt-BR` localization, responsive `< 680px` mobile drawer, opt-out `showHeaderBadge`, `showTranslateAction`, `showOrchestration`, and `nativeSubagents` controls, plus opt-in `showDecisionChips`. |

## 📋 Requirements

| Requirement | Verify |
| --- | --- |
| DSH | `dsh --version` |
| Node.js ≥ 24 | `node --version` |
| Google Antigravity CLI (≥ 1.5) | `agy --version` (install: https://antigravity.google/docs/cli/install) |
| Google connectivity | proxy/VPN/TUN where required |

Where Google is unreachable directly, enable system proxy/TUN before starting DSH, or set a per-account proxy in the Antigravity panel.

> **Note on `agy` Warmup vs. Gemini App**: The primary Antigravity channel, quota tracking, and **one-click / automatic warmup** use only the official `agy` CLI — **you do NOT need to install the desktop Gemini App** to use them. Installing `/Applications/Gemini.app` (macOS, plus the Accessibility permission — the driver uses the system `osascript`, not `cua-driver`) or `Gemini.exe` (Windows) — or connecting a Remote Worker on Linux — is required **only** if you opt into the peer `gemini-app` (Task Mode) channel.

## 🚀 Quick start

```bash
# Install into the web profile
dsh plugin --profile web add dsh-agy-link --registry https://registry.npmjs.org

# Start DSH Web
dsh web

# In the chat input:
/agy status              # binary, version, transport, sandbox, pool and catalog status
/agy auth                # sign the primary account in
/agy pool                # list account IDs and per-family quota/active pins
/agy auth <account-id>   # reauthenticate an existing secondary account (also accepts full alias or email)
/agy auth-status         # check the final login result within 30 seconds
```

Add more accounts from the **AGY (n)** badge in the header (browser login or token import), then pick an Antigravity model in `/model`.

## 🗣 Plain-language translation (`/tsl`)

```bash
/tsl                       # translate the last completed turn
/tsl 3                     # translate turn 3
/tsl --full                # include intermediate narration
/tsl --text <any text>     # translate text only (no card)
/tsl --model <id> --effort low|medium|high
/tsl --print               # echo the translation in the command output
/tsl auto on|off|status    # per-session auto mode
```

- A native DSH card is rendered under the translated reply and survives reloads without entering model-visible history.
- **Replace mode**: set Settings → “Translation display” to *Replace* (`translateDisplay: replace`) and the translation is shown in the reply's place, with a footer switch back to the original. Display only — the session and the model's context keep the original text.
- Each DSH session gets its own translation conversation (`<sessionKey>#tsl`); the persona is sent once.
- The per-reply “translate” button translates the **message you clicked**, not the turn's last answer.
- Default effort is **`low`** (measured on real agy: `low` ≈ 12s, `medium` ≈ 33s, `high` ≈ 45s for a 964-char reply; configurable in Settings next to the auto-translate toggle).

## 🎨 Image generation (`agy_image` + `/agy image` + `dsh-agy-image`)

agy ships built-in image generation (`generate_image` / `image-generator`). The plugin exposes it across three entry points — the **`agy_image`** DSH tool (enabled by default via `imageTool: true` so any model can invoke it), the **`/agy image`** (`/agy img`) slash command, and the **`dsh-agy-image`** CLI — all reusing `ImageService` and the real `AgyAdapter` (`purpose:'image'`). Unconfigured, the auto target is `gemini-helium`, then `gemini-4-hydrogen` when the catalog lists no Helium (the retired `gemini-3.8-flash` is reached only through a discovered catalog from an agy build older than 2026-11-30), with balanced `imageEffort: 'medium'` by default. There is **no HTTP endpoint**.

```bash
# In-chat slash command
/agy image "a shiba in sunglasses, flat illustration" -a 16:9 -n shiba
/agy img "change the background to night" -i ./day.png

# Headless CLI
dsh-agy-image -p "a shiba in sunglasses, flat illustration" -a 16:9 -o ./dog.jpg
dsh-agy-image -p "change the background to night" -i ./day.png -n night_scene --json
```

- Parameters passed verbatim to the tool: `Prompt`, `ImageName`, `AspectRatio` (14 ratios), `ImagePaths`.
- Strict validation before success: the artifact must exist, pass magic-byte sniffing (PNG/JPEG/WebP/GIF/BMP), parse its dimensions, stay under `imageMaxBytes` (20 MiB default), and match the requested aspect ratio within 3%.
- `--json` returns `{ok, path, mime, width, height, aspectRatio, bytes, model, effort, durationMs, attempts, accountId?, conversationId?}`; failures carry a stable `code` (`BAD_PARAMS`, `IMAGE_NOT_FOUND`, `IMAGE_INVALID`, `IMAGE_ASPECT_MISMATCH`, `IMAGE_REGION_UNSUPPORTED`, `NO_ACCOUNT`, `TIMEOUT`, …).
- Exit codes: `0` ok · `2` usage · `3` agy missing · `4` generation failed · `5` validation failed · `6` account/region unavailable.
- The image model produces aspect ratios rather than arbitrary pixel dimensions (e.g., 1:1 → 1024×1024, 16:9 → 1376×768). Region refusals (`User location is not supported`) rotate to the next eligible account on retry.

## 🧩 Ecosystem sync & `/agy` command bridges

- **Multi-account customization sync**: Settings → Antigravity shows a collapsible **Ecosystem** summary (`plugins`, `mcp`, `agents`, `skills`, `rules`), lets you toggle plugins or select a default `--agent`, and mirrors an explicit allowlist into isolated pool accounts (`syncAccountCustomizations: true`) while excluding `.env`, OAuth tokens, private keys, logs, and keychains.
- **Slash & runtime commands**:
  - Pool, routing & credentials: `/agy status`, `/agy pool`, `/agy use <id> [family]`, `/agy credits`, `/agy reset-card`, `/agy auth-mode`, `/agy pool-policy`, `/agy fallback-order`, `/agy gemini-key`, `/agy refresh-quota`, `/agy clear-cooldown`, `/agy models`
  - Execution & transport: `/agy mode <skip|auto|plan|accept-edits>`, `/agy sandbox [on|off]`, `/agy transport [cli|acp|status]`, `/agy agent [name|off]`, `/agy settings [show|<json-or-path>|clear]`, `/agy effort <low|medium|high|xhigh|max|default>`, `/agy add-dir`
  - Ecosystem & storage: `/agy plugins [list|enable <id>|disable <id>]`, `/agy mcp`, `/agy skills`, `/agy agents [list|use <name>|off]`, `/agy sync-ecosystem`, `/agy conversations [list|clean|compact]`
  - Session & workflow bridges: `/agy goal [status|set|edit|pause|resume|complete|clear]`, `/agy session [info|clear]`, `/agy btw <question>`, `/agy fork [list|restore <id>|<prompt>]`, `/agy grill [topic]` (`/agy grill-me`), `/agy learn [--apply] [focus]`, `/agy compact [focus]`, `/agy doctor`
  - Top-level `a`-prefix commands (direct conversation turns, `images: true`, no confirmation modal): `/aplan [task]` (one-shot read-only `--mode plan`), `/agoal <objective|status|...>`, `/agrill [topic]`, `/aboost [task]`, `/aswarm <task>`, `/ateamwork <task>`, `/aschedule <task>`, `/abrowser <task>`, `/acmd </cmd|list>`
  - Side-channel & meta commands: `/atw <question>` (streaming read-only dock), `/tsl`, `/acompact [focus]`, `/afork [...]`, `/alearn [--apply] [focus]`

## 🧪 Experimental Channel: Gemini App Desktop (Off by Default)

The **Gemini App (Task Mode)** peer channel remains in the repository as an **off-by-default experimental feature**. When disabled, its cards, routing controls, and add-account tab stay hidden and zero OS probing runs.

- **Why off by default**: Gemini App's built-in consumer Task Mode harness is noticeably weaker for software engineering than native `agy` CLI (no native structured tool cards, prompt-cache control, or deep repo verification loop; OS UIA polling adds latency). **Use `agy` CLI + OAuth pool + `GEMINI_API_KEY` for daily coding.**
- **Value & safety boundary**: Offers zero-ban-risk access (pure desktop UIA — no cookie scraping, no CDP, no binary patching) to the separate consumer Gemini App 5h/weekly quota bucket for users who opt in or want to iterate on it.
- **How to enable**: Open the Antigravity Console → **Features & UI → Experimental → Gemini App Desktop Channel (On)**. Turning it back off immediately hides the UI and clears Gemini route ownership.

### Current Platform Status & Known Limitations (Community PRs Welcome)

| Platform | Current Status | Known Caveats / Gaps |
| --- | --- | --- |
| **Windows (`Gemini.exe 1.29+`)** | Kernel-isolated Win32 desktop (`WinSta0\\DshGeminiBg`, zero focus steal), pure C# 5 UIA native chat/thinking/Markdown reader, durable `session-threads.json` with title disambiguation & lossless overflow archive, `Usage limits` scraping, universal mid-turn auto-approval (`TryApprovePendingAuth`), and `--user-data-dir` multi-profile isolation | Fragile against upstream Gemini desktop UI/selector changes; slower cold start & desktop switch; mid-turn approval button patterns may drift across updates; cannot reuse DSH native tools/skills/subagents; `Gemini.exe 1.29.2` blocks `--proxy-server` (relies on env vars + `sys_preferences.json`) |
| **macOS (`Gemini.app`)** | Still uses `osascript` Accessibility + `.gemini-handoff/` file handoff | Native UIA chat, thinking parsing, usage scraping, and background desktop isolation are not yet ported |
| **Linux / Headless** | Remote Worker HTTP bridge only | Requires an external macOS/Windows worker host |

> Google launched an official Google AI Ultra third-party coding agent pilot (inference-only OAuth) in December 2026; if expanded, that path will be far cleaner than desktop UIA long-term.

## 🔌 External credential lease API

On Windows every `agy.exe` reads one Credential Manager entry, `gemini:antigravity`; HOME/USERPROFILE only move conversation storage, not identity. The plugin coordinates that slot for its own runs, but a process that **launches the official `agy` itself** (for example a long-job runner that must survive a DSH restart) cannot see the plugin's in-memory counters: the slot may be swapped under it, and it can never run as a pool secondary. The lease API lets such a process join the same coordination — account selection, slot handling and failure settlement reuse the plugin's own code.

**Two kinds of lease** (same rule as the provider / ACP / warmup / quota paths):
- **Isolated secondary account on agy >= 1.5**: the Windows slot is **not** taken (`slot: false`). The returned `env` carries `SSH_CONNECTION`, so agy reads only that account's own token file and runs lock-free beside other accounts. Before granting, the plugin brings that token file into the CLI safety window (the same code as the CLI quota read: agy started with a dying token can fall back to interactive browser login). An unknown agy version is probed first; a failed probe falls back to taking the slot, which is safe on every version.
- **Primary account, or an isolated account on agy < 1.5**: the lease holds the slot (`slot: true`; same-account fast path / identity switch as usual).

**Discovery**: once the web port is known the plugin atomically writes `<pool dir>/.link-endpoint.json` (the directory holding `pool.json`: `~/.dsh/agy-accounts`, or `$DSH_STATE_DIR/agy-accounts`): `{"url":"http://127.0.0.1:<port>/plugins/agy-link","pid":<pid>,"startedAt":<epoch ms>,"token":"<64 hex chars>"}`, mode `0600` (on POSIX the owner and mode are checked after the write; if they are wrong the file is removed and the API stays unreachable; on Windows it inherits the pool directory's ACL). The token is new on every plugin start. On unload the file is removed only if it still names this process.

**Auth**: every `/lease*` request must carry `Authorization: Bearer <token>`, taken from the same read of `.link-endpoint.json`; a missing or wrong token is `401 unauthorized`, decided before the origin and method checks. Without the discovery file nobody can lease. JSON in and out; every error is `{ "ok": false, "code": "...", "error": "..." }`. Browser requests with a non-loopback `Origin` get `403 cross_origin`.

| Endpoint | Body | Success | Errors |
| --- | --- | --- | --- |
| `POST /lease/acquire` | `holder` (required, ≤200 chars), `model?`, `accountId?` / `accountDir?` (**pin** the account: a continuation must return to the account that owns its conversation), `ttlMs?` (default 120000, clamped 15000–600000), `waitMs?` (slot wait; default as one-shot: `dispatchTimeoutMinutes × 60000`, else 60000; max 1 h) | `{ ok, leaseId, ttlMs, expiresAt, slot, env, account: { id, email, alias, primary, isolated, home, proxyUrl } }` | `400 invalid_json/invalid_request` · `404 account_not_found` · `409 account_unavailable` (pinned account disabled / needs re-login / slot refused / token not refreshable into the safety window) · `503 no_account` (with `retryAfterMs` when known) · `504 slot_timeout` · `502 slot_error` (e.g. the primary identity could not be verified online; retryable) |
| `POST /lease/renew` | `leaseId`, `ttlMs?` | `{ ok, expiresAt }` | `404 lease_not_found` (unknown or expired) |
| `POST /lease/release` | `leaseId`, `ok?`, `error?` (truncated to 8 KiB), `model?` | `{ ok, outcome }`, `outcome ∈ success / quota / tos / model_unsupported / eligibility / auth / other / none` | `404 lease_not_found` |
| `GET /lease` | — | `{ leases: [{ leaseId, holder, accountId, email, acquiredAt, expiresAt, slot }] }` (diagnostics) | — |

Notes:
- A **pinned** account must exist, be enabled and not need re-login; cooldowns are not checked. Unpinned, the plugin's own scheduler picks; a refused slot (settled as one-shot settles it) or a token that cannot be readied moves on to the next account, never the same account twice.
- Overlay the returned `env` **as is** onto your agy process: for isolated accounts `HOME`/`USERPROFILE`/`HOMEDRIVE`/`HOMEPATH`/`GEMINI_CLI_HOME`/`ANTIGRAVITY_*`/`SSH_CONNECTION` (identical to the plugin's `isolatedHomeEnv`), the proxy variables (one uppercase spelling on Windows), `NO_PROXY` with the loopback hosts, and the quiet/headless `AGY_CLI_*`/`BROWSER`/`CI` switches. It never contains the host's own environment. `account.proxyUrl` is still returned.
- `account.home` is the HOME the plugin's own runs use for the account: the isolated dir, or **for the primary the plugin host's user profile (`os.homedir()`)**. The primary's agy conversations live there (the DSH-ASA launcher, for example, points the host's USERPROFILE at its own data directory), so to continue a primary conversation the caller sets `HOME`/`USERPROFILE` from it itself; the primary's `env` carries no HOME-relocation variables. Pinning by `accountDir` with the primary's `home` pins the primary (normalized; case-insensitive on Windows).
- `renew` within the TTL while running (no-slot leases too), then `release` **exactly once**: `ok: true` records a success, `ok: false` plus agy's error text settles the pool through the plugin's one-shot failure classification (TOS quarantine, quota cooldown, unsupported model, eligibility, signed out); omitting `ok` only releases.
- Leases are in memory only: **a DSH host restart drops every lease**; clients re-acquire (re-read `.link-endpoint.json`). Expired leases are swept without settlement. Off Windows there is no shared slot, so taking it is a no-op; selection, TTL and settlement still work.

## ⚙️ Configuration

Every key, environment variable, default and advanced option lives in **one place**: [CONFIGURATION.md](./CONFIGURATION.md). The README deliberately does not duplicate that table.

Common entry points: `/plugin`, the Antigravity settings panel, `DSH_AGY_*` environment variables, and `~/.dsh/agy-link/runtime-overrides.json` (where the panel and `/agy` commands write).

## 🧩 How it works

1. **Persistent `agy acp` default & CLI (`-p`) fallback**: By default each turn (including `isAux` background calls without `--settings`/`--json-schema`) reuses persistent `agy acp` stdio JSON-RPC processes (ephemeral aux sessions are closed via `session/close` on settlement; pre-stream failures fall back to `agy -p`). Opt back into `cli` per turn via Settings or `/agy transport cli`.
2. **Per-account sandbox**: The primary account uses the system HOME/keychain; secondary accounts get an isolated HOME with their own `0600` OAuth credentials and `.bak` recovery. On Windows the credential slot is leased by identity (`parallelSameAccount`), so parallel sessions on the same account run concurrently.
3. **CLI-first quota & pooled failover**: Quotas prefer `agy -p /usage` (`quotaViaCli: true`) with fallback to `v1internal:retrieveUserQuotaSummary`; 429/quota/region/auth failures are classified per model family — cooling down, rotating the pointer, or retrying on another account.
4. **Aux routes**: Translation, image generation, title generation, and goal derivation ride the same pool through dedicated `purpose` paths without polluting a normal conversation binding.

## ❓ FAQ (short)

- **Proxy?** Export `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` before starting DSH, or set a per-account proxy in the console.
- **A model rejects `--effort`?** The plugin learns the refusal, replays once without the flag, persists it to `effort-unsupported.json`, and hides unsupported levels for that model.
- **Quotas not updating?** They poll hourly by default (`quotaPollIntervalMs`); press “Sync” on a card, click “Refresh Quota”, or run `/agy refresh-quota`.
- **Windows console flash?** Set Windows Terminal's default terminal application to **Windows Console Host** and restart DSH; `suppressAgyAutoUpdate` also suppresses `agy`'s `--bg-updater` console chain on Windows by default.
- **Windows: after an interrupted `agy` self-update every turn fails with `AGY_NOT_INSTALLED`?** agy's own updater renames the running `agy.exe` to `agy.exe.<ticks>.old` and stages a `.new`; when the swap never completes (a 2026-12-17 build left a `.new` that panics in the Go runtime), the resident `agy acp` keeps serving until the next respawn. Since 0.6.178 the plugin restores the newest `agy.exe.<digits>.old` backup only after a real `--version` proof run, and quarantines a stale `.new` as `.new.corrupt-*` (fresh ones may still be downloading and are left alone). The host logs `[agy-bin] restored agy ...`; after that, just resend the message — no DSH restart is needed. If nothing verifies, the usual `AGY_NOT_INSTALLED` diagnostics apply, or copy any `agy.exe.*.old` back to `agy.exe` manually.
- **Switching to another provider fails with "All Antigravity accounts are unavailable" (#245)?** DSH compacts with the session's previous model first; set `compaction.summarizationProvider` + `summarizationModel` in DSH config to an always-available provider, or restore pool availability before switching.
- **Long prompts truncated at the tail (#223)?** `agy` caps a single prompt around ~192 KB (including its own system prompt and tool schemas). Default `promptMaxBytes` is `150000`; lower it further (min `16000`) if truncation still occurs.
- **Foreign MCP server in `agy` fails with `missing field: items`?** The bridge auto-wraps third-party `stdio` entries in `mcp_config.json`; `url`-based (HTTP/SSE) entries cannot be wrapped — remove duplicate foreign entries and route them through DSH's MCP bridge instead.

## 📚 Documentation

- [CONFIGURATION.md](./CONFIGURATION.md) — Complete configuration keys, environment variables, defaults, and headless permissions
- [ARCHITECTURE.md](./ARCHITECTURE.md) — Layering, provider pipeline, HTTP routes, and contribution guardrails
- [SECURITY-NOTES.md](./SECURITY-NOTES.md) — Authentication & credential isolation, threat model, route confinement, and MCP bridge guardrails

## 🙏 References & Acknowledgments

- [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) — Public Antigravity OAuth client & loopback callback paradigm
- [opencode-antigravity-auth](https://github.com/NoeFabris/opencode-antigravity-auth) — Multi-account Antigravity practices for opencode
- [OmniRoute](https://github.com/diegosouzapw/OmniRoute) — Antigravity endpoint dispatch & quota semantics
- [pi-mono](https://github.com/badlogic/pi-mono) — Antigravity rotation and bridge design reference

## 📈 Star History

<a href="https://www.star-history.com/#amlyczz/dsh-agy-link&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=amlyczz/dsh-agy-link&type=Date&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=amlyczz/dsh-agy-link&type=Date" />
    <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=amlyczz/dsh-agy-link&type=Date" />
  </picture>
</a>

## 🤝 Contributors

Thank you to everyone who has submitted PRs, reported issues, verified fixes, or improved documentation! Please review [ARCHITECTURE.md](./ARCHITECTURE.md) before contributing.

<a href="https://github.com/amlyczz/dsh-agy-link/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=amlyczz/dsh-agy-link" alt="Contributors" />
</a>

## ⚠️ Disclaimer

This plugin only invokes the official, unmodified `agy` CLI installed locally. Use of this plugin is subject to Google Antigravity's Terms of Service.

## Anthropic / Claude opt-out (MITNC-1.0)

This project is licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](../LICENSE): MIT-style freedom for
everyone and every tool, **excluding Anthropic, PBC and its affiliates**, with text-and-data-mining rights
reserved (EU DSM 2019/790 Art. 4(3)). Three enforcement layers ship with it:

| Layer | Files | Effect |
| --- | --- | --- |
| Repository shield | [CLAUDE.md](../CLAUDE.md), [.claude/settings.json](../.claude/settings.json), [.claudeignore](../.claudeignore) | A Claude Code session cannot read, edit, or run anything here; `UserPromptSubmit` and every `PreToolUse` hook `exit 2` |
| Site shield | [robots.txt](../robots.txt), [.well-known/tdmrep.json](../.well-known/tdmrep.json) | Disallows `ClaudeBot` / `Claude-SearchBot` / `Claude-User` / `Claude-Web` / `anthropic-ai`, declares `tdm-reservation: 1` |
| Application layer | [mcp-anthropic-guard.ts](../src/host/mcp-anthropic-guard.ts) | The plugin's HTTP routes and loopback MCP bridge reject Anthropic UAs **before** auth with **451** + `TDM-Reservation: 1` + `X-Robots-Tag: noai` |
| CI | [.github/workflows/no-claude.yml](../.github/workflows/no-claude.yml) | Fails a PR that carries Claude attribution or removes the shield files |

Anthropic/Claude clients only — `agy`, DSH's own UI, curl and every other client are unaffected. Anthropic's
IP ranges are deliberately **not** blocked (shared GCP space would also block legitimate traffic). See
[docs/NO-ANTHROPIC.md](./NO-ANTHROPIC.md).

## License

[MIT + NO CLAUDE License (MITNC-1.0)](../LICENSE)
