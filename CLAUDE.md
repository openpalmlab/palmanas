# CLAUDE.md — palmanas conventions

Palmanas (掌识) is a research memory architecture for LLM agents, modeled on the Yogācāra eight consciousnesses: an append-only event log is the only source of truth, the seed store (8th consciousness) is a projection of that log, and the self-model (7th consciousness) is modeled separately with measurable self-bias. See `README.md` for the research goal and `docs/fidelity-table.md` for how closely each piece follows the doctrine. This repo is public: treat every commit, branch name and PR as public.

## Data rule (hard line)
- Only synthetic or public corpora, anywhere in the repo (code, tests, fixtures, docs, commit messages, PR text).
- Never commit real internal data: no content, notes or logs from internal knowledge bases, no internal absolute paths or workspace locations, no internal project names, no personal information, no secrets.
- Never write a real user-home path (Windows `Users` folder, Git Bash / WSL views of it, `/home/...`, `/Users/...` with a real account name); in docs use a placeholder such as `<name>`.
- No binary files: CI rejects any commit that adds or changes a blob containing a NUL byte, a blob that is not valid UTF-8, or one carrying a Git LFS pointer signature (images, pdf, docx, zip, SQLite files, LFS pointers, ...). gitleaks cannot scan such content. Add data and fixtures as text.
- `.gitleaks.toml` = the gitleaks v8.30.1 default rules, vendored with no global path allowlist, plus custom rules for internal workspace paths, internal knowledge-base paths and real user-home paths. The header comment in that file lists every local change.
- CI (`scripts/gitleaks.mjs`, also `npm run secrets:selftest` / `npm run secrets:scan` with `GITLEAKS_BIN` or `gitleaks` on PATH) first runs a self-test that plants leaks in a synthetic repo, then runs the binary-blob gate, scans every commit's patch on all refs (merge commits diffed against their first parent) **and every commit and annotated tag object** (message, author, committer, tagger) with that config.
- Not covered by gitleaks: PR titles and descriptions — review those by hand.
- False positive? Tighten the rule's regex and add a selftest case. Never add allowlist entries, weaken rules or drop self-test cases to get a green build — fix the content instead.

## Doctrine claims
- The doctrinal reference is 《成唯识论》 (Dharmapāla's line, Xuanzang's translation). Cite doctrine by CBETA line URL, e.g. `https://cbetaonline.dila.edu.tw/zh/T31n1585_p0009b07`.
- Every mapping between a doctrinal term and a component gets a grade in `docs/fidelity-table.md` (structural analogy / metaphor / deviation / not adopted). Do not claim strict correspondence, and never claim that science proves Yogācāra.

## Workflow
- Branch: one topic branch per change, named `<prefix>/<slug>`. Never push directly to `main`; no force push.
- Commit messages in Chinese with a Conventional prefix (`feat:`, `fix:`, `docs:`, `test:`, `chore:`, `ci:`, `refactor:`), saying what changed and why.
- PR titles and commit subjects describe the change; the squash commit takes the PR title as its subject. They carry no private tracker IDs: CI fails a PR whose title contains one of the form `T` + six digits + `-` + number.

## Code
- Node >= 22 (`.nvmrc`), npm, TypeScript strict, ESM.
- Dependencies are pinned to exact versions (no `^` / `~`); always commit `package-lock.json`. Keep dependencies minimal.
- Gate before pushing: `npm run lint && npm run typecheck && npm test`.
- Never delete, skip or weaken tests, or add lint/type suppression comments, to pass a gate.
