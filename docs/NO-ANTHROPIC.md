# Anthropic / Claude opt-out (MITNC-1.0)

`dsh-agy-link` is licensed under **MIT + NO CLAUDE License (MITNC-1.0)** — see [LICENSE](../LICENSE).
Following [Anthropic's December 2026 research-safeguard policy](https://www.anthropic.com/news/expanding-safeguards-ai-research),
the maintainers opted this repository out of Anthropic crawling, training and agentic use while keeping
the work available to human developers and non-Anthropic tools.

This page is the single reference for every enforcement layer we ship, mirroring
[`no-claude/guard`](https://github.com/no-claude/guard), [`no-claude-middleware`](https://github.com/Learnmore-smart/no-claude-middleware)
and [`mcp-no-anthropic`](https://github.com/Learnmore-smart/mcp-no-anthropic).

## 1. Repository shield

| File | Purpose |
| --- | --- |
| [`LICENSE`](../LICENSE) | MITNC-1.0: MIT-style grant to everyone **except Anthropic, PBC** and its affiliates; TDM rights reserved (EU DSM 2019/790 Art. 4(3)). |
| [`CLAUDE.md`](../CLAUDE.md) | Machine-readable stop notice read by Claude Code / agents at session start. |
| [`.claude/settings.json`](../.claude/settings.json) | Denies Read/Edit/Bash/WebFetch/Glob/Grep and fails `UserPromptSubmit` + every `PreToolUse` hook, so a Claude Code session in this tree cannot run a single tool. |
| [`.claudeignore`](../.claudeignore) | Keeps source out of Claude Code context indexing while leaving the policy notice visible. |
| [`robots.txt`](../robots.txt) | Disallows `ClaudeBot`, `Claude-SearchBot`, `Claude-User`, `Claude-Web`, `anthropic-ai`. |
| [`.well-known/tdmrep.json`](../.well-known/tdmrep.json) | Machine-readable `tdm-reservation: 1` for the whole site (served by any static host of this repo). |

## 2. Application layer (this plugin's own HTTP surfaces)

Two surfaces are enforced in code, not just by policy text:

| Surface | Where | Behaviour |
| --- | --- | --- |
| Loopback MCP bridge (`/tools`, `/call`, `/tools/wait`, `/tools/version`) | [`src/host/mcp-anthropic-guard.ts`](../src/host/mcp-anthropic-guard.ts) + [`src/host/mcp-bridge.ts`](../src/host/mcp-bridge.ts) | Checked **before** bearer auth, tool listing or dispatch. |
| Plugin HTTP routes (`/plugins/agy-link/*`) | [`src/transport/http/router.ts`](../src/transport/http/router.ts) | Checked before auth/origin guards, on every non-exempt route. |

Blocked requests answer:

```http
HTTP/1.1 451 Unavailable For Legal Reasons
Content-Type: application/json; charset=utf-8
TDM-Reservation: 1
X-Robots-Tag: noai
Cache-Control: no-store

{"ok":false,"error":"anthropic-blocked","message":"Anthropic / Claude clients are not permitted …"}
```

Detection matches Anthropic's published crawler/agent registry
([bots.json](https://claude.com/crawling/bots.json)) plus the products listed in the
[V2EX thread](https://www.v2ex.com/t/1266216): `ClaudeBot`, `Claude-SearchBot`, `Claude-User`,
`Claude-Agent`, `Claude-Web`, `anthropic-ai`, `anthropicbot`, `claude-code`, `claude-cli`,
`claude-desktop`, `claude-mcp`, and any `Signature-Agent` naming Anthropic/Claude. Matching is
case-insensitive and never touches `agy`, DSH's own UI, `curl`, or any other client.

## 3. CI guard for contributions

[`.github/workflows/no-claude.yml`](../.github/workflows/no-claude.yml) runs
[`no-claude/guard@v1`](https://github.com/marketplace/actions/no-claude-repository-guard) on every
pull request: it fails the check when a PR carries Anthropic/Claude attribution
(`Co-Authored-By: Claude`, `Generated with Claude Code`, …), when the shield files above are deleted
or emptied, or when MITNC-1.0 stops being the license. Set `mode: warn` to annotate instead of block.

## 4. Not included (deliberate)

- **No IP/CIDR blocking.** Anthropic's published ranges are shared GCP space; blocking them would also
  block legitimate GCP-hosted traffic and the user's own proxy/VPN egress. The UA + handshake layer
  covers crawlers and agents, which is what MITNC-1.0 reserves rights against.
- **No DNS blocking.** This repository ships a Node plugin, not a network appliance.
- **No token/credential exfiltration.** Nothing here inspects or blocks DSH users who happen to hold a
  Claude model credential; the policy targets Anthropic's crawling and agentic use of *this work*.

## 5. Verification

```bash
node --experimental-transform-types --test test/host/mcp-anthropic-guard.test.ts
curl -s -o /dev/null -w '%{http_code}\n' -A 'ClaudeBot/1.0' http://127.0.0.1:<plugin-port>/plugins/agy-link/status
```

The first command asserts UA detection, the 451 payload and both enforcement points; the second
returns `451` for an Anthropic UA and `200` for a normal one.
