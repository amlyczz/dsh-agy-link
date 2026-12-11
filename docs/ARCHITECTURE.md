# Architecture

`dsh-agy-link` is a **modular monolith**: one npm package, one host entry, one
client bundle and one CLI, with a one-way dependency rule.

## Layers

```
common/      pure types, protocol extensions, config schema, errors
  ↑
domain/      pure business rules (quota bucket math, account paths/eligibility,
             model-catalog folding/merging in domain/models/)
  ↑
runtime/     process and platform I/O (agy runner/parser/mapper, proxy/env)
  ↑
provider/    the LlmAdapter pipeline (call context, purpose policy, prompt,
             account selection, failure classification, attempt/finalize)
  ↑
features/    acp, ecosystem, translation, image, warmup, diagnostics, commands
  ↑
transport/   HTTP routes, respond helpers, tool registration
  ↑
host/services.ts   composition factory
index.ts           composition root (apply): wire services, commands, routes
```

`src/client/**` may import **only** `src/common/**`; it never imports host,
provider, transport or `index.ts`.

The hard rules are enforced by `scripts/check-architecture.mjs` (import graph
+ cycle detection). The target layering is not fully met yet: `provider → host`,
`features → host` and `provider → features` imports predate it, so their counts
are frozen in `scripts/arch-ratchet.json` and may only go down (runtime imports
and `import type` are tracked separately).

Size budgets — ≤ 600 lines per file and ≤ 120 lines per named top-level
function **or class method**, everywhere under `src/` — plus grab-bag file names
(`helpers` / `shared` / `misc` / `extra-ops` / `utils`), test-file size and two
hygiene counters (swallowed errors, direct `os.homedir()` calls in tests) are
enforced by `scripts/check-budgets.mjs` and `scripts/check-hygiene.mjs`.
Ceilings only ever go down: shrink something, then re-run the script with
`--ratchet`; the tooling refuses to raise a ceiling or to bless something new.

## Provider pipeline

```
resolveCallContext  (purpose, permission, session, workspace, tool mode)
  -> purposePolicy  (aux / tools / binding / effort as data)
  -> selectSessionAccount (3-tier waterfall routing: OAuth pool, AI Credits, Gemini API Keys; sticky affinity, cross-family fallback, diagnostics)
  -> buildPromptPlan (trailing messages, binding, digest, image staging, text)
  -> runAttempt (spawn agy, parse NDJSON, map StreamChunks)
  -> classifyFailure (pure: code/message/retryability)
  -> finalize (pool success/failure/rotation, binding persistence, usage)
```

`AgyAdapter.stream()` remains the host-facing surface and owns the
effort-refusal replay. `prepareCall()` binds model metadata for newer hosts.

## HTTP surface

HTTP routes are registered by `transport/http/router.ts` from 15 modules
(`status`, `session-view`, `pool`, `pool-extras`, `auth`, `config`, `translate`,
`media`, `embed`, `ecosystem`, `btw`, `orchestration`, `tool-seats`,
`conversations`, `lease`). Route paths, methods and JSON shapes are covered by
`test/transport/http-contract-*.test.ts`.

## Client

`client/index.ts` only injects styles, registers locale dictionaries and mounts
slots. `sections/*` compose `ui/*` primitives; `hooks/*` own actions; `api.ts`
owns fetch. No inline button styling outside `ui/`.

## Verification

```bash
npm run check        # tsc --noEmit
npm run lint:arch    # dependency direction + cycles + layer ratchet
npm run lint:budget  # size ratchet (files, functions, tests) + hygiene ratchet
npm run build        # tsdown (host, client, bridge, mcp-sanitize, image CLI)
npm test             # full suite
npm run test:coverage# Node built-in coverage with thresholds
npm run verify       # all of the above except coverage
```

## Development & contribution guardrails

- **Freeze the public surface**: `AgyAdapter.stream`, `apply`, HTTP route paths/status/JSON contracts, command names, config keys, and CLI flags.
- **Size budgets & refactoring**: Keep files ≤ 600 lines, named functions and class methods ≤ 120 lines, test files ≤ 600 lines. Never raise or hand-add a ceiling in `scripts/budgets-allowlist.json` or `scripts/hygiene-allowlist.json` — `--ratchet` refuses to as well. Split into a module named after its responsibility instead (a new `helpers` / `shared` / `misc` file is refused). Keep one phase per commit (moves are behavior-preserving), format changed files only, and add a characterization test before refactoring complex functions.
- **Where things live**:
  - New provider stage → `src/provider/`
  - New HTTP route → `src/transport/http/routes/` (add contract coverage in `test/transport/http-contract-*.test.ts`)
  - New UI row → `src/client/sections/`, composing `src/client/ui/` primitives (no inline button styling outside `src/client/ui/`)
  - New pure business rule → `src/domain/` (never import Node I/O)
- **Authoritative engineering specs & test layout**: Internal invariants live in `.spec/README.md`, and test domain mapping / fast-loop usage lives in `test/README.md`.
