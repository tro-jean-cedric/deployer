import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseArgs } from '../src/cli/args.js'
import { expandTag, formatVersion, tagsFor } from '../src/core/build.js'
import { parseConfig, resolveImages } from '../src/core/config.js'
import { planVars } from '../src/core/deploy.js'
import { parseEnv, setEnvVar, removeEnvVar } from '../src/core/envfile.js'
import { parseRepoSlug } from '../src/core/git.js'
import { sortReleases } from '../src/core/registry.js'
import { shellQuote } from '../src/util/exec.js'

const base = {
  repo: 'Tro-Jean-Cedric/Sentinel',
  version: { file: 'app/package.json' },
  images: {
    app: { context: 'app', tagVar: 'SUPERCHECK_VERSION' },
    worker: { context: 'worker', tagVar: 'WORKER_VERSION', tagVarFallback: 'SUPERCHECK_VERSION' },
    docs: { context: 'docs', tagVar: 'DOCS_VERSION', tagVarFallback: 'SUPERCHECK_VERSION' },
    'appium-runner': { context: 'worker/appium-runner', service: false },
    'appium-emulator': {
      context: 'deploy/docker/appium',
      dockerfile: 'deploy/docker/appium/emulator.Dockerfile',
      default: false,
      versioned: false,
      platforms: ['linux/amd64'],
      buildArgs: { API_LEVEL: '34' },
      tags: ['api-{arg:API_LEVEL}'],
      service: false,
    },
  },
}

describe('envfile', () => {
  it('parses values, quotes, export and comments', () => {
    const env = parseEnv('# c\nA=1\nexport B="two words"\nC=\'x\'\nD=val # note\n\nA=ignored\n')
    assert.equal(env.get('A'), '1')
    assert.equal(env.get('B'), 'two words')
    assert.equal(env.get('C'), 'x')
    assert.equal(env.get('D'), 'val')
  })

  it('replaces in place and keeps everything else byte for byte', () => {
    const text = '# header\nX=1\nexport V=old\nY=2\n'
    assert.equal(setEnvVar(text, 'V', 'new'), '# header\nX=1\nexport V=new\nY=2\n')
  })

  it('appends a missing key, adding a newline if needed', () => {
    assert.equal(setEnvVar('A=1', 'B', '2'), 'A=1\nB=2\n')
    assert.equal(setEnvVar('', 'B', '2'), 'B=2\n')
  })

  it('removes a key', () => {
    assert.equal(removeEnvVar('A=1\nB=2\n', 'A'), 'B=2\n')
  })
})

describe('args', () => {
  const spec = { tag: { value: true, alias: 't' }, latest: {}, yes: { alias: 'y' } }
  it('handles values, inline values, negation and aliases', () => {
    const p = parseArgs(['app', '--tag', '1.0', '--no-latest', '-y', 'worker'], spec)
    assert.deepEqual(p.positionals, ['app', 'worker'])
    assert.deepEqual(p.flags, { tag: '1.0', latest: false, yes: true })
    assert.equal(parseArgs(['--tag=2.0'], spec).flags.tag, '2.0')
    assert.equal(parseArgs(['-t3.0'], spec).flags.tag, '3.0')
  })
  it('rejects unknown flags and missing values', () => {
    assert.throws(() => parseArgs(['--nope'], spec), /Unknown option/)
    assert.throws(() => parseArgs(['--tag'], spec), /needs a value/)
  })
})

describe('config', () => {
  it('fills defaults', () => {
    const cfg = parseConfig(base, '/x/deployer.json')
    const app = cfg.images.find((i) => i.key === 'app')!
    assert.equal(app.dockerfile, 'app/Dockerfile')
    assert.deepEqual(app.platforms, ['linux/amd64'])
    assert.equal(cfg.versionFormat, '{version}-{sha}')
    assert.equal(cfg.deploy.pull, 'never')
    assert.equal(cfg.deploy.dir, '/x')
    assert.equal(cfg.images.find((i) => i.key === 'appium-runner')!.service, null)
    assert.equal(cfg.images.find((i) => i.key === 'docs')!.tagVar, 'DOCS_VERSION')
  })

  it('derives a default tag variable from the key', () => {
    const cfg = parseConfig({ imagePrefix: 'ghcr.io/a/b', images: { 'my-api': { context: '.' } } }, '/x/deployer.json')
    assert.equal(cfg.images[0].tagVar, 'MY_API_VERSION')
  })

  it('reports every problem at once', () => {
    assert.throws(
      () => parseConfig({ bogus: 1, imagePrefix: 'GHCR.io/A', images: { Bad: { context: 'x' }, b: { context: 'y', versioned: false } } }, '/x/deployer.json'),
      (err: Error) => /bogus: unknown field/.test(err.message) && /imagePrefix/.test(err.message) && /images\.Bad/.test(err.message) && /unversioned/.test(err.message),
    )
  })

  it('rejects two images sharing a tag variable', () => {
    assert.throws(() => parseConfig({ imagePrefix: 'r/x', images: { a: { context: 'a', tagVar: 'V' }, b: { context: 'b', tagVar: 'V' } } }, '/x/deployer.json'), /already used/)
  })
})

describe('tags', () => {
  const cfg = parseConfig(base, '/x/deployer.json')
  resolveImages(cfg, 'ghcr.io/tro-jean-cedric/sentinel')
  const sha = '0b923205aaaabbbbccccddddeeeeffff00001111'

  it('formats <version>-<sha8> like build-images.sh', () => {
    assert.equal(formatVersion('{version}-{sha}', { version: '1.3.5', sha, branch: 'main', date: new Date() }), '1.3.5-0b923205')
    assert.equal(formatVersion('{branch}-{date}', { sha, branch: 'feat/x y', date: new Date('2026-01-02T03:04:00Z') }), 'feat-x-y-20260102')
  })

  it('pushes :version and :latest for versioned images', () => {
    const app = cfg.images.find((i) => i.key === 'app')!
    assert.deepEqual(tagsFor(app, '1.3.5-0b923205', sha, true), [
      'ghcr.io/tro-jean-cedric/sentinel/app:1.3.5-0b923205',
      'ghcr.io/tro-jean-cedric/sentinel/app:latest',
    ])
    assert.deepEqual(tagsFor(app, '1.3.5-0b923205', sha, false), ['ghcr.io/tro-jean-cedric/sentinel/app:1.3.5-0b923205'])
  })

  it('tags an unversioned image with its fixed tags only (the emulator case)', () => {
    const emu = cfg.images.find((i) => i.key === 'appium-emulator')!
    assert.deepEqual(tagsFor(emu, '1.3.5-0b923205', sha, true), ['ghcr.io/tro-jean-cedric/sentinel/appium-emulator:api-34'])
    assert.throws(() => expandTag('{arg:NOPE}', emu, 'v', sha), /buildArgs has no NOPE/)
  })
})

describe('planVars (fallback pinning)', () => {
  const cfg = parseConfig(base, '/x/deployer.json')
  resolveImages(cfg, 'ghcr.io/o/r')
  const img = (k: string) => cfg.images.find((i) => i.key === k)!

  it('pins images that follow a moved variable to the tag they run today', () => {
    const env = new Map([['SUPERCHECK_VERSION', '1.0-old']])
    const { set } = planVars(cfg, [{ image: img('app'), tag: '1.1-new' }], env)
    assert.deepEqual(set.map((s) => `${s.key}=${s.value}`), ['WORKER_VERSION=1.0-old', 'DOCS_VERSION=1.0-old', 'SUPERCHECK_VERSION=1.1-new'])
  })

  it('does not pin an image that already has its own variable, or that moves too', () => {
    const env = new Map([['SUPERCHECK_VERSION', '1.0'], ['WORKER_VERSION', '0.9']])
    const { set } = planVars(cfg, [{ image: img('app'), tag: '1.1' }, { image: img('docs'), tag: '1.1' }], env)
    assert.deepEqual(set.map((s) => s.key), ['SUPERCHECK_VERSION', 'DOCS_VERSION'])
  })

  it('warns when the fallback itself is unset', () => {
    const { warnings } = planVars(cfg, [{ image: img('app'), tag: '1.1' }], new Map())
    assert.equal(warnings.length, 2)
  })
})

describe('misc', () => {
  it('parses repo slugs from remotes', () => {
    assert.equal(parseRepoSlug('git@github.com:tro-jean-cedric/sentinel.git'), 'tro-jean-cedric/sentinel')
    assert.equal(parseRepoSlug('https://github.com/a/b'), 'a/b')
    assert.equal(parseRepoSlug('ssh://git@github.com/a/b.git/'), 'a/b')
    assert.equal(parseRepoSlug('lima:/home/x/repo'), undefined)
  })

  it('sorts releases by date, then naturally by tag', () => {
    const sorted = sortReleases([
      { tag: '1.9.0', images: [], latest: false },
      { tag: '1.10.0', images: [], latest: false },
      { tag: 'old', created: '2026-01-01T00:00:00Z', images: [], latest: false },
      { tag: 'new', created: '2026-02-01T00:00:00Z', images: [], latest: false },
    ])
    assert.deepEqual(sorted.map((r) => r.tag), ['new', 'old', '1.10.0', '1.9.0'])
  })

  it('quotes shell arguments only when needed', () => {
    assert.equal(shellQuote('deploy'), 'deploy')
    assert.equal(shellQuote("it's"), `'it'\\''s'`)
    assert.equal(shellQuote('a b'), "'a b'")
  })
})

describe('rollback chain', async () => {
  const { rollbackTargets } = await import('../src/core/deploy.js')
  const cfg = parseConfig(base, '/x/deployer.json')
  resolveImages(cfg, 'ghcr.io/o/r')
  const project = { config: cfg } as Parameters<typeof rollbackTargets>[0]
  const entry = (id: string, from: string, to: string, extra: object = {}) => ({
    id, at: id, user: 'u', host: 'h', images: { app: to }, vars: { SUPERCHECK_VERSION: { from, to } }, status: 'success' as const, seconds: 1, ...extra,
  })

  it('walks back past rollbacks instead of flip-flopping', () => {
    const d1 = entry('1', 'v0', 'v1')
    const d2 = entry('2', 'v1', 'v2')
    assert.equal(rollbackTargets(project, [d2, d1])!.targets[0].tag, 'v1')
    const r1 = entry('3', 'v2', 'v1', { rollbackOf: '2' })
    assert.equal(rollbackTargets(project, [r1, d2, d1])!.targets[0].tag, 'v0')
    const r2 = entry('4', 'v1', 'v0', { rollbackOf: '1' })
    assert.equal(rollbackTargets(project, [r2, r1, d2, d1]), undefined)
  })

  it('skips failed deploys', () => {
    const ok = entry('1', 'v0', 'v1')
    const bad = entry('2', 'v1', 'v2', { status: 'rolled-back' })
    assert.equal(rollbackTargets(project, [bad, ok])!.targets[0].tag, 'v0')
  })
})

describe('releases', async () => {
  const { listReleases } = await import('../src/core/registry.js')
  it('marks only the newest release that carries :latest', async () => {
    // Fake two images on a local registry-less path by stubbing fetch.
    const tags: Record<string, Array<{ tag: string; created: string; latest?: boolean }>> = {
      'localhost:1/x/web': [{ tag: 'v2', created: '2026-02-01', latest: true }, { tag: 'v1', created: '2026-01-01' }],
      'localhost:1/x/api': [{ tag: 'v1', created: '2026-01-01', latest: true }],
    }
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input)
      if (url.endsWith('/v2/')) return new Response('{}', { status: 200 })
      const m = /http:\/\/localhost:1\/v2\/(x\/\w+)\/(tags\/list|manifests\/([\w.]+)|blobs\/(.+))/.exec(url)!
      const repo = `localhost:1/${m[1]}`
      if (m[2] === 'tags/list') return new Response(JSON.stringify({ tags: [...tags[repo].map((t) => t.tag), 'latest'] }))
      if (m[3]) {
        const t = m[3] === 'latest' ? tags[repo].find((x) => x.latest)! : tags[repo].find((x) => x.tag === m[3])!
        return new Response(JSON.stringify({ config: { digest: `cfg-${repo}-${t.tag}` } }), { headers: { 'docker-content-digest': `d-${t.tag}` } })
      }
      const tag = m[4].split('-').pop()!
      return new Response(JSON.stringify({ created: tags[repo].find((x) => x.tag === tag)!.created }))
    }) as typeof fetch
    try {
      const cfg = parseConfig({ imagePrefix: 'localhost:1/x', images: { web: { context: 'w' }, api: { context: 'a' } } }, '/x/deployer.json')
      resolveImages(cfg, 'localhost:1/x')
      const list = await listReleases(cfg.images)
      assert.deepEqual(list.releases.map((r) => `${r.tag}:${r.latest}:${r.images.join('+')}`), ['v2:true:web', 'v1:false:web+api'])
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
