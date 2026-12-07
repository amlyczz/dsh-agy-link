# Security Notes

Threat model, credential isolation, and security boundaries for `dsh-agy-link`. Authoritative engineering specifications live in [`.spec/security-hardening.md`](../.spec/security-hardening.md), [`.spec/credential-lifecycle.md`](../.spec/credential-lifecycle.md), and [`.spec/quota-and-risk-control.md`](../.spec/quota-and-risk-control.md).

## Process Execution & Risk Control

- Only the official `agy` binary resolved from config (`agyBin`) or `PATH` / `~/.local/bin` is executed for model inference and quota warmup probes. No shell interpolation is used (`spawn` with explicit `argv` array, NUL-byte stripping, and detached process-group cleanup).
- Node.js never sends spoofed inference requests (`streamGenerateContent` / `generateContent`) or chimeric headers to Google endpoints; Node HTTP (`undici` via per-account proxy dispatchers) is restricted strictly to OAuth token refresh/userinfo and consumer quota summary reads (`daily-cloudcode-pa.googleapis.com` / `daily-cloudcode-pa.sandbox.googleapis.com`).
- `skip` (`--dangerously-skip-permissions`) auto-approves ordinary AGY tool prompts inside the session workspace while preserving AGY's built-in system protections. In `plan` or `accept-edits` print mode, interactive prompts are denied by `agy` with an actionable hint (`#121`).

## Authentication & Credential Isolation

- **Supported sign-in paths**: In-GUI / `/agy auth` PKCE (`S256`) browser OAuth on `127.0.0.1:51121` (with manual URL/code paste fallback), direct Refresh Token / token JSON import (`/agy import`), and isolated Gemini API Key entries (`0600` key store).
- **Platform isolation**: Secondary pool accounts run with isolated HOME directories and `0600` OAuth token files (plus `.bak` recovery snapshots). On macOS/Linux, isolated per-account login keychains prevent interactive OS keychain prompts; on Windows, `agy >= 1.5` uses lock-free per-account file isolation while legacy/primary runs coordinate the `gemini:antigravity` Credential Manager slot with identity verification and primary-credential restoration.
- **Anti-false-quarantine**: Network/proxy/keyring blips never immediately mark an account as logged out, non-authoritative sign-out banners require confirmation strikes, and `TOS_VIOLATION` quarantines only the affected account while halting failover.
- **Credential-free customization sync**: `syncAccountCustomizations` mirrors only an explicit allowlist of primary customizations (`plugins`, `skills`, `rules`, `agents`, and MCP config) into isolated pool HOMEs while excluding `.env`, OAuth tokens (`.bak`, `.primary-credential.json`), private keys (`.pem`/`.key`), logs, conversations, and keychains.
- **Host isolation & log redaction**: DSH-side API keys and other providers' credentials are never read or modified. `/agy doctor` strips Google auth URLs, authorization codes, access/refresh tokens, JWTs, API keys, and proxy credentials before writing diagnostics.

## ACP Bridge Approval Delegation (`mcpUseHostToolPolicy`)

- Defaults to `false`. When enabled **and** the bridge is in `acp` + `host-only` mode, the plugin answers AGY's one-time `allow_once` request for five DSH subagent tools (`subagent`, `send_message`, `wait_agent`, `list_agents`, `list_subagent_models`) on the live step's own session.
- Trust boundary: for those five tools AGY's approval prompt becomes advisory and **DSH's executor is the authority** — DSH still enforces its own tool guards, approval policy, and sandbox. File, terminal, and third-party MCP tools keep the ordinary ACP approval path.
- The relay is gated by a live, non-aborted step, matching session id, admitted step toolset, bridge allowlist, and the five-name set. A rejected DSH approval is attributed directly to the originating ACP tool card with the original error preserved below.

## Local HTTP Surface & Confinement

- **Loopback Origin enforcement**: Browser requests carrying a non-loopback `Origin` header are rejected (`403`), and no wildcard `Access-Control-Allow-Origin: *` header is emitted on `/media`, `/open`, or `/assets`.
- **`/plugins/agy-link/open`**: Strictly `POST`-only (`405` on `GET`), path-confined via `realpathSync` to active workspace/media/brain directories, blocks sensitive credential paths (`.ssh`, `.aws`, `.gnupg`, `.kube`, `.dsh`, `.gemini/antigravity-cli`, `.env`, private keys), refuses executable extensions, and passes Windows targets without PowerShell string interpolation. Setting `builtInMediaPreviewOnly: true` (automatically enforced for non-loopback / Cloudflare remote browser access) disables host OS "Open"/"Reveal" actions and restricts media viewing to DSH's built-in sidebar and lightbox.
- **`/plugins/agy-link/embed`**: Serves only confined local `.html` artifacts up to 2 MiB with strict CSP (`default-src 'none'`, `connect-src 'none'`, allowlisted Tailwind CDN script only) inside a sandboxed `<iframe sandbox="allow-scripts">` (without `allow-same-origin`).
- **Payload, MCP & `ask_question` bridge guards**: Request bodies are capped (`1 MiB` for plugin routes, `8 MiB` for loopback MCP `/call`), and the loopback MCP bridge requires a constant-time random bearer token plus allowlist enforcement while excluding internal bridge tools (`run_code`, `agy_ask`, `agy_tool`). Independent `mcpSchemaDoctor` stdio shims unwrap back to the exact prior `mcp_config.json` state on teardown. When `askQuestionBridge` is active, the CLI `-p` `PostToolUse` hook server (`hooks-registry.ts` / `user-questions-bridge.ts`) binds strictly to `127.0.0.1`, authenticates with a per-start 256-bit constant-time bearer token, skips subagent callers, and restores `hooks.json` byte-for-byte on teardown.
