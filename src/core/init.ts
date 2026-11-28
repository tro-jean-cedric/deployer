import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { DeployerError } from '../util/errors.js'
import { CONFIG_FILE, type ImageConfig, type RawConfig } from './config.js'
import { gitRoot, originRepo } from './git.js'

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'vendor', 'target', '.venv', '__pycache__', '.claude'])

function findDockerfiles(root: string, dir = root, depth = 0, out: string[] = []): string[] {
  if (depth > 3) return out
  let entries: string[]
  try { entries = readdirSync(dir) } catch { return out }
  for (const name of entries) {
    const full = join(dir, name)
    let st
    try { st = statSync(full) } catch { continue }
    if (st.isDirectory()) {
      if (!SKIP.has(name) && !name.startsWith('.')) findDockerfiles(root, full, depth + 1, out)
    } else if (name === 'Dockerfile') {
      out.push(relative(root, full))
    }
  }
  return out
}

function keyFor(context: string, repoName: string): string {
  const base = context === '.' ? repoName : context.split('/').pop()!
  return base.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-._]+|[-._]+$/g, '') || 'app'
}

/** Detect Dockerfiles, the git remote and a version file, and write a starter deployer.json. */
export async function initConfig(cwd: string, opts: { force?: boolean } = {}): Promise<{ path: string; config: RawConfig }> {
  const root = (await gitRoot(cwd)) ?? cwd
  const path = join(root, CONFIG_FILE)
  if (existsSync(path) && !opts.force) throw new DeployerError(`${path} already exists (use --force to overwrite)`)

  const repo = await originRepo(root)
  const repoName = repo?.split('/')[1] ?? root.split('/').pop() ?? 'app'
  const images: Record<string, ImageConfig> = {}
  for (const file of findDockerfiles(root)) {
    const context = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '.'
    let key = keyFor(context, repoName)
    while (images[key]) key = `${key}-2`
    images[key] = { context, dockerfile: file }
  }
  if (Object.keys(images).length === 0) images.app = { context: '.', dockerfile: 'Dockerfile' }

  const firstContext = Object.values(images)[0].context
  const versionFile = [join(firstContext, 'package.json'), 'package.json'].find((f) => existsSync(join(root, f)))
  const composeFile = ['docker-compose.prod.yml', 'docker-compose.yml', 'compose.yml', 'compose.yaml', 'deploy/docker-compose.yml']
    .find((f) => existsSync(join(root, f)))

  const config: RawConfig = {
    name: repoName,
    ...(repo ? { repo } : {}),
    ...(versionFile ? { version: { file: versionFile.replace(/^\.\//, '') } } : {}),
    platforms: ['linux/amd64'],
    pushLatest: true,
    images,
    deploy: {
      composeFile: 'docker-compose.yml',
      envFile: '.env',
      pull: 'never',
    },
    remote: {
      host: 'your.server.example',
      user: 'deploy',
      dir: `~/${repoName}`,
      ...(composeFile ? { files: [{ from: composeFile, to: 'docker-compose.yml' }] } : {}),
    },
  }
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`)
  return { path, config }
}
