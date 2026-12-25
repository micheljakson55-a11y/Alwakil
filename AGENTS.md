# Fteen — Agent Instructions

This repository is developed collaboratively by **Glint** and **OpenClaw** under
one shared protocol. Read it before changing anything:

**[docs/glint-openclaw-collaboration.md](docs/glint-openclaw-collaboration.md)**

Non-negotiables, in brief:

- Never commit directly to `main`. Work on a task branch and open a PR.
- One task, one branch, one PR. Declare the files you will touch in the PR.
- No secrets in code, commits, PRs, issues, or logs — ever.
- `npm test` and `npm run check` must pass before requesting review.
- UI changes require rendered screenshots (phone + desktop, Arabic RTL + English LTR).
- The other agent reviews; the author never merges their own PR.
- Zero-spend by default: no paid services, models, or plans without the owner's explicit approval.
- Fteen is multi-tenant: user isolation, approvals before consequential actions,
  and honest capability claims are product requirements, not preferences.
