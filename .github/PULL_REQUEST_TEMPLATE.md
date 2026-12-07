## What

<!-- One-paragraph summary of the change. -->

## Why

<!-- The problem or use case. -->

## How

- [ ] Implementation
- [ ] Tests (node --test; fixtures under test/)
- [ ] Docs / specs updated (user-facing: README.md / docs/; engineering invariants: .spec/)
- [ ] `npm run check` + `npm test` + `npm run build` green

## Safety check

- [ ] No new access to `~/.gemini/antigravity-cli/antigravity-oauth-token`
- [ ] agy is spawned only as the official unmodified binary
- [ ] Permission-mode warnings preserved (skip maps to --dangerously-skip-permissions)
