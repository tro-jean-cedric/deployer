import { createInterface } from 'node:readline'
import { build, planBuild, rolloutCommand } from '../core/build.js'
import { deployableImages, loadConfig } from '../core/config.js'
import { currentState, deploy, readHistory, rollbackTargets, targetsFor, type Target } from '../core/deploy.js'
import { initConfig } from '../core/init.js'
import { openProject, type Project } from '../core/project.js'
import { latestRelease, listReleases } from '../core/registry.js'
import { remoteRun, sshCommandLine, syncToRemote } from '../core/remote.js'
import { relativeTime } from '../tui/theme.js'
import { DeployerError } from '../util/errors.js'
import { consoleReporter as r, printHint } from '../util/reporter.js'
import { list, type Parsed } from './args.js'

async function project(flags: Parsed['flags']): Promise<Project> {
  return openProject(loadConfig(typeof flags.config === 'string' ? flags.config : undefined))
}

function out(data: unknown): void {
  process.stdout.write(`${typeof data === 'string' ? data : JSON.stringify(data, null, 2)}\n`)
}

async function confirm(question: string, yes: boolean): Promise<void> {
  if (yes) return
  if (!process.stdin.isTTY) throw new DeployerError('Refusing to deploy without confirmation: pass --yes')
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  const answer = await new Promise<string>((res) => rl.question(`${question} [y/N] `, res))
  rl.close()
  if (!/^y(es)?$/i.test(answer.trim())) throw new DeployerError('Cancelled', 130)
}

function withSignal<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctl = new AbortController()
  let interrupts = 0
  const onInt = () => {
    interrupts++
    if (interrupts > 1) process.exit(130)
    process.stderr.write('\nStopping… (ctrl+c again to force)\n')
    ctl.abort()
  }
  process.on('SIGINT', onInt)
  return fn(ctl.signal).finally(() => process.off('SIGINT', onInt))
}

function describeTargets(targets: Target[], p: Project): string {
  const state = new Map(currentState(p.config).map((s) => [s.image.key, s.tag]))
  return targets.map((t) => `  ${t.image.key.padEnd(16)} ${state.get(t.image.key) ?? '(unset)'} → ${t.tag}`).join('\n')
}

// ── commands ────────────────────────────────────────────────────────────────

export async function cmdBuild({ positionals, flags }: Parsed): Promise<void> {
  const p = await project(flags)
  const opts = {
    images: positionals,
    tag: typeof flags.tag === 'string' ? flags.tag : undefined,
    ref: typeof flags.ref === 'string' ? flags.ref : undefined,
    platforms: list(flags.platforms),
    pushLatest: typeof flags.latest === 'boolean' ? flags.latest : undefined,
    runChecks: flags.checks === true,
    dryRun: flags['dry-run'] === true,
  }
  if (flags.plan) {
    const plan = await planBuild(p, opts)
    out({ tag: plan.tag, sha: plan.sha, ref: plan.ref, images: plan.tags })
    return
  }
  const result = await withSignal((signal) => build(p, r, { ...opts, signal }))
  if (opts.dryRun) return
  out(result.tag)

  const keys = result.images.filter((i) => i.service && i.versioned).map((i) => i.key)
  if (keys.length === 0) return
  const deployArgs = ['deploy', result.tag, '--images', keys.join(','), '--yes']
  if (flags.deploy) {
    await withSignal((signal) => remoteRun(p.config, deployArgs, r, signal))
    return
  }
  printHint('\nRoll it out on the server:')
  printHint(p.config.remote ? `  ${sshCommandLine(p.config.remote, deployArgs)}` : `  ${rolloutCommand(result)}`)
  if (p.config.remote) printHint('  (or next time: deployer build --deploy)')
}

export async function cmdVersions({ flags }: Parsed): Promise<void> {
  const p = await project(flags)
  const images = deployableImages(p.config)
  const listing = await listReleases(images)
  for (const e of listing.errors) r.warn(`${e.image}: ${e.message}`)
  const limit = typeof flags.limit === 'string' ? Number(flags.limit) : 20
  const releases = listing.releases.slice(0, limit)
  if (flags.json) {
    out(releases)
    return
  }
  const running = new Set(p.canDeploy ? currentState(p.config).map((s) => s.tag) : [])
  const latest = latestRelease(listing)?.tag
  if (releases.length === 0) {
    r.info('No published versions yet. Build one with `deployer build`.')
    return
  }
  const width = Math.max(...releases.map((x) => x.tag.length), 3)
  for (const rel of releases) {
    const marks = [rel.tag === latest ? 'latest' : '', running.has(rel.tag) ? 'running' : ''].filter(Boolean).join(', ')
    const imgs = rel.images.length === images.length ? 'all images' : rel.images.join(' ')
    out(`${rel.tag.padEnd(width)}  ${(rel.created ? relativeTime(rel.created) : '').padEnd(10)}  ${imgs}${marks ? `  (${marks})` : ''}`)
  }
}

export async function cmdDeploy({ positionals, flags }: Parsed): Promise<void> {
  const p = await project(flags)
  const only = list(flags.images)
  let tag = positionals[0] ?? 'latest'
  let available: string[] | undefined
  if (tag === 'latest' || !only) {
    const listing = await listReleases(deployableImages(p.config)).catch((err) => {
      if (tag === 'latest') throw err
      r.warn(`Could not list published versions (${err instanceof Error ? err.message.split('\n')[0] : err}); deploying every image at ${tag}`)
      return undefined
    })
    if (listing) {
      const rel = tag === 'latest' ? latestRelease(listing) : listing.releases.find((x) => x.tag === tag)
      if (!rel) throw new DeployerError(tag === 'latest' ? 'No published versions found' : `No image is published under tag ${tag}`)
      tag = rel.tag
      available = rel.images
    }
  }
  const targets = targetsFor(p, tag, available, only)
  if (targets.length === 0) throw new DeployerError(`None of the selected images exist at ${tag}`)
  r.step(`Deploy ${tag} to ${p.config.deploy.dir}`)
  process.stderr.write(`${describeTargets(targets, p)}\n`)
  await confirm('Proceed?', flags.yes === true)
  await withSignal((signal) => deploy(p, targets, r, { signal }))
}

export async function cmdRollback({ flags }: Parsed): Promise<void> {
  const p = await project(flags)
  const rb = rollbackTargets(p)
  if (!rb) throw new DeployerError('Nothing to roll back to: no successful deploy with a previous version in the history')
  r.step(`Roll back the deploy of ${rb.entry.at} (${Object.entries(rb.entry.images).map(([k, v]) => `${k}:${v}`).join(', ')})`)
  process.stderr.write(`${describeTargets(rb.targets, p)}\n`)
  await confirm('Roll back?', flags.yes === true)
  await withSignal((signal) => deploy(p, rb.targets, r, { signal, rollbackOf: rb.entry.id }))
}

export async function cmdStatus({ flags }: Parsed): Promise<void> {
  const p = await project(flags)
  if (!p.canDeploy) throw new DeployerError(`No compose file at ${p.composePath} — status is for the server's deploy directory`)
  const state = currentState(p.config)
  const last = readHistory(p.config)[0]
  if (flags.json) {
    out({ images: state.map((s) => ({ image: s.image.key, service: s.image.service, tag: s.tag ?? null, source: s.source })), last: last ?? null })
    return
  }
  for (const s of state) {
    out(`${s.image.key.padEnd(16)} ${(s.tag ?? '(unset)').padEnd(28)} ${s.source === 'fallback' ? `via ${s.image.tagVarFallback}` : ''}`)
  }
  if (last) printHint(`\nLast deploy: ${last.status} ${relativeTime(last.at)} by ${last.user} (${Object.entries(last.images).map(([k, v]) => `${k}:${v}`).join(', ')})`)
}

export async function cmdHistory({ flags }: Parsed): Promise<void> {
  const p = await project(flags)
  const history = readHistory(p.config)
  if (flags.json) return out(history)
  if (history.length === 0) return r.info('No deploys recorded yet.')
  for (const h of history) {
    out(`${h.at.slice(0, 19).replace('T', ' ')}  ${h.status.padEnd(11)}  ${Object.entries(h.images).map(([k, v]) => `${k}:${v}`).join(', ')}  ${h.user}`)
  }
}

export async function cmdSync({ flags }: Parsed): Promise<void> {
  const p = await project(flags)
  await withSignal((signal) => syncToRemote(p, r, signal))
}

export async function cmdInit({ flags }: Parsed): Promise<void> {
  const { path, config } = await initConfig(process.cwd(), { force: flags.force === true })
  r.success(`Wrote ${path}`)
  r.info(`Images: ${Object.entries(config.images).map(([k, v]) => `${k} (${v.dockerfile})`).join(', ')}`)
  printHint('Edit "remote" (your server) and check the image list, then run: deployer')
}
