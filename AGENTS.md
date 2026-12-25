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

---

## All AI contributors (Hark, Muse, OpenClaw) — owner's working rules

The owner works with three AI agents on this repo and pushes himself too.
These rules apply to every one of them, in addition to the protocol above.

**Before every task**
- Read this file, the last ~20 commits (`git log -20`) and all open PRs/branches.
- Branch from a freshly fetched `main`. PRs only; never push to `main`, never force-push it.

**Every PR**
- Full `npm test` green (and `npm run check`). CI also fails if a
  `tests/*.mjs` file isn't in the `npm test` script.
- Clear description: what changed, why, and notes for the next agent.
- Never delete code, wiring or tests you didn't write without saying so,
  and why, in the PR description.
- Small and single-purpose. Rebase on latest `main` right before merge.

**Lanes**
- **Hark** — reliability, tests, CI, security, regressions. Branches `hark/…`.
- **Muse** — features the owner assigns: _(owner to fill in)_. Branches `muse/…`.
- **OpenClaw** — features the owner assigns: _(owner to fill in)_. Branches `openclaw/…`.
- Spot a problem in someone else's area? Open a GitHub issue; don't change it.
- If your change conflicts with work merged in the last hour, stop and tell the owner.

**Key env flags** (full list: `.dev.vars.example`)
- `REQUIRE_SESSION`, `STRICT_ORIGIN`, `TURNSTILE_SITE_KEY`/`TURNSTILE_SECRET_KEY` — request gating.
- `FATEEN_BACKGROUND_TOKEN` — tasks worker ↔ Pages; set before the two above.
- `DAILY_LIMIT` / `DAILY_IP_LIMIT` — daily request cap (needs KV); always enforced.
- `FTEEN_POINTS_DISABLED` — testing only; turns off points, not the daily cap.
- `SERVER_HISTORY`, `CODE_SANDBOX_PUBLIC`, `LOG_SINK_URL`, `AGENT_MODEL_SIMPLE`/`AGENT_MODEL_COMPLEX`.
- Asset version: `npm run stamp -- <N>` (once that PR lands) bumps sw.js and every `?v=`.

### ملخص بالعربية
- قبل كل مهمة: اقرأ هذا الملف وآخر ٢٠ commit وكل الـPRs المفتوحة.
- فرع جديد من `main` المحدَّث، وPR فقط؛ لا دفع مباشر إلى `main`.
- `npm test` كامل وناجح قبل الدمج، ووصف واضح: ماذا ولماذا وملاحظات للوكيل التالي.
- لا تحذف كودًا أو ربطًا أو اختبارات لم تكتبها دون شرح ذلك في الـPR.
- المسارات: Hark للموثوقية والاختبارات وCI والأمان والتراجعات (فروع `hark/`)؛
  Muse وOpenClaw للميزات التي يحددها المالك.
- مشكلة في مسار غيرك؟ افتح issue ولا تعدّل. تعارض مع عمل دُمج خلال الساعة الأخيرة؟ توقف وأخبر المالك.
