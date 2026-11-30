# deployer

`@trojeancedric/deployer` — build Docker images from a commit, push them (GHCR or any registry), and on the server pick a version and deploy it with docker compose. One npm-published CLI with a full-screen interactive UI (`deployer`) and scriptable commands.

## Commands

```bash
npm install
npm run dev -- <args>        # run from source via tsx
npm run typecheck            # tsc --noEmit
npm test                     # node --test via tsx (test/*.test.ts)
npm run build                # tsup → dist/deployer.js (single ESM file, shebang, __VERSION__ injected)
```

## Layout

- `src/bin/deployer.ts` — entry: command table, help, the single error handler (DeployerError → exit code)
- `src/cli/` — tiny argv parser and the scripted commands (stdout = data, stderr = progress); `setup.ts` is the `deployer setup` wizard, with line-by-line questions from `prompt.ts` (readline on stderr, hidden input for tokens)
- `src/core/` — everything real: `config` (schema + defaults, hand-validated), `build` (git archive → buildx --push), `deploy` (lock → pull → .env → compose up → checks → auto-rollback → history), `registry` (GitHub Packages API, Registry v2 fallback), `remote` (ssh/scp), `setup` (prompt-free pieces of the setup wizard: ssh test, server probe, token checks, server-side registry login, pull test), `envfile`, `docker`, `git`, `init`
- `src/tui/` — dependency-free UI engine copied from the Sentinel CLI (`ansi`, `input`, `app`, `widgets`) plus `screens/`; `backend.ts` lets every deploy screen work locally or over ssh

## Rules

- **No runtime dependencies.** The UI and CLI are hand-rolled; do not add Ink/commander/etc.
- Subprocesses go through `src/util/exec.ts` with array args — no `shell: true`. User hooks/checks run via explicit `sh -c`.
- Long tasks report through `Reporter` (`src/util/reporter.ts`); the UI must never write to stdout/stderr directly while it owns the screen.
- A deploy must pull every image it will run **before** writing `.env`; keep that ordering.
- Node ≥ 18.17 is the floor (Ubuntu 24.04 ships 18.19).
