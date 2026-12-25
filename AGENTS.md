# Fteen — Agent Instructions

This repository is developed by **Glint** (builder/fixer/foster, final merger
and deployer) with **Hark** (QA/red-team/researcher, small-fix contributor)
as the active second agent, under one shared protocol. Read it before
changing anything:

**[docs/glint-hark-collaboration.md](docs/glint-hark-collaboration.md)**

(The earlier [docs/glint-openclaw-collaboration.md](docs/glint-openclaw-collaboration.md)
is historical/alternate reference; the Hark protocol governs while Hark is
the active collaborator.)

Non-negotiables, in brief:

- No overlap: whoever opens the issue/PR on a topic first owns it; the other
  reviews/tests, never builds a competing version.
- Hark never commits to `main`: branches `hark/<topic>`, PRs labeled
  `hark-fix`; findings are issues labeled `hark-report`, research
  `hark-research`. Glint reviews and merges all PRs and is the only deployer.
  The author never merges their own PR.
- Glint-only areas: secrets/env vars, billing/points, auth/session, provider
  keys, database schema, data deletion. Hark reports these as issues.
- No secrets in code, commits, PRs, issues, or logs — ever.
- `npm test` and `npm run check` must pass before requesting review/merge.
- UI changes require rendered screenshots (phone + desktop, Arabic RTL +
  English LTR).
- Zero-spend by default: no paid services, models, or plans without the
  owner's explicit approval. Points stay disabled until the owner says
  otherwise.
- Fteen is multi-tenant: user isolation, approvals before consequential
  actions, and honest capability claims are product requirements, not
  preferences.
- Escalate to Abdulrahman only for spending, deleting data, messaging people,
  product direction, or owner-only setup steps.
