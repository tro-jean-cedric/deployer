import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix } from 'node:path'
import { DeployerError } from '../util/errors.js'
import { interactive, run, shellQuote, stream } from '../util/exec.js'
import type { RawConfig, RemoteConfig } from './config.js'
import { dockerConfigPrefix, remoteDirExpr, sshArgs, target } from './remote.js'

/**
 * The pieces `deployer setup` is made of, kept free of prompts so `setup --check`
 * and the tests can use them: ssh reachability, what the server has installed,
 * a pull token for the registry stored on the server, and a real pull.
 */

export type SetupRemote = Pick<RemoteConfig, 'host' | 'user' | 'port' | 'identityFile' | 'sshArgs' | 'dockerConfig'> & { dir: string }

export const PLACEHOLDER_HOST = 'your.server.example'
export const DEFAULT_DOCKER_CONFIG = '.docker'
export const PACKAGE = '@trojeancedric/deployer'

// ── GitHub token ────────────────────────────────────────────────────────────

/** Name shown in GitHub's token list: "<project>-vps-ghcr-pull". */
export function tokenDescription(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'deployer'
  return `${slug}-vps-ghcr-pull`
}

/** github.com page that creates a classic token with these scopes already ticked. */
export function tokenUrl(description: string, scopes: string[] = ['read:packages']): string {
  // Scope names (read:packages) are URL-safe: keep them readable in the printed link.
  const safe = scopes.map((s) => (/^[a-z:_]+$/.test(s) ? s : encodeURIComponent(s)))
  return `https://github.com/settings/tokens/new?scopes=${safe.join(',')}&description=${encodeURIComponent(description)}`
}

export interface GitHubTokenInfo {
  login: string
  /** Classic token scopes (x-oauth-scopes); empty for fine-grained tokens. */
  scopes: string[]
  classic: boolean
}

export async function inspectGitHubToken(token: string): Promise<GitHubTokenInfo> {
  let res: Response
  try {
    res = await fetch('https://api.github.com/user', {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'deployer-cli' },
      signal: AbortSignal.timeout(15_000),
    })
  } catch (err) {
    throw new DeployerError(`Could not reach api.github.com: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (res.status === 401) throw new DeployerError('GitHub does not accept this token (expired, revoked or mistyped)')
  if (!res.ok) throw new DeployerError(`GitHub answered ${res.status} when checking the token`)
  const body = (await res.json()) as { login?: string }
  const header = res.headers.get('x-oauth-scopes')
  return {
    login: body.login ?? '',
    scopes: header ? header.split(',').map((s) => s.trim()).filter(Boolean) : [],
    classic: header !== null,
  }
}

/** What is wrong (or broader than needed) with a pull-only token's scopes. */
export function tokenScopeReport(info: Pick<GitHubTokenInfo, 'scopes' | 'classic'>): { ok: boolean; problem?: string; extra: string[] } {
  if (!info.classic) {
    return { ok: false, problem: 'This is a fine-grained token: ghcr.io only accepts classic tokens. Create a classic one with the link.', extra: [] }
  }
  const canRead = info.scopes.includes('read:packages') || info.scopes.includes('write:packages')
  const extra = info.scopes.filter((s) => s !== 'read:packages')
  return canRead ? { ok: true, extra } : { ok: false, problem: 'The token is missing the read:packages scope.', extra }
}

// ── ssh ─────────────────────────────────────────────────────────────────────

export function sshKeyCandidates(dir = join(homedir(), '.ssh')): string[] {
  let names: string[]
  try { names = readdirSync(dir) } catch { return [] }
  const preferred = ['id_ed25519', 'id_ecdsa', 'id_rsa']
  const keys = names
    .filter((n) => n.endsWith('.pub') && names.includes(n.slice(0, -4)))
    .map((n) => n.slice(0, -4))
  keys.sort((a, b) => {
    const ia = preferred.indexOf(a)
    const ib = preferred.indexOf(b)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b)
  })
  return keys.map((k) => `~/.ssh/${k}`)
}

export function expandTilde(p: string): string {
  return p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p
}

export type SshResult = { ok: true } | { ok: false; reason: 'hostkey-new' | 'hostkey-changed' | 'auth' | 'unreachable' | 'other'; detail: string }

export function classifySshFailure(stderr: string): SshResult & { ok: false } {
  const detail = stderr.trim().split('\n').filter(Boolean).pop() ?? 'ssh failed'
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr)) return { ok: false, reason: 'hostkey-changed', detail }
  if (/host key verification failed/i.test(stderr)) return { ok: false, reason: 'hostkey-new', detail }
  if (/permission denied|too many authentication failures|no supported authentication/i.test(stderr)) return { ok: false, reason: 'auth', detail }
  if (/could not resolve|connection refused|timed out|no route to host|network is unreachable/i.test(stderr)) return { ok: false, reason: 'unreachable', detail }
  return { ok: false, reason: 'other', detail }
}

/** Can we log in without a prompt (BatchMode), the way every deploy will? */
export async function testSsh(remote: SetupRemote, opts: { acceptNewHostKey?: boolean } = {}): Promise<SshResult> {
  const withKey = opts.acceptNewHostKey ? { ...remote, sshArgs: [...(remote.sshArgs ?? []), '-o', 'StrictHostKeyChecking=accept-new'] } : remote
  const res = await run('ssh', sshArgs(withKey, 'true'))
  if (res.code === 0) return { ok: true }
  if (res.code === 127) return { ok: false, reason: 'other', detail: 'ssh is not installed on this machine' }
  return classifySshFailure(res.stderr)
}

/** A dedicated key pair for this server, without passphrase (deploys run unattended). */
export async function createKey(path: string, comment: string): Promise<void> {
  const file = expandTilde(path)
  if (existsSync(file)) return
  const res = await run('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', comment, '-f', file])
  if (res.code !== 0) throw new DeployerError(`ssh-keygen failed: ${(res.stderr || res.stdout).trim().split('\n').pop()}`)
}

/** Install the public key on the server; ssh-copy-id asks for the password itself. */
export async function copyKey(remote: SetupRemote, keyPath: string): Promise<boolean> {
  const args = ['-i', `${expandTilde(keyPath)}.pub`]
  if (remote.port) args.push('-p', String(remote.port))
  args.push('-o', 'StrictHostKeyChecking=accept-new', target(remote))
  return (await interactive('ssh-copy-id', args)) === 0
}

// ── what the server has ─────────────────────────────────────────────────────

export interface ServerProbe {
  user: string
  os?: string
  dockerClient?: string
  /** Empty when the daemon is down or this user may not talk to it. */
  dockerServer?: string
  compose?: string
  nvm: boolean
  node?: string
  nodeVia?: 'path' | 'nvm'
  deployer?: string
  deployerVia?: 'path' | 'nvm'
  dirExists: boolean
  envFile: boolean
  /** The project's docker config already holds a login for the registry. */
  registryLogin: boolean
}

/**
 * A command with nvm loaded. nvm needs bash (Ubuntu's /bin/sh is dash, where
 * sourcing nvm.sh does nothing), so it runs under `bash -c` explicitly.
 */
function withNvm(cmd: string): string {
  return `bash -c ${shellQuote(`. "$HOME/.nvm/nvm.sh" >/dev/null 2>&1; ${cmd}`)}`
}

/** Absolute (shell) path of `p` on the server, where relative paths live in `dir`. */
export function serverPath(dir: string, p: string): string {
  if (p === '~' || p.startsWith('~/') || p.startsWith('/')) return remoteDirExpr(p)
  return remoteDirExpr(posix.join(dir, p))
}

/** POSIX sh run on the server; prints key=value lines for parseProbe. */
export function probeScript(remote: SetupRemote, envFile: string, registry: string): string {
  const dir = remoteDirExpr(remote.dir)
  const cfg = serverPath(remote.dir, remote.dockerConfig ?? '~/.docker')
  return [
    'echo "user=$(id -un)"',
    '[ -r /etc/os-release ] && . /etc/os-release && echo "os=$PRETTY_NAME"',
    `echo "docker_client=$(docker version --format '{{.Client.Version}}' 2>/dev/null)"`,
    `echo "docker_server=$(docker version --format '{{.Server.Version}}' 2>/dev/null)"`,
    'echo "compose=$(docker compose version --short 2>/dev/null)"',
    `NVM=; [ -s "$HOME/.nvm/nvm.sh" ] && NVM=1 && echo nvm=1`,
    'if command -v node >/dev/null 2>&1; then echo "node=$(node --version)"; echo node_via=path;',
    `elif [ -n "$NVM" ]; then V=$(${withNvm('node --version')} 2>/dev/null); [ -n "$V" ] && echo "node=$V" && echo node_via=nvm; fi`,
    'if command -v deployer >/dev/null 2>&1; then echo "deployer=$(deployer --version)"; echo deployer_via=path;',
    `elif [ -n "$NVM" ]; then V=$(${withNvm('deployer --version')} 2>/dev/null); [ -n "$V" ] && echo "deployer=$V" && echo deployer_via=nvm; fi`,
    `[ -d ${dir} ] && echo dir=1`,
    `[ -f ${dir}/${shellQuote(envFile)} ] && echo env=1`,
    `[ -f ${cfg}/config.json ] && grep -q ${shellQuote(`"${registry}"`)} ${cfg}/config.json && echo login=1`,
    'true',
  ].join('\n')
}

export function parseProbe(stdout: string): ServerProbe {
  const kv = new Map<string, string>()
  for (const line of stdout.split('\n')) {
    const i = line.indexOf('=')
    if (i > 0) kv.set(line.slice(0, i).trim(), line.slice(i + 1).trim())
  }
  const val = (k: string) => kv.get(k) || undefined
  const via = (k: string) => (kv.get(k) === 'nvm' ? 'nvm' : kv.get(k) === 'path' ? 'path' : undefined)
  return {
    user: kv.get('user') ?? '',
    os: val('os'),
    dockerClient: val('docker_client'),
    dockerServer: val('docker_server'),
    compose: val('compose'),
    nvm: kv.get('nvm') === '1',
    node: val('node'),
    nodeVia: via('node_via'),
    deployer: val('deployer'),
    deployerVia: via('deployer_via'),
    dirExists: kv.get('dir') === '1',
    envFile: kv.get('env') === '1',
    registryLogin: kv.get('login') === '1',
  }
}

export async function probeServer(remote: SetupRemote, envFile: string, registry: string): Promise<ServerProbe> {
  const res = await run('ssh', sshArgs(remote, `sh -c ${shellQuote(probeScript(remote, envFile, registry))}`))
  if (res.code !== 0) throw new DeployerError(`Could not inspect ${remote.host}: ${(res.stderr || res.stdout).trim().split('\n').pop()}`)
  return parseProbe(res.stdout)
}

/** How ssh should start deployer there: nvm is only loaded by login shells, ssh commands are not. */
export function deployerCommandFor(probe: Pick<ServerProbe, 'deployerVia' | 'nodeVia'>): string {
  const via = probe.deployerVia ?? probe.nodeVia
  return via === 'nvm' ? '. ~/.nvm/nvm.sh >/dev/null 2>&1 && deployer' : 'deployer'
}

export function nodeMeetsFloor(version: string | undefined): boolean {
  const m = /^v?(\d+)\.(\d+)/.exec(version ?? '')
  if (!m) return false
  const [major, minor] = [Number(m[1]), Number(m[2])]
  return major > 18 || (major === 18 && minor >= 17)
}

export async function installDeployerOnServer(remote: SetupRemote, probe: ServerProbe, onLine: (l: string) => void): Promise<boolean> {
  const npm = `npm install -g ${PACKAGE}`
  const cmd = probe.nodeVia === 'nvm' ? withNvm(npm) : npm
  return (await stream('ssh', sshArgs(remote, cmd), { onLine })) === 0
}

export async function makeServerDir(remote: SetupRemote): Promise<void> {
  const res = await run('ssh', sshArgs(remote, `mkdir -p ${remoteDirExpr(remote.dir)}`))
  if (res.code !== 0) throw new DeployerError(`Could not create ${remote.dir} on ${remote.host}: ${res.stderr.trim().split('\n').pop()}`)
}

// ── registry login on the server ────────────────────────────────────────────

/**
 * `docker login` on the server into the project's own docker config. The token
 * travels on ssh's stdin (`--password-stdin`), never on a command line.
 */
export async function serverRegistryLogin(remote: SetupRemote, registry: string, username: string, token: string): Promise<void> {
  const cfg = serverPath(remote.dir, remote.dockerConfig ?? '~/.docker')
  const script = `mkdir -p ${cfg} && chmod 700 ${cfg} && docker --config ${cfg} login ${shellQuote(registry)} -u ${shellQuote(username)} --password-stdin`
  const res = await run('ssh', sshArgs(remote, `sh -c ${shellQuote(script)}`), { input: `${token}\n` })
  if (res.code !== 0) throw new DeployerError(`docker login on ${remote.host} failed: ${(res.stderr || res.stdout).trim().split('\n').pop()}`)
}

/** The pull test, as the user can type it again: ssh … 'docker --config … pull <image>'. */
export function pullCheckArgs(remote: SetupRemote, image: string): string[] {
  const docker = remote.dockerConfig ? `docker --config ${serverPath(remote.dir, remote.dockerConfig)}` : 'docker'
  // Only what is needed to reach the server, so the line stays short enough to retype.
  const ssh: string[] = []
  if (remote.identityFile) ssh.push('-i', remote.identityFile)
  ssh.push(...(remote.sshArgs ?? []))
  if (remote.port) ssh.push('-p', String(remote.port))
  return [...ssh, target(remote), `${docker} pull ${image}`]
}

export function pullCheckLine(remote: SetupRemote, image: string): string {
  return ['ssh', ...pullCheckArgs(remote, image)].map(shellQuote).join(' ')
}

export type PullResult = 'ok' | 'denied' | 'missing' | 'failed'

export function classifyPullOutput(code: number, output: string): PullResult {
  if (code === 0) return 'ok'
  if (/denied|unauthorized|authentication required/i.test(output)) return 'denied'
  if (/manifest unknown|not found|name unknown/i.test(output)) return 'missing'
  return 'failed'
}

export async function serverPull(remote: SetupRemote, image: string, onLine: (l: string) => void): Promise<PullResult> {
  let output = ''
  const args = sshArgs(remote, `cd ${remoteDirExpr(remote.dir)} 2>/dev/null; ${dockerConfigPrefix(remote)}docker pull ${shellQuote(image)}`)
  const code = await stream('ssh', args, { onLine: (l) => { output += `${l}\n`; onLine(l) } })
  return classifyPullOutput(code, output)
}

// ── deployer.json ───────────────────────────────────────────────────────────

export function readRawConfig(path: string): RawConfig {
  return JSON.parse(readFileSync(path, 'utf8')) as RawConfig
}

/** Write back deployer.json with the answers, dropping fields equal to their default. */
export function applySetup(raw: RawConfig, answers: { repo?: string; remote: RemoteConfig }): RawConfig {
  const remote: RemoteConfig = { ...raw.remote, ...answers.remote }
  if (remote.port === 22) delete remote.port
  if (!remote.identityFile) delete remote.identityFile
  if (remote.command === 'deployer') delete remote.command
  const order: Array<keyof RemoteConfig> = ['host', 'user', 'port', 'identityFile', 'sshArgs', 'dir', 'command', 'dockerConfig', 'files']
  const sorted = Object.fromEntries(
    [...order.filter((k) => remote[k] !== undefined).map((k) => [k, remote[k]]),
      ...Object.entries(remote).filter(([k, v]) => !order.includes(k as keyof RemoteConfig) && v !== undefined)],
  ) as unknown as RemoteConfig
  return { ...raw, ...(answers.repo ? { repo: answers.repo } : {}), remote: sorted }
}

export function writeRawConfig(path: string, raw: RawConfig): void {
  writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`)
}

export function defaultRemoteDir(user: string | undefined, name: string): string {
  return user === 'root' ? `/opt/${name}` : `~/${name}`
}
