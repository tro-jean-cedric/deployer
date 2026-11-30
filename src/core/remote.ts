import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, posix } from 'node:path'
import { DeployerError } from '../util/errors.js'
import { run, shellQuote, stream } from '../util/exec.js'
import type { Reporter } from '../util/reporter.js'
import { CONFIG_FILE, type Config } from './config.js'
import type { Project } from './project.js'

/**
 * Driving the server from the build machine: ssh runs `deployer deploy` there,
 * scp copies deployer.json (+ compose files). The server still does the work
 * itself — this is only a remote control.
 */

export type Remote = NonNullable<Config['remote']>

export function target(remote: Pick<Remote, 'host' | 'user'>): string {
  return remote.user ? `${remote.user}@${remote.host}` : remote.host
}

export function commonOpts(remote: Pick<Remote, 'identityFile' | 'sshArgs'>): string[] {
  const opts = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15']
  // A key named explicitly must be the one offered: with many keys loaded the
  // server can hang up with "Too many authentication failures" first.
  if (remote.identityFile) opts.push('-i', remote.identityFile, '-o', 'IdentitiesOnly=yes')
  return [...opts, ...(remote.sshArgs ?? [])]
}

export function sshArgs(remote: Pick<Remote, 'host' | 'user' | 'port' | 'identityFile' | 'sshArgs'>, command: string): string[] {
  const args = commonOpts(remote)
  if (remote.port) args.push('-p', String(remote.port))
  return [...args, target(remote), command]
}

/**
 * `DOCKER_CONFIG=…` for commands run in the deploy directory, so this project
 * pulls with its own registry login (see RemoteConfig.dockerConfig).
 */
export function dockerConfigPrefix(remote: Pick<Remote, 'dockerConfig'>): string {
  // `export`, not a `VAR=x cmd` prefix: `command` can be several commands
  // (". ~/.nvm/nvm.sh && deployer") and a prefix only reaches the first one.
  return remote.dockerConfig ? `export DOCKER_CONFIG=${remotePathExpr(remote.dockerConfig)} && ` : ''
}

export function remoteCommand(remote: Remote, deployerArgs: string[]): string {
  return `cd ${remoteDirExpr(remote.dir)} && ${dockerConfigPrefix(remote)}${remote.command} ${deployerArgs.map(shellQuote).join(' ')}`
}

/** Human-readable `ssh …` line, for printing after a build. */
export function sshCommandLine(remote: Remote, deployerArgs: string[]): string {
  return ['ssh', ...sshArgs(remote, remoteCommand(remote, deployerArgs))].map(shellQuote).join(' ')
}

function needRemote(config: Config): Remote {
  if (!config.remote) throw new DeployerError(`No "remote" section in ${config.file} — add host and dir to drive the server from here`)
  return config.remote
}

export async function remoteRun(config: Config, deployerArgs: string[], reporter: Reporter, signal?: AbortSignal): Promise<void> {
  const remote = needRemote(config)
  const command = remoteCommand(remote, deployerArgs)
  reporter.step(`ssh ${target(remote)}: ${remote.command} ${deployerArgs.join(' ')}`)
  const code = await stream('ssh', sshArgs(remote, command), { signal, onLine: (l) => reporter.output(l) })
  if (code === 255) throw new DeployerError(`ssh to ${target(remote)} failed — check host, user and identityFile (BatchMode: no password prompts)`)
  if (code === 127) throw new DeployerError(`"${remote.command}" is not installed on ${remote.host}: npm install -g @trojeancedric/deployer`)
  if (code !== 0) throw new DeployerError(`Remote deploy failed (exit ${code})`)
}

/**
 * Copy deployer.json (with the image prefix written in, since the server has
 * no git remote to derive it from) and the configured files to the server.
 */
export async function syncToRemote(project: Project, reporter: Reporter, signal?: AbortSignal): Promise<void> {
  const { config } = project
  const remote = needRemote(config)
  const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'deployer-sync-'))
  try {
    const raw = { ...config.raw }
    if (!raw.imagePrefix && !raw.repo && project.repo) raw.repo = project.repo
    if (!raw.imagePrefix) raw.imagePrefix = project.imagePrefix || undefined
    delete raw.deploy?.dir // on the server the config sits in the deploy dir itself
    const cfgCopy = join(tmp, CONFIG_FILE)
    writeFileSync(cfgCopy, `${JSON.stringify(raw, null, 2)}\n`)

    const files: Array<{ local: string; remote: string }> = [{ local: cfgCopy, remote: CONFIG_FILE }]
    const root = project.gitRoot ?? config.root
    for (const f of remote.files ?? []) {
      files.push({ local: join(root, f.from), remote: f.to ?? basename(f.from) })
    }

    reporter.step(`Creating ${remote.dir} on ${remote.host}`)
    const mk = await stream('ssh', sshArgs(remote, `mkdir -p ${remoteDirExpr(remote.dir)}`), { signal, onLine: (l) => reporter.output(l) })
    if (mk !== 0) throw new DeployerError(`ssh to ${target(remote)} failed (exit ${mk})`)

    for (const f of files) {
      const dest = posix.join(remote.dir, f.remote)
      reporter.step(`Copying ${f.local === cfgCopy ? CONFIG_FILE : f.local} → ${remote.host}:${dest}`)
      const args = commonOpts(remote)
      if (remote.port) args.push('-P', String(remote.port))
      args.push(f.local, `${target(remote)}:${dest}`)
      const code = await stream('scp', args, { signal, onLine: (l) => reporter.output(l) })
      if (code !== 0) throw new DeployerError(`scp of ${f.local} failed (exit ${code})`)
    }
    reporter.success(`Synced ${files.length} file${files.length > 1 ? 's' : ''} to ${remote.host}:${remote.dir}`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

export function remoteDirExpr(dir: string): string {
  if (dir === '~') return '"$HOME"'
  return dir.startsWith('~/') ? `"$HOME"/${shellQuote(dir.slice(2))}` : shellQuote(dir)
}

/** A path for the remote shell, after `cd <dir>`: relative ones become absolute via $PWD. */
export function remotePathExpr(path: string): string {
  if (path === '~' || path.startsWith('~/') || path.startsWith('/')) return remoteDirExpr(path)
  return `"$PWD"/${shellQuote(path.replace(/^\.\//, ''))}`
}

/** Run a read-only deployer command on the server and parse its JSON stdout. */
export async function remoteJson<T>(config: Config, deployerArgs: string[]): Promise<T> {
  const remote = needRemote(config)
  const res = await run('ssh', sshArgs(remote, remoteCommand(remote, deployerArgs)))
  if (res.code === 255) throw new DeployerError(`ssh to ${target(remote)} failed\n${res.stderr.trim().split('\n').pop() ?? ''}`)
  if (res.code === 127) throw new DeployerError(`"${remote.command}" is not installed on ${remote.host}\nnpm install -g @trojeancedric/deployer`)
  if (res.code !== 0) throw new DeployerError(`${remote.command} ${deployerArgs.join(' ')} failed on ${remote.host}\n${res.stderr.trim().split('\n').slice(-3).join(' ')}`)
  try {
    return JSON.parse(res.stdout) as T
  } catch {
    throw new DeployerError(`Unexpected output from ${remote.host}: ${res.stdout.slice(0, 200)}`)
  }
}

export function remoteLabel(config: Config): string {
  const remote = needRemote(config)
  return `${target(remote)}:${remote.dir}`
}
