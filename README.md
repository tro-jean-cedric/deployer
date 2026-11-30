# deployer

Build Docker images from a commit, push them to GitHub Container Registry (or any registry), then — on the server — pick a version and deploy it with docker compose. One CLI for both halves, with an interactive full-screen UI (keyboard **and mouse**) and plain scriptable commands.

```
 your machine                                     your server (Ubuntu + Docker)
 ────────────                                     ─────────────────────────────
 deployer build  ──▶  ghcr.io/<owner>/<repo>/*  ──▶  deployer deploy  (or: pick a version in the UI)
                        :1.4.0-0b923205                 pull → .env tag vars → compose up → checks
                        :latest                         rolls back automatically if checks fail
```

```bash
npm install -g @trojeancedric/deployer      # on the build machine AND on the server (Node ≥ 18.17)
```

## Quick start

**1. In your repository** (build machine):

```bash
deployer init          # finds your Dockerfiles, reads the git remote, writes deployer.json
deployer               # interactive UI → Build & push
# or scripted:
deployer build         # builds every default image, tags <version>-<sha8> + latest, pushes
```

**2. Connect the server** — from the same repository:

```bash
deployer setup         # guided: repo, server, ssh, deployer + docker there, a read-only registry token
deployer build --deploy
```

**Or by hand, on the server**, in the directory holding your `docker-compose.yml` and `.env`:

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u <github-user> --password-stdin   # token with read:packages
deployer               # interactive UI → Deploy latest / Pick a version / Roll back
# or scripted:
deployer versions
deployer deploy latest --yes
```

Copy `deployer.json` to the server once with `deployer sync` (see *remote* below), or by hand.

## Setting up a server: `deployer setup`

An interactive walk-through, run on your build machine. Run it again whenever something changes — the current values are the defaults.

1. **Project** — finds `deployer.json` (or creates it like `deployer init`) and asks for the GitHub repository (`owner/name`, default: the `origin` remote).
2. **Server** — host, ssh port and user, and how you log in: your usual ssh login, a key file, or a **password**. With a password, deployer creates a dedicated key (`~/.ssh/deployer_<project>`) and installs it with `ssh-copy-id`, which asks for the password once — deploys run ssh without prompts, so they need a key. It then connects (offering to trust a new host's key; a *changed* host key stops the setup).
3. **Server software** — creates the deploy directory (default `/opt/<project>` for root, `~/<project>` otherwise) and checks docker, docker compose, Node ≥ 18.17 and deployer, including installs made with nvm. It offers to install deployer when Node is there.
4. **Registry access** — prints a link that creates the right token, e.g.
   `https://github.com/settings/tokens/new?scopes=read:packages&description=<project>-vps-ghcr-pull`,
   and asks you to paste it (hidden). The token is checked with GitHub (classic, `read:packages`, warns about broader scopes) and against each image on ghcr.io, then `docker login` runs **on the server** into the project's own docker config (`remote.dockerConfig`, `.docker` in the deploy directory). The token travels over ssh's stdin, never on a command line, and the server's other docker logins are left alone.
5. **Save and verify** — writes `deployer.json`, then pulls the newest image on the server, printing the command so you can run the same check yourself:
   `ssh root@203.0.113.10 'docker --config /opt/shop/.docker pull ghcr.io/acme/shop/web:latest'`.
   Offers `deployer sync`, and points at a `.env.example` if the server has no `.env` yet.
6. **This machine** — checks that builds can push (`GHCR_TOKEN`, your `gh` login with `write:packages`, or a `docker login`).

`deployer setup --check` runs every check without asking anything and exits 1 when the server is not ready — handy after a server rebuild or a token expiry. **Set up server** in the interactive UI starts the wizard.

Your compose file selects each image's tag through a variable — that is what deployer moves:

```yaml
services:
  web:
    image: ghcr.io/acme/shop/web:${WEB_VERSION}
  api:
    image: ghcr.io/acme/shop/api:${API_VERSION:-${WEB_VERSION}}   # optional fallback
```

## The interactive UI

Run `deployer` with no command. Arrows / `j` `k` move, Enter or a **click** selects, the underlined letter is a shortcut, `esc` goes back, `q` quits, `/` filters lists, the wheel scrolls.

| Screen | What it does |
|---|---|
| **Build & push** | toggle images, set tag / git ref / `:latest` / checks / dry run, see exactly which tags will be pushed, then build with a live step list and log. Optionally deploy right after. |
| **Deploy latest** | resolves the newest published version and shows what moves, image by image (`current → new`). |
| **Pick a version** | every published version, newest first, with push dates, which images it contains, ★ latest and ● running. Enter to deploy. |
| **Roll back** | puts back what the last deploy replaced. Running it again keeps walking back. |
| **Status** | the tag each image runs, container states, the last deploy. |
| **History** | past deploys on that server; Enter re-deploys an exact set of tags. |
| **Sync to server** | copies `deployer.json` and your compose file(s) to the server. |
| **Set up server** | leaves the UI and runs `deployer setup`. |

On the server the UI acts directly. On your build machine, if `deployer.json` has a `remote` section, the deploy screens drive the server over ssh (`deployer` must be installed there too).

## Commands

```
deployer                         interactive UI (in a terminal)
deployer build [image...]        --tag T  --ref R  --platforms P  --no-latest  --checks  --deploy  --dry-run  --plan
deployer versions                --limit N  --json
deployer deploy [tag|latest]     --images a,b  --yes
deployer rollback                --yes
deployer status                  --json
deployer history                 --json
deployer sync
deployer setup                   --check
deployer init                    --force
global: -c/--config <file> (or $DEPLOYER_CONFIG), --help, --version
```

Exit codes: 0 success, 1 failure, 130 cancelled. Data goes to stdout (`--json`, the built tag), progress to stderr — so `TAG=$(deployer build)` works.

## What a build does

1. Checks docker + buildx, and logs in to the registry: `GHCR_TOKEN` (or `DEPLOYER_TOKEN`/`GITHUB_TOKEN`) if set, else an existing `docker login`, else your `gh` CLI token (needs `write:packages`: `gh auth refresh -s write:packages`).
2. Resolves `ref` to a commit and warns about uncommitted or unpushed work.
3. Exports **the committed tree** with `git archive` — uncommitted edits and local `node_modules` never reach an image.
4. Computes the tag from `version.format` (default `{version}-{sha}`, version read from `version.file` *at that commit*).
5. Optionally runs your `checks` against that exported tree (`--checks`).
6. `docker buildx build --platform … --push` per image, with OCI labels (`revision`, `version`, `created`), tagged `:<tag>` and `:latest`. The `source` label **and** index annotation link the GHCR package to the repository, so it is listed under the repo's *Packages* and inherits its visibility and access. (buildx pushes an image index whenever it attaches provenance or builds several platforms, and GHCR reads the link from the index; a builder that pushes a single manifest gets a retry with the source on the manifest only.)

Building on an Apple Silicon Mac for an x86 server: keep `"platforms": ["linux/amd64"]` and enable *Use Rosetta for x86_64/amd64 emulation* in Docker Desktop — it is many times faster than QEMU.

## What a deploy does

1. Takes a lock (`.deployer/lock`) so two deploys never overlap.
2. **Pulls the new images first** — a missing tag or a refused login stops here, with nothing changed.
3. Writes the tag variables into `.env` (atomically, keeping its permissions and every other line).
   If an image you are *not* deploying follows a variable you are moving (`${API_VERSION:-${WEB_VERSION}}`) and has no variable of its own, it is first pinned to the tag it runs today — so a web-only release never drags api to a tag that does not exist.
4. `docker compose up -d --pull never` (only the images just pulled are used — handy when the server cannot reach Docker Hub).
5. Waits for the deployed containers to be running/healthy, runs the HTTP `healthcheck`, then your `postDeploy` hooks.
6. If any of that fails, the previous tags are written back and compose is run again (`autoRollback`).
7. Records the deploy in `.deployer/history.json` (who, when, every variable before/after).

## deployer.json

```jsonc
{
  "name": "shop",
  "repo": "acme/shop",                       // default: parsed from `git remote get-url origin`
  "imagePrefix": "ghcr.io/acme/shop",        // default: ghcr.io/<repo>, lower-cased
  "ref": "main",                             // default: HEAD
  "version": { "file": "package.json", "format": "{version}-{sha}" },
                                             // placeholders: {version} {sha} {branch} {date} {time}
  "platforms": ["linux/amd64"],
  "pushLatest": true,
  "images": {
    "web": { "context": "frontend", "dockerfile": "frontend/Dockerfile", "tagVar": "WEB_VERSION" },
    "api": {
      "context": "backend",
      "tagVar": "API_VERSION",               // default: <KEY>_VERSION
      "tagVarFallback": "WEB_VERSION",       // what compose falls back to, if anything
      "buildArgs": { "NODE_ENV": "production" },
      "target": "runtime",
      "extraArgs": ["--secret", "id=npm,src=.npmrc"]
    },
    "migrator": { "context": "backend", "service": false },      // built, but not a compose service
    "tools":    { "context": "tools", "default": false,          // only built when named
                  "versioned": false, "tags": ["v{arg:V}"], "buildArgs": { "V": "3" } }
  },
  "checks": [{ "name": "tests", "cwd": "backend", "run": "npm ci && npm test" }],
  "deploy": {
    "dir": ".",                               // default: where deployer.json is
    "composeFile": "docker-compose.yml",
    "envFile": ".env",
    "pull": "never",                          // --pull for `compose up`: never | missing | always
    "up": "all",                              // recreate all services, or only "deployed" ones
    "healthcheck": { "url": "http://localhost:3000/health", "timeout": 90, "expectStatus": 200 },
    "waitForServices": true,
    "postDeploy": [{ "name": "migrate", "run": "docker compose exec -T api npm run migrate" }],
    "autoRollback": true,
    "keepHistory": 30
  },
  "remote": {                                 // optional: drive the server from the build machine
    "host": "203.0.113.10",
    "user": "deploy",
    "port": 22,
    "identityFile": "~/.ssh/deploy_key",      // also sets IdentitiesOnly=yes
    "dir": "~/shop",
    "command": "deployer",                    // how to run deployer there (setup writes the nvm form when needed)
    "dockerConfig": ".docker",                // DOCKER_CONFIG for this project, inside "dir": its own registry login
    "files": [{ "from": "deploy/docker-compose.prod.yml", "to": "docker-compose.yml" }]
  }
}
```

`examples/sentinel.deployer.json` is a complete real-world config (five images, an opt-in emulator image tagged `api-34`, fallback variables, CI-style checks, a post-deploy smoke test) that produces exactly the same images and tags as a hand-written `build-images.sh`.

## Listing versions

For `ghcr.io`, versions come from the GitHub Packages API (it knows when each was pushed). The token is taken from `DEPLOYER_TOKEN`/`GHCR_TOKEN`/`GITHUB_TOKEN`, else the server's `docker login ghcr.io` credentials, else `gh auth token` — it needs **read:packages** (a classic PAT; fine-grained tokens fall back to the registry API). Any other registry uses the Docker Registry v2 API, reading dates from the images' `created` label.

## Development

```bash
npm install
npm run dev -- --help       # run from source (tsx)
npm run typecheck && npm test && npm run build
npm publish                 # prepublishOnly runs typecheck + tests + build
```

The UI is dependency-free on purpose (ANSI, raw-mode keys and SGR mouse are hand-rolled in `src/tui/`), and so is the CLI: no runtime dependencies at all.
