import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DeployerError } from '../util/errors.js'
import { run, runOk } from '../util/exec.js'
import type { Reporter } from '../util/reporter.js'

export function registryOf(repository: string): string {
  const first = repository.split('/')[0]
  // Docker Hub names have no registry host ("library/redis", "user/app").
  return first.includes('.') || first.includes(':') || first === 'localhost' ? first : 'docker.io'
}

export async function assertDocker(opts: { buildx?: boolean } = {}): Promise<void> {
  const version = await run('docker', ['version', '--format', '{{.Client.Version}}'])
  if (version.code === 127) throw new DeployerError('docker is not installed (https://docs.docker.com/engine/install/)')
  const info = await run('docker', ['info', '--format', '{{.ServerVersion}}'])
  if (info.code !== 0) {
    const detail = info.stderr.toLowerCase()
    if (detail.includes('permission denied')) {
      throw new DeployerError('Docker is running but this user cannot reach it.\nAdd yourself to the docker group: sudo usermod -aG docker $USER  (then log in again)')
    }
    throw new DeployerError('The Docker daemon is not running — start Docker (Desktop) and retry')
  }
  if (opts.buildx) {
    const bx = await run('docker', ['buildx', 'version'])
    if (bx.code !== 0) throw new DeployerError('docker buildx is required (bundled with Docker Desktop; on Linux: apt install docker-buildx-plugin)')
  }
}

/** `docker compose` (v2 plugin) or the legacy `docker-compose` binary. */
let composeCmd: [string, string[]] | undefined
export async function compose(): Promise<[string, string[]]> {
  if (composeCmd) return composeCmd
  if ((await run('docker', ['compose', 'version'])).code === 0) composeCmd = ['docker', ['compose']]
  else if ((await run('docker-compose', ['version'])).code === 0) composeCmd = ['docker-compose', []]
  else throw new DeployerError('docker compose is not installed (apt install docker-compose-plugin)')
  return composeCmd
}

interface DockerConfigFile {
  auths?: Record<string, { auth?: string; identitytoken?: string }>
  credsStore?: string
  credHelpers?: Record<string, string>
}

function readDockerConfig(): DockerConfigFile {
  const dir = process.env.DOCKER_CONFIG ?? join(homedir(), '.docker')
  try {
    return JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as DockerConfigFile
  } catch {
    return {}
  }
}

export interface Credentials {
  username: string
  secret: string
}

/**
 * The credentials `docker login <registry>` stored: from a credential helper
 * (Docker Desktop, pass, secretservice) or the base64 `auth` in config.json
 * (the usual case on an Ubuntu server).
 */
export async function dockerCredentials(registry: string): Promise<Credentials | undefined> {
  const cfg = readDockerConfig()
  const keys = [registry, `https://${registry}`, `https://${registry}/v1/`, `https://${registry}/v2/`]
  const helper = keys.map((k) => cfg.credHelpers?.[k]).find(Boolean) ?? cfg.credsStore
  if (helper) {
    for (const key of keys) {
      const res = await run(`docker-credential-${helper}`, ['get'], { input: key })
      if (res.code === 0) {
        try {
          const parsed = JSON.parse(res.stdout) as { Username?: string; Secret?: string }
          if (parsed.Secret) return { username: parsed.Username ?? '', secret: parsed.Secret }
        } catch { /* try the next key */ }
      }
    }
  }
  for (const key of keys) {
    const entry = cfg.auths?.[key]
    if (entry?.auth) {
      const decoded = Buffer.from(entry.auth, 'base64').toString('utf8')
      const i = decoded.indexOf(':')
      if (i > 0) return { username: decoded.slice(0, i), secret: decoded.slice(i + 1) }
    }
  }
  return undefined
}

export async function isLoggedIn(registry: string): Promise<boolean> {
  const cfg = readDockerConfig()
  if (cfg.auths && Object.keys(cfg.auths).some((k) => k === registry || k.includes(`//${registry}`))) {
    // With a creds store, auths only lists the registry; trust it like `docker` does.
    return true
  }
  return (await dockerCredentials(registry)) !== undefined
}

export async function dockerLogin(registry: string, username: string, secret: string): Promise<void> {
  await runOk('docker', ['login', registry, '-u', username, '--password-stdin'], { input: secret })
}

/** A token for the GitHub API / ghcr, from the environment or the gh CLI. */
export function envToken(): string | undefined {
  return process.env.DEPLOYER_TOKEN || process.env.GHCR_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || undefined
}

export async function ghToken(): Promise<string | undefined> {
  const res = await run('gh', ['auth', 'token'])
  return res.code === 0 && res.stdout.trim() ? res.stdout.trim() : undefined
}

/**
 * Make sure we can push to `registry` — same order as build-images.sh:
 * GHCR_TOKEN (explicit) → an existing docker login → the gh CLI's token.
 */
export async function ensurePushLogin(registry: string, owner: string | undefined, reporter: Reporter): Promise<void> {
  if (registry !== 'ghcr.io') {
    if (!/^(localhost|127\.0\.0\.1)(:|$)/.test(registry) && !(await isLoggedIn(registry))) reporter.warn(`Not logged in to ${registry} — run \`docker login ${registry}\` if the push is refused`)
    return
  }
  const token = envToken()
  if (token) {
    const user = process.env.GHCR_USER || owner || 'token'
    reporter.step(`Logging in to ${registry} as ${user} (token from the environment)`)
    await dockerLogin(registry, user, token)
    return
  }
  if (await isLoggedIn(registry)) return

  const status = await run('gh', ['auth', 'status'])
  if (status.code === 127) {
    throw new DeployerError(`Not logged in to ${registry}. Either:\n  • export GHCR_TOKEN=<a token with write:packages>\n  • docker login ${registry}\n  • install the GitHub CLI and run gh auth login`)
  }
  if (status.code !== 0) throw new DeployerError("gh is not logged in: run 'gh auth login'")
  if (!(status.stdout + status.stderr).includes('write:packages')) {
    throw new DeployerError('Your gh token cannot push images. Run: gh auth refresh -h github.com -s write:packages')
  }
  const user = await runOk('gh', ['api', 'user', '--jq', '.login'])
  reporter.step(`Logging in to ${registry} as ${user} (gh token)`)
  await dockerLogin(registry, user, (await ghToken()) ?? '')
}

export const DOCKER_TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/
