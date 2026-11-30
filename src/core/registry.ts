import { DeployerError } from '../util/errors.js'
import type { Image } from './config.js'
import { dockerCredentials, envToken, ghToken, registryOf, type Credentials } from './docker.js'

/**
 * Listing what has been published. For ghcr.io the GitHub Packages API is
 * used (it knows when each version was pushed); anything else — or a token the
 * Packages API refuses — falls back to the Docker Registry v2 tag list.
 */

export interface ImageVersion {
  tag: string
  /** Other tags on the same manifest (e.g. "latest"). */
  aliases: string[]
  created?: string
  digest?: string
}

export interface Release {
  tag: string
  created?: string
  /** Image keys published under this tag. */
  images: string[]
  /** Some image carries `latest` on this exact manifest. */
  latest: boolean
}

export interface ReleaseList {
  releases: Release[]
  /** Per-image failures; the list is still usable when some images loaded. */
  errors: Array<{ image: string; message: string }>
  source: 'github' | 'registry' | 'mixed'
}

const UA = 'deployer-cli'

async function githubToken(): Promise<string | undefined> {
  return envToken() ?? (await dockerCredentials('ghcr.io'))?.secret ?? (await ghToken())
}

interface GhVersion {
  name: string
  created_at?: string
  updated_at?: string
  metadata?: { container?: { tags?: string[] } }
}

async function listFromGitHub(repository: string, token: string, maxPages = 5): Promise<ImageVersion[]> {
  const [, owner, ...rest] = repository.split('/')
  const pkg = encodeURIComponent(rest.join('/'))
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': UA,
  }
  let lastStatus = 0
  let lastBody = ''
  for (const scope of ['users', 'orgs']) {
    const out: ImageVersion[] = []
    let ok = true
    for (let page = 1; page <= maxPages; page++) {
      const url = `https://api.github.com/${scope}/${owner}/packages/container/${pkg}/versions?per_page=100&page=${page}`
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) })
      if (!res.ok) {
        lastStatus = res.status
        lastBody = await res.text().catch(() => '')
        ok = false
        break
      }
      const items = (await res.json()) as GhVersion[]
      for (const item of items) {
        const tags = item.metadata?.container?.tags ?? []
        if (tags.length === 0) continue // untagged: platform children, attestations
        const primary = tags.find((t) => t !== 'latest') ?? tags[0]
        out.push({
          tag: primary,
          aliases: tags.filter((t) => t !== primary),
          created: item.created_at ?? item.updated_at,
          digest: item.name,
        })
        for (const extra of tags.filter((t) => t !== primary && t !== 'latest')) {
          out.push({ tag: extra, aliases: tags.filter((t) => t !== extra), created: item.created_at, digest: item.name })
        }
      }
      if (items.length < 100) break
    }
    if (ok) return out
    if (lastStatus !== 404) break
  }
  let message = ''
  try { message = (JSON.parse(lastBody) as { message?: string }).message ?? '' } catch { /* not JSON */ }
  throw new GitHubApiError(lastStatus, message)
}

class GitHubApiError extends Error {
  constructor(readonly status: number, detail: string) {
    super(`GitHub Packages API returned ${status}${detail ? `: ${detail}` : ''}`)
  }
}

// ── Docker Registry v2 ──────────────────────────────────────────────────────

function registryHost(registry: string): string {
  return registry === 'docker.io' ? 'registry-1.docker.io' : registry
}

function registryBase(registry: string): string {
  const host = registryHost(registry)
  const local = /^(localhost|127\.0\.0\.1)(:|$)/.test(host)
  return `${local ? 'http' : 'https'}://${host}`
}

function repoPath(repository: string): string {
  const registry = registryOf(repository)
  const path = repository.startsWith(`${registry}/`) ? repository.slice(registry.length + 1) : repository
  return registry === 'docker.io' && !path.includes('/') ? `library/${path}` : path
}

async function bearerFor(repository: string, creds: Credentials | undefined): Promise<string | undefined> {
  const registry = registryOf(repository)
  const probe = await fetch(`${registryBase(registry)}/v2/`, { signal: AbortSignal.timeout(15_000) })
  if (probe.status !== 401) return undefined
  const header = probe.headers.get('www-authenticate') ?? ''
  if (!/^bearer/i.test(header)) return undefined
  const params = Object.fromEntries([...header.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]))
  if (!params.realm) return undefined
  const url = new URL(params.realm)
  if (params.service) url.searchParams.set('service', params.service)
  url.searchParams.set('scope', `repository:${repoPath(repository)}:pull`)
  const headers: Record<string, string> = { 'User-Agent': UA }
  if (creds) headers.Authorization = `Basic ${Buffer.from(`${creds.username || 'token'}:${creds.secret}`).toString('base64')}`
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) })
  if (!res.ok) throw new DeployerError(`${registry} refused a pull token (${res.status}) — check \`docker login ${registry}\``)
  const body = (await res.json()) as { token?: string; access_token?: string }
  return body.token ?? body.access_token
}

export type PullAccess = 'ok' | 'denied' | 'missing'

/**
 * Can these credentials pull `repository`? "missing": the login works but the image is not
 * published yet (or this login cannot see it — registries answer 404 for both).
 */
export async function pullAccess(repository: string, creds: Credentials): Promise<PullAccess> {
  let bearer: string | undefined
  try {
    bearer = await bearerFor(repository, creds)
  } catch {
    return 'denied'
  }
  const headers: Record<string, string> = { 'User-Agent': UA }
  if (bearer) headers.Authorization = `Bearer ${bearer}`
  else headers.Authorization = `Basic ${Buffer.from(`${creds.username}:${creds.secret}`).toString('base64')}`
  const res = await fetch(`${registryBase(registryOf(repository))}/v2/${repoPath(repository)}/tags/list`, { headers, signal: AbortSignal.timeout(15_000) })
  if (res.ok) return 'ok'
  if (res.status === 404) return 'missing'
  return 'denied'
}

async function listFromRegistry(repository: string): Promise<ImageVersion[]> {
  const registry = registryOf(repository)
  let creds = await dockerCredentials(registry)
  const token = envToken()
  if (!creds && token && registry === 'ghcr.io') creds = { username: 'token', secret: token }
  const bearer = await bearerFor(repository, creds)
  const headers: Record<string, string> = { 'User-Agent': UA }
  if (bearer) headers.Authorization = `Bearer ${bearer}`
  else if (creds) headers.Authorization = `Basic ${Buffer.from(`${creds.username}:${creds.secret}`).toString('base64')}`

  const tags: string[] = []
  let next: string | undefined = `${registryBase(registry)}/v2/${repoPath(repository)}/tags/list?n=1000`
  for (let guard = 0; next && guard < 20; guard++) {
    const res: Response = await fetch(next, { headers, signal: AbortSignal.timeout(20_000) })
    if (res.status === 404) throw new DeployerError(`${repository} does not exist (or this login cannot see it)`)
    if (res.status === 401 || res.status === 403) throw new DeployerError(`Not allowed to list ${repository} (${res.status}) — run \`docker login ${registry}\``)
    if (!res.ok) throw new DeployerError(`${registry} returned ${res.status} listing ${repository}`)
    const body = (await res.json()) as { tags?: string[] | null }
    tags.push(...(body.tags ?? []))
    const link = res.headers.get('link')
    const m = link ? /<([^>]+)>;\s*rel="next"/.exec(link) : null
    next = m ? new URL(m[1], registryBase(registry)).toString() : undefined
  }
  // Dates are not in the tag list: read them from each image's config blob
  // (our own `created` label first), for the newest tags only.
  const base = `${registryBase(registry)}/v2/${repoPath(repository)}`
  const wanted = [...tags].filter((t) => t !== 'latest').sort(compareTagsDesc).slice(0, DATED_TAGS)
  const dates = new Map<string, string>()
  const digests = new Map<string, string>()
  await mapLimit(wanted.concat(tags.includes('latest') ? ['latest'] : []), 6, async (tag) => {
    const info = await imageInfo(base, tag, headers).catch(() => undefined)
    if (info?.created) dates.set(tag, info.created)
    if (info?.digest) digests.set(tag, info.digest)
  })
  const latestDigest = digests.get('latest')
  return tags.map((tag) => ({
    tag,
    aliases: latestDigest && digests.get(tag) === latestDigest && tag !== 'latest' ? ['latest'] : [],
    created: dates.get(tag),
    digest: digests.get(tag),
  }))
}

const DATED_TAGS = 40

const MANIFEST_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')

interface Manifest {
  manifests?: Array<{ digest: string; platform?: { os?: string; architecture?: string } }>
  config?: { digest: string }
}

async function imageInfo(base: string, tag: string, headers: Record<string, string>): Promise<{ created?: string; digest?: string }> {
  const get = (url: string, accept?: string) =>
    fetch(url, { headers: accept ? { ...headers, Accept: accept } : headers, signal: AbortSignal.timeout(15_000) })
  const res = await get(`${base}/manifests/${encodeURIComponent(tag)}`, MANIFEST_TYPES)
  if (!res.ok) return {}
  const digest = res.headers.get('docker-content-digest') ?? undefined
  let manifest = (await res.json()) as Manifest
  if (manifest.manifests?.length) {
    // An index: any real platform's config carries the same labels.
    const child = manifest.manifests.find((m) => m.platform?.os !== 'unknown') ?? manifest.manifests[0]
    const sub = await get(`${base}/manifests/${child.digest}`, MANIFEST_TYPES)
    if (!sub.ok) return { digest }
    manifest = (await sub.json()) as Manifest
  }
  if (!manifest.config?.digest) return { digest }
  const blob = await get(`${base}/blobs/${manifest.config.digest}`)
  if (!blob.ok) return { digest }
  const cfg = (await blob.json()) as { created?: string; config?: { Labels?: Record<string, string> } }
  return { digest, created: cfg.config?.Labels?.['org.opencontainers.image.created'] ?? cfg.created }
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++])
  })
  await Promise.all(workers)
}

/** Every published tag of one image, newest first when dates are known. */
export async function listImageVersions(repository: string): Promise<{ versions: ImageVersion[]; source: 'github' | 'registry' }> {
  if (registryOf(repository) === 'ghcr.io') {
    const token = await githubToken()
    if (token) {
      try {
        return { versions: await listFromGitHub(repository, token), source: 'github' }
      } catch (err) {
        // A fine-grained PAT or a 403 from the Packages API: the registry may still answer.
        if (!(err instanceof GitHubApiError)) throw err
        try {
          return { versions: await listFromRegistry(repository), source: 'registry' }
        } catch {
          const hint = err.status === 403 || err.status === 401
            ? '\nThe token needs the read:packages scope (classic PAT, or `gh auth refresh -s read:packages`).'
            : err.status === 404 ? `\nNo package ${repository} is visible to this token.` : ''
          throw new DeployerError(`${err.message}${hint}`)
        }
      }
    }
  }
  return { versions: await listFromRegistry(repository), source: 'registry' }
}

/** Natural, descending order for tags without dates: 1.10.0 above 1.9.3. */
export function compareTagsDesc(a: string, b: string): number {
  return b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' })
}

export function sortReleases(releases: Release[]): Release[] {
  return releases.sort((a, b) => {
    if (a.created && b.created && a.created !== b.created) return b.created.localeCompare(a.created)
    if (a.created && !b.created) return -1
    if (!a.created && b.created) return 1
    return compareTagsDesc(a.tag, b.tag)
  })
}

/** Releases = tags merged across every deployable image. */
export async function listReleases(images: Image[]): Promise<ReleaseList> {
  const results = await Promise.allSettled(images.map((img) => listImageVersions(img.repository)))
  const byTag = new Map<string, Release>()
  const errors: ReleaseList['errors'] = []
  const sources = new Set<'github' | 'registry'>()

  results.forEach((result, i) => {
    const img = images[i]
    if (result.status === 'rejected') {
      errors.push({ image: img.key, message: result.reason instanceof Error ? result.reason.message : String(result.reason) })
      return
    }
    sources.add(result.value.source)
    for (const v of result.value.versions) {
      if (v.tag === 'latest') continue
      const rel = byTag.get(v.tag) ?? { tag: v.tag, images: [], latest: false }
      if (!rel.images.includes(img.key)) rel.images.push(img.key)
      if (v.created && (!rel.created || v.created > rel.created)) rel.created = v.created
      if (v.aliases.includes('latest')) rel.latest = true
      byTag.set(v.tag, rel)
    }
  })

  if (errors.length === images.length && images.length > 0) {
    throw new DeployerError(errors.map((e) => `${e.image}: ${e.message}`).join('\n'))
  }
  // `latest` can sit on different tags per image (an image not rebuilt keeps an
  // old :latest). The release called latest is the newest one carrying it.
  const releases = sortReleases([...byTag.values()])
  const newest = releases.find((r) => r.latest)
  for (const r of releases) r.latest = r === newest
  return {
    releases,
    errors,
    source: sources.size > 1 ? 'mixed' : (sources.values().next().value ?? 'registry'),
  }
}

/** The release `latest` points at, else the newest one. */
export function latestRelease(list: ReleaseList): Release | undefined {
  return list.releases.find((r) => r.latest) ?? list.releases[0]
}
