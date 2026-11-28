import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, userInfo } from 'node:os'
import { join } from 'node:path'
import { DeployerError } from '../util/errors.js'
import { run, stream } from '../util/exec.js'
import type { Reporter } from '../util/reporter.js'
import { deployableImages, type Config, type Image } from './config.js'
import { assertDocker, compose, dockerLogin, envToken, isLoggedIn, registryOf } from './docker.js'
import { EnvFile } from './envfile.js'
import type { Project } from './project.js'

/**
 * pull → deploy, the "run there" half. A deploy moves some images to a tag by
 * rewriting their tag variables in the server's .env, then lets compose
 * recreate what changed. Images are pulled *before* .env is touched, so a
 * missing tag or a refused login leaves the running stack exactly as it was.
 */

export interface Target {
  image: Image
  tag: string
}

export interface HistoryEntry {
  id: string
  at: string
  user: string
  host: string
  /** Image key → tag it was moved to. */
  images: Record<string, string>
  /** Every .env variable written, with its value before (null = absent). */
  vars: Record<string, { from: string | null; to: string }>
  status: 'success' | 'failed' | 'rolled-back'
  /** Set when this deploy was a `rollback`: the id of the deploy it undid. */
  rollbackOf?: string
  error?: string
  seconds: number
}

export interface DeployOptions {
  signal?: AbortSignal
  /** Skip the post-deploy hooks (rollback uses this to stay fast). */
  skipHooks?: boolean
  /** Do not record a history entry (an auto-rollback is part of its deploy's entry). */
  noHistory?: boolean
  /** This deploy undoes the history entry with this id. */
  rollbackOf?: string
}

export interface ImageState {
  image: Image
  /** The tag the .env selects (own variable, else its fallback). */
  tag?: string
  source: 'var' | 'fallback' | 'unset'
}

// ── paths, lock, history ────────────────────────────────────────────────────

function stateDir(config: Config): string {
  const dir = join(config.deploy.dir, '.deployer')
  // Explicit mode: some servers run with umask 077 and some with 022.
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

export function envPath(config: Config): string {
  return join(config.deploy.dir, config.deploy.envFile)
}

function historyPath(config: Config): string {
  return join(config.deploy.dir, '.deployer', 'history.json')
}

export function readHistory(config: Config): HistoryEntry[] {
  try {
    return JSON.parse(readFileSync(historyPath(config), 'utf8')) as HistoryEntry[]
  } catch {
    return []
  }
}

function appendHistory(config: Config, entry: HistoryEntry): void {
  stateDir(config)
  const all = [entry, ...readHistory(config)].slice(0, config.deploy.keepHistory)
  writeFileSync(historyPath(config), `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 })
}

function acquireLock(config: Config): () => void {
  const path = join(stateDir(config), 'lock')
  const mine = JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString() })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, mine, { flag: 'wx', mode: 0o600 })
      return () => rmSync(path, { force: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      let holder: { pid?: number; host?: string; at?: string } = {}
      try { holder = JSON.parse(readFileSync(path, 'utf8')) } catch { /* unreadable: treat as stale */ }
      const alive = holder.pid !== undefined && holder.host === hostname() && pidAlive(holder.pid)
      if (alive) {
        throw new DeployerError(`Another deploy is running (pid ${holder.pid}, started ${holder.at}).\nIf it is not, remove ${path}`)
      }
      rmSync(path, { force: true })
    }
  }
  throw new DeployerError(`Could not take the deploy lock at ${path}`)
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

// ── state ───────────────────────────────────────────────────────────────────

export function currentState(config: Config): ImageState[] {
  const env = new EnvFile(envPath(config))
  return deployableImages(config).map((image) => {
    const own = env.get(image.tagVar)
    if (own) return { image, tag: own, source: 'var' }
    const fb = image.tagVarFallback ? env.get(image.tagVarFallback) : undefined
    if (fb) return { image, tag: fb, source: 'fallback' }
    return { image, source: 'unset' }
  })
}

/**
 * The .env writes a deploy needs. Moving a variable that another image falls
 * back to would drag that image along to a tag that may not exist, so such an
 * image is first pinned to the tag it runs today (build-images.sh does the same).
 */
export function planVars(config: Config, targets: Target[], env: Map<string, string>): {
  set: Array<{ key: string; value: string; reason: string }>
  warnings: string[]
  /** Images that move implicitly (they follow a moved variable and have none of their own). */
  dragged: Target[]
} {
  const set: Array<{ key: string; value: string; reason: string }> = []
  const warnings: string[] = []
  const dragged: Target[] = []
  const moving = new Set(targets.map((t) => t.image.key))
  const changed = new Set(targets.map((t) => t.image.tagVar))

  for (const img of deployableImages(config)) {
    if (moving.has(img.key) || !img.tagVarFallback || !changed.has(img.tagVarFallback)) continue
    if (env.get(img.tagVar)) continue
    const today = env.get(img.tagVarFallback)
    if (today) {
      set.push({ key: img.tagVar, value: today, reason: `pin ${img.key} to the tag it runs today` })
    } else {
      const tag = targets.find((t) => t.image.tagVar === img.tagVarFallback)!.tag
      warnings.push(`${img.key} follows ${img.tagVarFallback}, which is not set yet — it moves to ${tag} too`)
      dragged.push({ image: img, tag })
    }
  }
  for (const t of targets) set.push({ key: t.image.tagVar, value: t.tag, reason: `${t.image.key} → ${t.tag}` })
  return { set, warnings, dragged }
}

// ── docker steps ────────────────────────────────────────────────────────────

async function composeArgs(config: Config): Promise<[string, string[]]> {
  const [cmd, base] = await compose()
  const args = [...base, '-f', config.deploy.composeFile]
  if (config.deploy.envFile !== '.env') args.push('--env-file', config.deploy.envFile)
  return [cmd, args]
}

async function ensurePullLogin(registry: string, reporter: Reporter): Promise<void> {
  // A local registry normally has no auth at all.
  if (/^(localhost|127\.0\.0\.1)(:|$)/.test(registry)) return
  if (await isLoggedIn(registry)) return
  const token = envToken()
  if (token && registry === 'ghcr.io') {
    reporter.step(`Logging in to ${registry} (token from the environment)`)
    await dockerLogin(registry, process.env.GHCR_USER || 'token', token)
    return
  }
  reporter.warn(`Not logged in to ${registry}; private images will be refused. Run: docker login ${registry}`)
}

interface PsEntry { Service?: string; State?: string; Health?: string; Status?: string; Image?: string }

export async function composePs(config: Config): Promise<PsEntry[]> {
  const [cmd, args] = await composeArgs(config)
  const res = await run(cmd, [...args, 'ps', '--all', '--format', 'json'], { cwd: config.deploy.dir })
  if (res.code !== 0) return []
  const text = res.stdout.trim()
  if (!text) return []
  // Compose < 2.21 prints one JSON array; newer versions print one object per line.
  try {
    const parsed = JSON.parse(text) as PsEntry | PsEntry[]
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    return text.split('\n').flatMap((line) => {
      try { return [JSON.parse(line) as PsEntry] } catch { return [] }
    })
  }
}

async function waitForServices(config: Config, services: string[], reporter: Reporter, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  reporter.step(`Waiting for ${services.join(', ')} to be up`)
  let last = ''
  for (;;) {
    const ps = await composePs(config)
    const states = services.map((svc) => {
      const entries = ps.filter((e) => e.Service === svc)
      if (entries.length === 0) return { svc, ok: false, bad: false, text: 'not created' }
      const bad = entries.some((e) => e.State === 'exited' || e.State === 'dead' || e.State === 'restarting')
      const ok = entries.every((e) => e.State === 'running' && (!e.Health || e.Health === 'healthy'))
      return { svc, ok, bad, text: entries.map((e) => e.Health ? `${e.State} (${e.Health})` : e.State).join(', ') }
    })
    const summary = states.map((s) => `${s.svc}: ${s.text}`).join(' · ')
    if (summary !== last) reporter.info(summary)
    last = summary
    if (states.every((s) => s.ok)) return
    if (Date.now() > deadline) {
      const failing = states.filter((s) => !s.ok).map((s) => `${s.svc} is ${s.text}`)
      throw new DeployerError(`Services did not come up within ${Math.round(timeoutMs / 1000)} s: ${failing.join(', ')}`)
    }
    // A crash loop is final enough after the first grace period.
    if (states.some((s) => s.bad) && Date.now() > deadline - timeoutMs + 20_000) {
      const failing = states.filter((s) => s.bad).map((s) => `${s.svc} is ${s.text}`)
      throw new DeployerError(`Service failed after deploy: ${failing.join(', ')}\nSee: docker compose logs ${states.filter((s) => s.bad).map((s) => s.svc).join(' ')}`)
    }
    await sleep(2000)
  }
}

async function healthcheck(config: Config, reporter: Reporter): Promise<void> {
  const hc = config.deploy.healthcheck
  if (!hc) return
  const timeout = (hc.timeout ?? 90) * 1000
  const deadline = Date.now() + timeout
  reporter.step(`Health check ${hc.url}`)
  let lastError = ''
  while (Date.now() < deadline) {
    try {
      const res = await fetch(hc.url, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
      const ok = hc.expectStatus ? res.status === hc.expectStatus : res.status < 400
      if (ok) {
        reporter.success(`Health check passed (HTTP ${res.status})`)
        return
      }
      lastError = `HTTP ${res.status}`
    } catch (err) {
      lastError = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err)
    }
    await sleep(2000)
  }
  throw new DeployerError(`Health check ${hc.url} failed after ${Math.round(timeout / 1000)} s (${lastError})`)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ── deploy ──────────────────────────────────────────────────────────────────

export interface DeployResult {
  entry: HistoryEntry
}

export async function deploy(project: Project, targets: Target[], reporter: Reporter, opts: DeployOptions = {}): Promise<DeployResult> {
  const { config } = project
  if (targets.length === 0) throw new DeployerError('Nothing to deploy: no images selected')
  if (!project.canDeploy) throw new DeployerError(`No compose file at ${project.composePath}`)
  const started = Date.now()

  await assertDocker()
  const release = acquireLock(config)
  const env = new EnvFile(envPath(config))
  const before = env.vars
  const { set, warnings, dragged } = planVars(config, targets, before)
  const vars: HistoryEntry['vars'] = {}
  for (const s of set) vars[s.key] = { from: before.get(s.key) ?? null, to: s.value }
  const entry: HistoryEntry = {
    id: new Date().toISOString().replace(/[-:.TZ]/g, ''),
    at: new Date().toISOString(),
    user: safeUser(),
    host: hostname(),
    images: Object.fromEntries(targets.map((t) => [t.image.key, t.tag])),
    vars,
    status: 'failed',
    seconds: 0,
    ...(opts.rollbackOf ? { rollbackOf: opts.rollbackOf } : {}),
  }
  let envWritten = false

  try {
    for (const w of warnings) reporter.warn(w)

    // 1. Pull exactly the new images — nothing on the server changes yet.
    for (const registry of new Set(targets.map((t) => registryOf(t.image.repository)))) {
      await ensurePullLogin(registry, reporter)
    }
    for (const t of [...targets, ...dragged]) {
      const ref = `${t.image.repository}:${t.tag}`
      reporter.step(`Pulling ${ref}`)
      const code = await stream('docker', ['pull', ref], { signal: opts.signal, onLine: (l) => reporter.output(l) })
      if (code !== 0) {
        if (dragged.includes(t)) {
          throw new DeployerError(
            `${t.image.key} has no ${t.image.tagVar} of its own, so it would follow ${t.image.tagVarFallback} to ${t.tag} — but ${ref} does not exist.\n` +
            `Deploy ${t.image.key} at a tag it has, or set ${t.image.tagVar} in ${config.deploy.envFile}. Nothing was changed.`,
          )
        }
        throw new DeployerError(`Could not pull ${ref} — does the tag exist, and is this server logged in? Nothing was changed.`)
      }
    }

    // 2. Point .env at them.
    reporter.step(`Updating ${config.deploy.envFile}`)
    for (const s of set) {
      reporter.info(`${s.key}=${s.value}   ${s.reason}`)
      env.set(s.key, s.value)
    }
    env.save()
    envWritten = true

    // 3. Recreate.
    await up(config, targets, reporter)

    // 4. Verify.
    const services = [...new Set(targets.map((t) => t.image.service!).filter(Boolean))]
    if (config.deploy.waitForServices) await waitForServices(config, services, reporter)
    await healthcheck(config, reporter)
    if (!opts.skipHooks) await runHooks(config, reporter)

    entry.status = 'success'
    reporter.success(`Deployed ${targets.map((t) => `${t.image.key}:${t.tag}`).join(', ')}`)
    return { entry }
  } catch (err) {
    entry.error = err instanceof Error ? err.message : String(err)
    const restorable = Object.values(vars).some((v) => v.from !== null && v.from !== v.to)
    if (envWritten && config.deploy.autoRollback && !restorable) {
      reporter.fail?.(entry.error)
      reporter.warn('Nothing to roll back to (no previous tags in .env) — the new containers were left as they are')
    }
    if (envWritten && config.deploy.autoRollback && restorable) {
      reporter.fail?.(entry.error)
      reporter.warn(`Deploy failed: ${entry.error.split('\n')[0]}`)
      reporter.step('Rolling back to the previous tags')
      try {
        const restore = new EnvFile(envPath(config))
        for (const [key, v] of Object.entries(vars)) {
          if (v.from === null) restore.unset(key)
          else restore.set(key, v.from)
          reporter.info(v.from === null ? `unset ${key}` : `${key}=${v.from}`)
        }
        restore.save()
        await up(config, targets, reporter)
        entry.status = 'rolled-back'
        reporter.warn('Rolled back — the previous version is running again')
      } catch (rollbackErr) {
        reporter.warn(`Rollback failed too: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`)
      }
    }
    throw err
  } finally {
    entry.seconds = Math.round((Date.now() - started) / 1000)
    if (!opts.noHistory && (envWritten || entry.status === 'success')) appendHistory(config, entry)
    release()
  }
}

async function up(config: Config, targets: Target[], reporter: Reporter): Promise<void> {
  const [cmd, args] = await composeArgs(config)
  const upArgs = [...args, 'up', '-d', '--pull', config.deploy.pull]
  if (config.deploy.up === 'deployed') upArgs.push(...new Set(targets.map((t) => t.image.service!)))
  reporter.step(`${cmd} ${upArgs.join(' ')}`)
  const tail: string[] = []
  const code = await stream(cmd, upArgs, {
    cwd: config.deploy.dir,
    onLine: (l) => {
      reporter.output(l)
      tail.push(l.trim())
      if (tail.length > 4) tail.shift()
    },
  })
  if (code !== 0) throw new DeployerError(`docker compose up failed (exit ${code})\n${tail.join('\n')}`)
}

async function runHooks(config: Config, reporter: Reporter): Promise<void> {
  for (const hook of config.deploy.postDeploy) {
    reporter.step(`Hook: ${hook.name}`)
    // stdin is closed on purpose: a `compose exec` inside a hook would swallow ours.
    const code = await stream('sh', ['-c', hook.run], { cwd: config.deploy.dir, onLine: (l) => reporter.output(l) })
    if (code !== 0) throw new DeployerError(`Hook "${hook.name}" failed (exit ${code})`)
  }
}

function safeUser(): string {
  try { return userInfo().username } catch { return process.env.USER ?? 'unknown' }
}

/**
 * Targets that put back what the most recent still-standing deploy replaced.
 * Rollbacks and the deploys they undid are skipped, so running `rollback`
 * again keeps walking back instead of flip-flopping between two versions.
 */
export function rollbackTargets(
  project: Project,
  history: HistoryEntry[] = readHistory(project.config),
): { targets: Target[]; entry: HistoryEntry } | undefined {
  const undone = new Set(history.filter((h) => h.status === 'success' && h.rollbackOf).map((h) => h.rollbackOf!))
  const last = history.find((h) => h.status === 'success' && !h.rollbackOf && !undone.has(h.id))
  if (!last) return undefined
  const targets: Target[] = []
  for (const img of deployableImages(project.config)) {
    const v = last.vars[img.tagVar]
    if (v?.from && last.images[img.key]) targets.push({ image: img, tag: v.from })
  }
  return targets.length ? { targets, entry: last } : undefined
}

/** Pick targets for a release tag: the chosen images, or every image published under it. */
export function targetsFor(project: Project, tag: string, available: string[] | undefined, only?: string[]): Target[] {
  const images = deployableImages(project.config)
  if (only?.length) {
    const unknown = only.filter((k) => !images.some((i) => i.key === k))
    if (unknown.length) throw new DeployerError(`Not a deployable image: ${unknown.join(', ')} (have: ${images.map((i) => i.key).join(', ')})`)
  }
  return images
    .filter((img) => (only?.length ? only.includes(img.key) : available ? available.includes(img.key) : true))
    .map((image) => ({ image, tag }))
}

export function hasEnv(config: Config): boolean {
  return existsSync(envPath(config))
}
