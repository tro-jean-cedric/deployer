import { spawn } from 'node:child_process'
import { DeployerError } from '../util/errors.js'
import { run, runOk } from '../util/exec.js'

export async function gitRoot(cwd: string): Promise<string | undefined> {
  const res = await run('git', ['rev-parse', '--show-toplevel'], { cwd })
  return res.code === 0 ? res.stdout.trim() : undefined
}

export async function resolveCommit(root: string, ref: string): Promise<string> {
  const res = await run('git', ['rev-parse', '--verify', '-q', `${ref}^{commit}`], { cwd: root })
  if (res.code !== 0) throw new DeployerError(`'${ref}' is not a branch or commit in ${root}`)
  return res.stdout.trim()
}

export async function headCommit(root: string): Promise<string | undefined> {
  const res = await run('git', ['rev-parse', 'HEAD'], { cwd: root })
  return res.code === 0 ? res.stdout.trim() : undefined
}

export async function currentBranch(root: string): Promise<string> {
  const res = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root })
  return res.code === 0 ? res.stdout.trim() : 'HEAD'
}

/** Tracked files with uncommitted edits (untracked files are ignored, like the build). */
export async function isDirty(root: string): Promise<boolean> {
  const res = await run('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root })
  return res.code === 0 && res.stdout.trim() !== ''
}

/** True when some remote branch contains the commit (after a quiet fetch). */
export async function isPushed(root: string, sha: string): Promise<boolean | undefined> {
  const fetched = await run('git', ['fetch', '-q', 'origin'], { cwd: root })
  if (fetched.code !== 0) return undefined
  const res = await run('git', ['branch', '-r', '--contains', sha], { cwd: root })
  return res.code === 0 ? res.stdout.trim() !== '' : undefined
}

/** owner/name parsed from the origin remote (https or ssh, github or not). */
export async function originRepo(root: string): Promise<string | undefined> {
  const res = await run('git', ['remote', 'get-url', 'origin'], { cwd: root })
  if (res.code !== 0) return undefined
  return parseRepoSlug(res.stdout.trim())
}

export function parseRepoSlug(url: string): string | undefined {
  // Only real hosts (github.com, gitlab.example.org…): an ssh alias or a local
  // path remote says nothing about where images are published.
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/i.exec(url.trim())
  if (!m || !m[1].includes('.')) return undefined
  const parts = m[2].split('/').filter(Boolean)
  return parts.length >= 2 ? parts.slice(-2).join('/') : undefined
}

export async function showFile(root: string, sha: string, path: string): Promise<string | undefined> {
  const res = await run('git', ['show', `${sha}:${path.replace(/^\.\//, '')}`], { cwd: root })
  return res.code === 0 ? res.stdout : undefined
}

/** `git archive <sha> | tar -x -C <dest>`: only the committed tree reaches a build. */
export function exportTree(root: string, sha: string, dest: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const archive = spawn('git', ['archive', '--format=tar', sha], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    const tar = spawn('tar', ['-x', '-C', dest], { stdio: ['pipe', 'ignore', 'pipe'] })
    let err = ''
    archive.stderr.on('data', (d) => { err += d })
    tar.stderr.on('data', (d) => { err += d })
    archive.stdout.pipe(tar.stdin)
    let pending = 2
    let failed = false
    const done = (code: number | null, what: string) => {
      if (code !== 0 && !failed) {
        failed = true
        reject(new DeployerError(`${what} failed while exporting ${sha.slice(0, 8)}: ${err.trim()}`))
      }
      if (--pending === 0 && !failed) resolve()
    }
    archive.on('error', reject)
    tar.on('error', reject)
    archive.on('close', (c) => done(c, 'git archive'))
    tar.on('close', (c) => done(c, 'tar'))
  })
}

export async function commitSubject(root: string, sha: string): Promise<string> {
  return runOk('git', ['log', '-1', '--format=%s', sha], { cwd: root }).catch(() => '')
}
