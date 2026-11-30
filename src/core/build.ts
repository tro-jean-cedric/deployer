import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CancelledError, DeployerError } from '../util/errors.js'
import { shellQuote, stream } from '../util/exec.js'
import type { Reporter } from '../util/reporter.js'
import { imagesByName, type Image } from './config.js'
import { assertDocker, DOCKER_TAG, ensurePushLogin, registryOf } from './docker.js'
import { currentBranch, exportTree, headCommit, isDirty, isPushed, resolveCommit, showFile } from './git.js'
import { sourceRoot, type Project } from './project.js'

/**
 * build → push, the "build here" half of a release. Mirrors build-images.sh:
 * preflight, registry login, the committed tree of a ref exported with
 * `git archive`, a `<version>-<sha>` tag, optional checks, then one
 * `docker buildx build --push` per image with OCI labels and `:latest`.
 */

export interface BuildOptions {
  /** Image keys; empty = every image with `default !== false`. */
  images?: string[]
  /** Explicit tag instead of the computed one. */
  tag?: string
  ref?: string
  platforms?: string[]
  pushLatest?: boolean
  runChecks?: boolean
  /** Print the docker commands without running them. */
  dryRun?: boolean
  signal?: AbortSignal
}

export interface BuildPlan {
  sha: string
  ref: string
  tag: string
  images: Image[]
  pushLatest: boolean
  /** Tags per image key. */
  tags: Record<string, string[]>
}

export interface BuildResult extends BuildPlan {
  pushed: string[]
  seconds: number
}

export function formatVersion(format: string, vars: { version?: string; sha: string; branch: string; date: Date }): string {
  const d = vars.date
  const pad = (n: number) => String(n).padStart(2, '0')
  const out = format
    .replaceAll('{version}', vars.version ?? '')
    .replaceAll('{sha}', vars.sha.slice(0, 8))
    .replaceAll('{branch}', vars.branch.replace(/[^A-Za-z0-9_.-]+/g, '-'))
    .replaceAll('{date}', `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`)
    .replaceAll('{time}', `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`)
  return out
}

export function expandTag(template: string, image: Image, version: string, sha: string): string {
  return template
    .replaceAll('{version}', version)
    .replaceAll('{sha}', sha.slice(0, 8))
    .replace(/\{arg:([A-Za-z0-9_]+)\}/g, (_, name: string) => {
      const value = image.buildArgs[name]
      if (value === undefined) throw new DeployerError(`images.${image.key}.tags uses {arg:${name}} but buildArgs has no ${name}`)
      return value
    })
}

export function tagsFor(image: Image, version: string, sha: string, pushLatest: boolean): string[] {
  const tags: string[] = []
  if (image.versioned) {
    tags.push(`${image.repository}:${version}`)
    if (pushLatest) tags.push(`${image.repository}:latest`)
  }
  for (const t of image.tags) tags.push(`${image.repository}:${expandTag(t, image, version, sha)}`)
  for (const t of tags) {
    const tag = t.slice(t.lastIndexOf(':') + 1)
    if (!DOCKER_TAG.test(tag)) throw new DeployerError(`Invalid image tag "${tag}" for ${image.key}`)
  }
  return tags
}

/** Resolve what would be built, without touching docker. */
export async function planBuild(project: Project, opts: BuildOptions = {}): Promise<BuildPlan> {
  const root = sourceRoot(project)
  const { config } = project
  const ref = opts.ref ?? config.ref
  const sha = await resolveCommit(root, ref)
  const images = imagesByName(config, opts.images ?? [])
  if (images.length === 0) throw new DeployerError('No images selected')

  let tag = opts.tag
  if (!tag) {
    let version: string | undefined
    if (config.versionFile) {
      const text = await showFile(root, sha, config.versionFile)
      if (text === undefined) throw new DeployerError(`${config.versionFile} does not exist at ${sha.slice(0, 8)}`)
      try {
        version = (JSON.parse(text) as { version?: string }).version
      } catch {
        throw new DeployerError(`${config.versionFile} is not valid JSON`)
      }
      if (!version) throw new DeployerError(`Could not read "version" from ${config.versionFile}`)
    } else if (config.versionFormat.includes('{version}')) {
      throw new DeployerError('version.format uses {version} but version.file is not set')
    }
    const branch = ref === 'HEAD' ? await currentBranch(root) : ref
    tag = formatVersion(config.versionFormat, { version, sha, branch, date: new Date() })
  }
  if (!DOCKER_TAG.test(tag)) throw new DeployerError(`Invalid image tag: '${tag}' (allowed: letters, digits, _ . -, max 128)`)

  const pushLatest = opts.pushLatest ?? config.pushLatest
  if (opts.platforms?.length) for (const img of images) img.platforms = opts.platforms
  const tags: Record<string, string[]> = {}
  for (const img of images) tags[img.key] = tagsFor(img, tag, sha, pushLatest)
  return { sha, ref, tag, images, pushLatest, tags }
}

/**
 * Where the `source` annotation goes. buildx pushes an OCI *index* whenever it adds an attestation
 * (the default with Docker Desktop and the docker-container driver) or builds several platforms, and
 * GHCR then reads the repository link from the index annotations, not from the image label.
 * A single-manifest build rejects `index:` annotations, so the build falls back to "manifest".
 */
export type SourceAnnotation = 'index,manifest' | 'manifest'

export const INDEX_ANNOTATION_UNSUPPORTED = 'index annotations not supported'

export function buildxArgs(
  image: Image, plan: BuildPlan, src: string, repo: string | undefined, created: string,
  annotate: SourceAnnotation = 'index,manifest',
): string[] {
  const args = ['buildx', 'build', '--platform', image.platforms.join(','), '--file', join(src, image.dockerfile)]
  // `source` links the ghcr package to the repository (it shows under the repo's Packages and
  // inherits its visibility and access): as a label for single-manifest images, as an annotation
  // for the index buildx pushes with attestations or several platforms.
  if (repo) {
    const source = `org.opencontainers.image.source=https://github.com/${repo}`
    args.push('--label', source, '--annotation', `${annotate}:${source}`)
  }
  args.push(
    '--label', `org.opencontainers.image.revision=${plan.sha}`,
    '--label', `org.opencontainers.image.version=${plan.tag}`,
    '--label', `org.opencontainers.image.created=${created}`,
  )
  for (const t of plan.tags[image.key]) args.push('-t', t)
  for (const [k, v] of Object.entries(image.buildArgs)) args.push('--build-arg', `${k}=${v}`)
  if (image.target) args.push('--target', image.target)
  args.push(...image.extraArgs, '--progress=plain', '--push', join(src, image.context))
  return args
}

export async function build(project: Project, reporter: Reporter, opts: BuildOptions = {}): Promise<BuildResult> {
  const started = Date.now()
  const root = sourceRoot(project)
  const { config } = project
  const plan = await planBuild(project, opts)
  const check = () => { if (opts.signal?.aborted) throw new CancelledError() }

  // 1. Preflight
  if (!opts.dryRun) {
    reporter.step('Checking docker and buildx')
    await assertDocker({ buildx: true })
    const registries = new Set(plan.images.map((i) => registryOf(i.repository)))
    for (const registry of registries) await ensurePushLogin(registry, project.repo?.split('/')[0], reporter)
  }

  // 2. Resolve
  if ((await headCommit(root)) === plan.sha && (await isDirty(root))) {
    reporter.warn(`You have uncommitted changes — they are NOT in these images (only commit ${plan.sha.slice(0, 8)} is)`)
  }
  const pushed = await isPushed(root, plan.sha)
  if (pushed === false) reporter.warn(`Commit ${plan.sha.slice(0, 8)} is not pushed to the remote yet — push it so the release can be traced`)
  reporter.step(`Building ${plan.ref} (${plan.sha.slice(0, 8)}) as tag '${plan.tag}'`)
  reporter.info(`Images: ${plan.images.map((i) => i.key).join(' ')} · move :latest: ${plan.pushLatest ? 'yes' : 'no'}`)
  check()

  // 3. Export the committed tree
  const src = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'deployer-build-'))
  const published: string[] = []
  try {
    await exportTree(root, plan.sha, src)

    // 4. Optional checks, run against exactly what will be built
    if (opts.runChecks && config.checks.length) {
      for (const ch of config.checks) {
        check()
        const cwd = join(src, ch.cwd ?? '.')
        reporter.step(`Check: ${ch.name}`)
        if (opts.dryRun) {
          reporter.info(`(cd ${shellQuote(ch.cwd ?? '.')} && ${ch.run})`)
          continue
        }
        const code = await stream('sh', ['-c', ch.run], { cwd, signal: opts.signal, onLine: (l) => reporter.output(l) })
        if (code !== 0) throw new DeployerError(`Check "${ch.name}" failed (exit ${code}) — no images were built`)
        rmSync(join(cwd, 'node_modules'), { recursive: true, force: true }) // keep the build context small
      }
    }

    // 5. Build and push
    const created = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    let annotate: SourceAnnotation = 'index,manifest'
    for (const image of plan.images) {
      check()
      const t0 = Date.now()
      reporter.step(`Building ${image.key} (${image.platforms.join(', ')})`)
      if (opts.dryRun) {
        const args = buildxArgs(image, plan, src, project.repo, created, annotate)
        reporter.info(['docker', ...args].map((a) => shellQuote(a.replace(src, '<tree>'))).join(' '))
        continue
      }
      let code = 1
      for (;;) {
        let indexRejected = false
        const args = buildxArgs(image, plan, src, project.repo, created, annotate)
        code = await stream('docker', args, {
          signal: opts.signal,
          onLine: (l) => {
            if (l.includes(INDEX_ANNOTATION_UNSUPPORTED)) indexRejected = true
            reporter.output(l)
          },
        })
        if (code === 0 || !indexRejected || annotate === 'manifest') break
        // Single-manifest output (no attestation, one platform): the label carries the link instead.
        annotate = 'manifest'
        reporter.info('This builder pushes single-manifest images: retrying with the source on the manifest only')
      }
      if (code !== 0) throw new DeployerError(`Building ${image.key} failed (exit ${code})`)
      published.push(...plan.tags[image.key])
      reporter.success(`${image.key} pushed in ${formatSeconds((Date.now() - t0) / 1000)}`)
    }
  } finally {
    rmSync(src, { recursive: true, force: true })
  }

  const seconds = (Date.now() - started) / 1000
  if (!opts.dryRun) {
    reporter.step(`Published after ${formatSeconds(seconds)}:`)
    for (const p of published) reporter.info(p)
  }
  return { ...plan, pushed: published, seconds }
}

export function formatSeconds(s: number): string {
  if (s < 60) return `${Math.round(s)} s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m} min ${Math.round(s % 60)} s` : `${Math.floor(m / 60)} h ${m % 60} min`
}

/** Which built images the server should move, as a `deployer deploy` command line. */
export function rolloutCommand(plan: BuildPlan): string | undefined {
  const keys = plan.images.filter((i) => i.service && i.versioned).map((i) => i.key)
  if (keys.length === 0) return undefined
  return `deployer deploy ${plan.tag} --images ${keys.join(',')} --yes`
}
