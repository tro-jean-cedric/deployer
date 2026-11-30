import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { DeployerError } from '../util/errors.js'

export const CONFIG_FILE = 'deployer.json'

// ── raw shape (what users write) ────────────────────────────────────────────

export interface ImageConfig {
  /** Build context, relative to the repository root. */
  context: string
  /** Dockerfile, relative to the repository root. Default `<context>/Dockerfile`. */
  dockerfile?: string
  /** Full image name without tag. Default `<imagePrefix>/<key>`. */
  repository?: string
  platforms?: string[]
  buildArgs?: Record<string, string>
  target?: string
  /** Extra `docker buildx build` arguments, passed through verbatim. */
  extraArgs?: string[]
  /** Built when no images are named explicitly. Default true. */
  default?: boolean
  /** Tagged with the release version (and `latest`). Default true. */
  versioned?: boolean
  /** Additional tags. Placeholders: {version} {sha} {arg:NAME}. */
  tags?: string[]
  /** docker compose service on the server, or false when compose does not run it. Default: the key. */
  service?: string | false
  /** Variable in the server's .env that selects this image's tag. Default `<KEY>_VERSION`. */
  tagVar?: string
  /** Variable compose falls back to when `tagVar` is unset (`${WORKER_VERSION:-${APP_VERSION}}`). */
  tagVarFallback?: string
}

export interface CheckConfig {
  name: string
  /** Directory inside the exported tree. Default: its root. */
  cwd?: string
  /** Run with `sh -c`. */
  run: string
}

export interface HookConfig {
  name: string
  run: string
}

export interface DeployConfig {
  /** Directory holding the compose file on the server. Default: where deployer.json is. */
  dir?: string
  composeFile?: string
  envFile?: string
  /** `--pull` policy for `docker compose up`. Default "never": only the pulled images are used. */
  pull?: 'never' | 'missing' | 'always'
  /** Recreate every service (`up -d`) or only the deployed ones. Default "all". */
  up?: 'all' | 'deployed'
  healthcheck?: { url: string; timeout?: number; expectStatus?: number }
  /** Wait for the deployed containers to be running/healthy. Default true. */
  waitForServices?: boolean
  postDeploy?: HookConfig[]
  /** Put the previous tags back when the deploy fails its checks. Default true. */
  autoRollback?: boolean
  keepHistory?: number
}

export interface RemoteConfig {
  host: string
  user?: string
  port?: number
  identityFile?: string
  sshArgs?: string[]
  /** The deploy directory on the server. */
  dir: string
  /** How to call deployer on the server. Default "deployer". */
  command?: string
  /**
   * Docker client config directory for this project on the server (DOCKER_CONFIG): keeps its
   * registry login apart from the server's other apps. Relative paths are inside `dir`.
   * `deployer setup` uses ".docker". Default: the server user's ~/.docker.
   */
  dockerConfig?: string
  /** Files copied to the server by `deployer sync`, relative to the repo root → relative to `dir`. */
  files?: Array<{ from: string; to?: string }>
}

export interface RawConfig {
  $schema?: string
  name?: string
  /** GitHub repository, owner/name. Default: from `git remote get-url origin`. */
  repo?: string
  /** Default `ghcr.io/<repo>` (lower-cased). */
  imagePrefix?: string
  /** Branch / commit to build. Default HEAD. */
  ref?: string
  version?: {
    /** JSON file (at the built commit) whose "version" field is used, e.g. "app/package.json". */
    file?: string
    /** Placeholders: {version} {sha} {date} {branch}. Default "{version}-{sha}" or "{sha}". */
    format?: string
  }
  platforms?: string[]
  pushLatest?: boolean
  images: Record<string, ImageConfig>
  checks?: CheckConfig[]
  deploy?: DeployConfig
  remote?: RemoteConfig
}

// ── resolved shape (what the code uses) ─────────────────────────────────────

export interface Image {
  key: string
  context: string
  dockerfile: string
  /** Set once the prefix is known (see resolveImages). */
  repository: string
  platforms: string[]
  buildArgs: Record<string, string>
  target?: string
  extraArgs: string[]
  isDefault: boolean
  versioned: boolean
  tags: string[]
  service: string | null
  tagVar: string
  tagVarFallback?: string
  /** True when the image name was spelled out (no prefix needed). */
  explicitRepository: boolean
}

export interface Config {
  file: string
  /** Directory containing deployer.json. */
  root: string
  name: string
  repo?: string
  imagePrefix?: string
  ref: string
  versionFile?: string
  versionFormat: string
  pushLatest: boolean
  images: Image[]
  checks: CheckConfig[]
  deploy: Required<Omit<DeployConfig, 'healthcheck'>> & { healthcheck?: DeployConfig['healthcheck'] }
  remote?: RemoteConfig & { command: string }
  raw: RawConfig
}

const TAG_VAR = /^[A-Za-z_][A-Za-z0-9_]*$/
const IMAGE_KEY = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/

export function defaultTagVar(key: string): string {
  return `${key.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_VERSION`
}

/** Find deployer.json in `start` or the nearest parent. */
export function findConfig(start = process.cwd()): string | undefined {
  const fromEnv = process.env.DEPLOYER_CONFIG
  if (fromEnv) return resolve(fromEnv)
  let dir = resolve(start)
  for (;;) {
    const candidate = join(dir, CONFIG_FILE)
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

export function loadConfig(file?: string): Config {
  const path = file ? resolve(file) : findConfig()
  if (!path) {
    throw new DeployerError(`No ${CONFIG_FILE} found here or in any parent directory.\nRun \`deployer init\` to create one.`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    throw new DeployerError(`Could not read ${path}: ${err instanceof Error ? err.message : String(err)}`)
  }
  return parseConfig(raw, path)
}

export function expandHome(p: string): string {
  if (p === '~') return homedir()
  if (p.startsWith('~/')) return join(homedir(), p.slice(2))
  return p
}

/** Validate a parsed deployer.json and fill in every default. */
export function parseConfig(input: unknown, file: string): Config {
  const errors: string[] = []
  const fail = (path: string, msg: string) => errors.push(`${path}: ${msg}`)
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
  const str = (v: unknown, path: string, optional = true): string | undefined => {
    if (v === undefined && optional) return undefined
    if (typeof v !== 'string' || v.trim() === '') { fail(path, 'must be a non-empty string'); return undefined }
    return v
  }
  const bool = (v: unknown, path: string): boolean | undefined => {
    if (v === undefined) return undefined
    if (typeof v !== 'boolean') { fail(path, 'must be true or false'); return undefined }
    return v
  }
  const strArray = (v: unknown, path: string): string[] | undefined => {
    if (v === undefined) return undefined
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) { fail(path, 'must be an array of strings'); return undefined }
    return v as string[]
  }

  if (!isObj(input)) throw new DeployerError(`${file}: must contain a JSON object`)
  const raw = input as unknown as RawConfig
  const root = dirname(file)

  const known = new Set(['$schema', 'name', 'repo', 'imagePrefix', 'ref', 'version', 'platforms', 'pushLatest', 'images', 'checks', 'deploy', 'remote'])
  for (const k of Object.keys(input)) if (!known.has(k)) fail(k, 'unknown field')

  const repo = str(raw.repo, 'repo')
  if (repo && !/^[^/\s]+\/[^/\s]+$/.test(repo)) fail('repo', 'must look like "owner/name"')
  const imagePrefix = str(raw.imagePrefix, 'imagePrefix')
  if (imagePrefix && imagePrefix !== imagePrefix.toLowerCase()) fail('imagePrefix', 'must be lower-case (registries reject upper-case names)')
  const platforms = strArray(raw.platforms, 'platforms') ?? ['linux/amd64']

  if (raw.version !== undefined && !isObj(raw.version)) fail('version', 'must be an object')
  const versionFile = str(raw.version?.file, 'version.file')
  const versionFormat = str(raw.version?.format, 'version.format') ?? (versionFile ? '{version}-{sha}' : '{sha}')

  const images: Image[] = []
  if (!isObj(raw.images) || Object.keys(raw.images).length === 0) {
    fail('images', 'must be an object with at least one image')
  } else {
    for (const [key, value] of Object.entries(raw.images)) {
      const p = `images.${key}`
      if (!IMAGE_KEY.test(key)) fail(p, 'key must be lower-case letters, digits, ".", "_" or "-"')
      if (!isObj(value)) { fail(p, 'must be an object'); continue }
      const img = value as unknown as ImageConfig
      const context = str(img.context, `${p}.context`, false) ?? '.'
      const repository = str(img.repository, `${p}.repository`)
      if (repository && (repository !== repository.toLowerCase() || repository.includes(':'))) {
        fail(`${p}.repository`, 'must be a lower-case image name without a tag')
      }
      if (img.buildArgs !== undefined && (!isObj(img.buildArgs) || Object.values(img.buildArgs).some((x) => typeof x !== 'string'))) {
        fail(`${p}.buildArgs`, 'must map names to string values')
      }
      if (img.service !== undefined && img.service !== false && typeof img.service !== 'string') {
        fail(`${p}.service`, 'must be a compose service name or false')
      }
      const tagVar = str(img.tagVar, `${p}.tagVar`) ?? defaultTagVar(key)
      if (!TAG_VAR.test(tagVar)) fail(`${p}.tagVar`, 'must be a valid environment variable name')
      const tagVarFallback = str(img.tagVarFallback, `${p}.tagVarFallback`)
      if (tagVarFallback && !TAG_VAR.test(tagVarFallback)) fail(`${p}.tagVarFallback`, 'must be a valid environment variable name')
      const versioned = bool(img.versioned, `${p}.versioned`) ?? true
      const tags = strArray(img.tags, `${p}.tags`) ?? []
      if (!versioned && tags.length === 0) fail(p, 'an unversioned image needs at least one entry in "tags"')
      images.push({
        key,
        context,
        dockerfile: str(img.dockerfile, `${p}.dockerfile`) ?? join(context, 'Dockerfile'),
        repository: repository ?? '',
        explicitRepository: Boolean(repository),
        platforms: strArray(img.platforms, `${p}.platforms`) ?? platforms,
        buildArgs: (img.buildArgs as Record<string, string> | undefined) ?? {},
        target: str(img.target, `${p}.target`),
        extraArgs: strArray(img.extraArgs, `${p}.extraArgs`) ?? [],
        isDefault: bool(img.default, `${p}.default`) ?? true,
        versioned,
        tags,
        service: img.service === false ? null : (typeof img.service === 'string' ? img.service : key),
        tagVar,
        tagVarFallback,
      })
    }
    const vars = new Map<string, string>()
    for (const img of images.filter((i) => i.service)) {
      const other = vars.get(img.tagVar)
      if (other) fail(`images.${img.key}.tagVar`, `"${img.tagVar}" is already used by ${other}`)
      vars.set(img.tagVar, img.key)
    }
  }

  const checks: CheckConfig[] = []
  if (raw.checks !== undefined) {
    if (!Array.isArray(raw.checks)) fail('checks', 'must be an array')
    else raw.checks.forEach((ch, i) => {
      const name = str(ch?.name, `checks[${i}].name`, false)
      const run = str(ch?.run, `checks[${i}].run`, false)
      if (name && run) checks.push({ name, run, cwd: str(ch.cwd, `checks[${i}].cwd`) })
    })
  }

  const d: DeployConfig = raw.deploy ?? {}
  if (!isObj(raw.deploy ?? {})) fail('deploy', 'must be an object')
  const pull = d.pull ?? 'never'
  if (!['never', 'missing', 'always'].includes(pull)) fail('deploy.pull', 'must be "never", "missing" or "always"')
  const up = d.up ?? 'all'
  if (!['all', 'deployed'].includes(up)) fail('deploy.up', 'must be "all" or "deployed"')
  if (d.healthcheck !== undefined) {
    if (!isObj(d.healthcheck)) fail('deploy.healthcheck', 'must be an object')
    else {
      str(d.healthcheck.url, 'deploy.healthcheck.url', false)
      if (d.healthcheck.timeout !== undefined && !(Number(d.healthcheck.timeout) > 0)) fail('deploy.healthcheck.timeout', 'must be seconds > 0')
    }
  }
  const postDeploy: HookConfig[] = []
  if (d.postDeploy !== undefined) {
    if (!Array.isArray(d.postDeploy)) fail('deploy.postDeploy', 'must be an array')
    else d.postDeploy.forEach((h, i) => {
      const name = str(h?.name, `deploy.postDeploy[${i}].name`, false)
      const run = str(h?.run, `deploy.postDeploy[${i}].run`, false)
      if (name && run) postDeploy.push({ name, run })
    })
  }
  const dir = d.dir ? resolve(root, expandHome(d.dir)) : root

  let remote: Config['remote']
  if (raw.remote !== undefined) {
    if (!isObj(raw.remote)) fail('remote', 'must be an object')
    else {
      const host = str(raw.remote.host, 'remote.host', false)
      const rdir = str(raw.remote.dir, 'remote.dir', false)
      if (raw.remote.files !== undefined && (!Array.isArray(raw.remote.files) || raw.remote.files.some((f) => !isObj(f) || typeof f.from !== 'string'))) {
        fail('remote.files', 'must be an array of { "from": "...", "to": "..." }')
      }
      str(raw.remote.dockerConfig, 'remote.dockerConfig')
      if (raw.remote.port !== undefined && !(Number.isInteger(raw.remote.port) && raw.remote.port > 0 && raw.remote.port < 65536)) {
        fail('remote.port', 'must be a port number (1-65535)')
      }
      if (host && rdir) remote = { ...raw.remote, host, dir: rdir, command: raw.remote.command ?? 'deployer' }
    }
  }

  if (errors.length) {
    throw new DeployerError(`${file} is not valid:\n${errors.map((e) => `  • ${e}`).join('\n')}`)
  }

  return {
    file,
    root,
    name: raw.name ?? (repo ? repo.split('/')[1] : root.split('/').pop() ?? 'app'),
    repo,
    imagePrefix,
    ref: raw.ref ?? 'HEAD',
    versionFile,
    versionFormat,
    pushLatest: raw.pushLatest ?? true,
    images,
    checks,
    deploy: {
      dir: isAbsolute(dir) ? dir : resolve(dir),
      composeFile: d.composeFile ?? 'docker-compose.yml',
      envFile: d.envFile ?? '.env',
      pull,
      up,
      healthcheck: d.healthcheck,
      waitForServices: d.waitForServices ?? true,
      postDeploy,
      autoRollback: d.autoRollback ?? true,
      keepHistory: d.keepHistory ?? 30,
    },
    remote,
    raw,
  }
}

/** Fill in each image's repository once the prefix is known. */
export function resolveImages(config: Config, prefix: string): Image[] {
  for (const img of config.images) {
    if (!img.explicitRepository) img.repository = `${prefix.replace(/\/+$/, '')}/${img.key}`
  }
  return config.images
}

/** Images compose runs on the server, i.e. the ones a deploy can move. */
export function deployableImages(config: Config): Image[] {
  return config.images.filter((i) => i.service !== null && i.versioned)
}

export function imagesByName(config: Config, names: string[]): Image[] {
  if (names.length === 0) return config.images.filter((i) => i.isDefault)
  const unknown = names.filter((n) => !config.images.some((i) => i.key === n))
  if (unknown.length) {
    throw new DeployerError(`Unknown image${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')} (expected any of: ${config.images.map((i) => i.key).join(', ')})`)
  }
  return config.images.filter((i) => names.includes(i.key))
}
