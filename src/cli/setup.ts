import { existsSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'
import { CONFIG_FILE, deployableImages, loadConfig, resolveImages, type Config, type RemoteConfig } from '../core/config.js'
import { envToken, isLoggedIn, registryOf } from '../core/docker.js'
import { gitRoot, originRepo, parseRepoSlug } from '../core/git.js'
import { initConfig } from '../core/init.js'
import { openProject } from '../core/project.js'
import { pullAccess } from '../core/registry.js'
import { syncToRemote } from '../core/remote.js'
import * as S from '../core/setup.js'
import { bold, fg, type RGB } from '../tui/ansi.js'
import { DeployerError } from '../util/errors.js'
import { run } from '../util/exec.js'
import { consoleReporter as r, printError, printHint } from '../util/reporter.js'
import type { Parsed } from './args.js'
import { Prompter, type Choice } from './prompt.js'

/**
 * `deployer setup`: walk through everything a first deploy needs — the GitHub
 * repository, ssh access to the server, deployer and docker there, a pull-only
 * registry token stored in the project's own docker config on the server — and
 * prove it works with a real pull. Safe to run again: current values are the defaults.
 * `deployer setup --check` runs the checks without asking anything.
 */

const GREEN: RGB = [52, 211, 153]
const RED: RGB = [248, 113, 113]
const YELLOW: RGB = [250, 204, 21]
const useColor = () => process.stderr.isTTY && !('NO_COLOR' in process.env)
const paint = (color: RGB, text: string) => (useColor() ? fg(color, text) : text)

function section(n: number, total: number, title: string): void {
  const text = `── ${n}/${total} ${title} `
  process.stderr.write(`\n${useColor() ? bold(text.padEnd(60, '─')) : text}\n`)
}

/** Checklist lines: ✓ fine, ✗ blocks deploys, ! worth knowing. */
const mark = {
  ok: (m: string) => process.stderr.write(`  ${paint(GREEN, '✓')} ${m}\n`),
  bad: (m: string) => process.stderr.write(`  ${paint(RED, '✗')} ${m}\n`),
  warn: (m: string) => process.stderr.write(`  ${paint(YELLOW, '!')} ${m}\n`),
  hint: (m: string) => printHint(`      ${m}`),
}

function normalizeRepo(input: string): string | undefined {
  const v = input.trim()
  if (/^[\w.-]+\/[\w.-]+$/.test(v)) return v.replace(/\.git$/, '')
  return parseRepoSlug(v)
}

function findConfigFile(flag?: string): string | undefined {
  try {
    return loadConfig(flag).file
  } catch (err) {
    if (flag || !(err instanceof DeployerError) || !err.message.startsWith(`No ${CONFIG_FILE}`)) throw err
    return undefined
  }
}

/** Every image a deploy pulls, with its full name (the prefix comes from the repo). */
function pulledImages(config: Config, repo: string | undefined): string[] {
  const prefix = config.imagePrefix ?? (repo ? `ghcr.io/${repo.toLowerCase()}` : '')
  resolveImages(config, prefix)
  return deployableImages(config).map((i) => i.repository)
}

function remoteFrom(config: Config): S.SetupRemote {
  if (!config.remote) throw new DeployerError(`No "remote" section in ${config.file} — run \`deployer setup\` first`)
  const { host, user, port, identityFile, sshArgs, dir, dockerConfig } = config.remote
  return { host, user, port, identityFile, sshArgs, dir, dockerConfig }
}

function displayPath(remote: S.SetupRemote, p: string): string {
  return p.startsWith('/') || p.startsWith('~') ? p : posix.join(remote.dir, p)
}

/** Report what the server has; returns the problems that block a deploy. */
function reportServer(probe: S.ServerProbe, remote: S.SetupRemote, envFile: string): string[] {
  const problems: string[] = []
  if (probe.os) mark.ok(`${probe.os} (as ${probe.user})`)
  if (probe.dockerServer) mark.ok(`docker ${probe.dockerServer}`)
  else if (probe.dockerClient) {
    mark.bad(`docker is installed but ${probe.user} cannot reach the daemon`)
    mark.hint(`start it (systemctl start docker) or: sudo usermod -aG docker ${probe.user}, then log in again`)
    problems.push('docker daemon not reachable')
  } else {
    mark.bad('docker is not installed')
    mark.hint('curl -fsSL https://get.docker.com | sh')
    problems.push('docker missing')
  }
  if (probe.compose) mark.ok(`docker compose ${probe.compose}`)
  else if (probe.dockerClient) {
    mark.bad('docker compose (v2 plugin) is missing')
    mark.hint('apt install docker-compose-plugin')
    problems.push('docker compose missing')
  }
  if (probe.node && S.nodeMeetsFloor(probe.node)) mark.ok(`node ${probe.node}${probe.nodeVia === 'nvm' ? ' (nvm)' : ''}`)
  else {
    mark.bad(probe.node ? `node ${probe.node} is too old (deployer needs ≥ 18.17)` : 'node is not installed')
    mark.hint('Ubuntu: curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash - && sudo apt install -y nodejs')
    problems.push('node missing')
  }
  if (probe.deployer) mark.ok(`deployer ${probe.deployer}${probe.deployerVia === 'nvm' ? ' (nvm)' : ''}`)
  else {
    mark.bad('deployer is not installed')
    problems.push('deployer missing')
  }
  if (probe.dirExists) mark.ok(`deploy directory ${remote.dir}`)
  else {
    mark.bad(`${remote.dir} does not exist`)
    problems.push('deploy directory missing')
  }
  if (probe.envFile) mark.ok(`${posix.join(remote.dir, envFile)} exists`)
  else mark.warn(`${posix.join(remote.dir, envFile)} does not exist yet — create it with your secrets before deploying`)
  return problems
}

async function reportPull(remote: S.SetupRemote, image: string): Promise<S.PullResult> {
  printHint(`  Pull test (run it yourself any time):\n    ${S.pullCheckLine(remote, image)}`)
  const result = await S.serverPull(remote, image, (l) => r.output(l))
  if (result === 'ok') mark.ok(`the server pulled ${image}`)
  else if (result === 'missing') mark.warn(`the login works but ${image} is not published yet — run \`deployer build\``)
  else if (result === 'denied') {
    mark.bad(`the registry refused ${image} to the server's login`)
    mark.hint('run `deployer setup` again and paste a new token')
  } else mark.bad(`pulling ${image} failed (see the output above)`)
  return result
}

async function reportPushSide(registry: string): Promise<boolean> {
  if (registry !== 'ghcr.io') {
    if (await isLoggedIn(registry)) { mark.ok(`this machine is logged in to ${registry}`); return true }
    mark.warn(`this machine is not logged in to ${registry} — docker login ${registry}`)
    return false
  }
  if (envToken()) { mark.ok('builds push with the token in GHCR_TOKEN / DEPLOYER_TOKEN / GITHUB_TOKEN'); return true }
  const status = await run('gh', ['auth', 'status'])
  if (status.code === 0 && (status.stdout + status.stderr).includes('write:packages')) { mark.ok('builds push with your gh login (write:packages)'); return true }
  if (await isLoggedIn(registry)) { mark.ok(`builds push with this machine's docker login to ${registry}`); return true }
  mark.warn('this machine cannot push images yet')
  mark.hint(status.code === 127 ? 'export GHCR_TOKEN=<token with write:packages>' : 'gh auth refresh -h github.com -s write:packages')
  return false
}

// ── deployer setup --check ──────────────────────────────────────────────────

async function check(configFlag?: string): Promise<void> {
  const config = loadConfig(configFlag)
  const remote = remoteFrom(config)
  const repo = config.repo ?? (await gitRoot(config.root).then((root) => (root ? originRepo(root) : undefined)))
  const images = pulledImages(config, repo)
  const registry = images[0] ? registryOf(images[0]) : 'ghcr.io'

  r.step(`Checking ${S.PLACEHOLDER_HOST === remote.host ? '(no server set)' : `${remote.user ? `${remote.user}@` : ''}${remote.host}`}`)
  const ssh = await S.testSsh(remote)
  if (!ssh.ok) {
    mark.bad(`ssh: ${ssh.detail}`)
    throw new DeployerError('The server cannot be reached without a password prompt — run `deployer setup`')
  }
  mark.ok('ssh works without a password prompt')
  const probe = await S.probeServer(remote, config.deploy.envFile, registry)
  const problems = reportServer(probe, remote, config.deploy.envFile)
  const cfg = displayPath(remote, remote.dockerConfig ?? '~/.docker')
  if (probe.registryLogin) mark.ok(`${cfg} holds a ${registry} login`)
  else { mark.bad(`no ${registry} login in ${cfg}`); problems.push('registry login missing') }
  if (images[0] && probe.dockerServer) {
    const pulled = await reportPull(remote, `${images[0]}:latest`)
    if (pulled === 'denied' || pulled === 'failed') problems.push('pull failed')
  }
  await reportPushSide(registry)
  if (problems.length) throw new DeployerError(`Not ready to deploy: ${problems.join(', ')}`)
  r.success('Everything is in place: deployer build --deploy')
}

// ── deployer setup ──────────────────────────────────────────────────────────

type Auth = { kind: 'agent' } | { kind: 'key'; path: string } | { kind: 'other' } | { kind: 'password' }

const STEPS = 6

async function wizard(p: Prompter, configFlag?: string): Promise<void> {
  process.stderr.write(`${useColor() ? bold('deployer setup') : 'deployer setup'} — connect this project to your server. Enter keeps the value in brackets.\n`)

  // 1. Project and repository
  section(1, STEPS, 'Project')
  let file = findConfigFile(configFlag)
  if (!file) {
    r.info(`There is no ${CONFIG_FILE} here yet.`)
    if (!(await p.confirm('Create one from the Dockerfiles in this repository?'))) throw new DeployerError(`Setup needs a ${CONFIG_FILE}`)
    file = (await initConfig(process.cwd())).path
    r.success(`Wrote ${file} — check its image list afterwards`)
  }
  file = resolve(file)
  let raw = S.readRawConfig(file)
  const config = loadConfig(file)
  const root = await gitRoot(config.root)
  const origin = root ? await originRepo(root) : undefined
  const repo = normalizeRepo(await p.ask('GitHub repository (owner/name)', {
    default: raw.repo ?? origin,
    validate: (v) => (normalizeRepo(v) ? undefined : 'Expected owner/name or a github.com URL'),
  }))!
  const name = config.name
  const images = pulledImages(loadConfig(file), raw.imagePrefix ? undefined : repo)
  if (images.length === 0) throw new DeployerError(`${file} has no image that compose runs on the server`)
  const registry = registryOf(images[0])
  mark.ok(`images: ${images.join(', ')}`)

  // 2. Server and ssh
  section(2, STEPS, 'Server')
  const old = raw.remote && raw.remote.host !== S.PLACEHOLDER_HOST ? raw.remote : undefined
  const host = await p.ask('VPS host (IP address or domain)', {
    default: old?.host,
    validate: (v) => (/^[\w.:-]+$/.test(v) ? undefined : 'Expected an IP address or a host name'),
  })
  const port = Number(await p.ask('SSH port', {
    default: String(old?.port ?? 22),
    validate: (v) => (/^\d+$/.test(v) && Number(v) > 0 && Number(v) < 65536 ? undefined : 'Expected a port number'),
  }))
  const user = await p.ask('SSH user', { default: old?.user ?? 'root', validate: (v) => (/^[\w.-]+$/.test(v) ? undefined : 'Expected a user name') })
  const remote: S.SetupRemote = { host, user, port: port === 22 ? undefined : port, dir: '', sshArgs: old?.sshArgs }

  // The usual key names, plus any key named after this project or server; the rest via "Another key file…".
  const words = [...name.toLowerCase().split(/[^a-z0-9]+/), host.toLowerCase()].filter((w) => w.length >= 3)
  const keys = S.sshKeyCandidates().filter((k) => {
    const base = k.slice(k.lastIndexOf('/') + 1).toLowerCase()
    return ['id_ed25519', 'id_ecdsa', 'id_rsa'].includes(base) || words.some((w) => base.includes(w))
  })
  const choices: Array<Choice<Auth>> = [
    ...(old?.identityFile ? [{ label: `Key file ${old.identityFile}`, value: { kind: 'key', path: old.identityFile } as Auth, hint: 'from deployer.json' }] : []),
    { label: 'My usual ssh login', value: { kind: 'agent' }, hint: 'the keys plain `ssh user@host` uses' },
    ...keys.filter((k) => k !== old?.identityFile).map((k) => ({ label: `Key file ${k}`, value: { kind: 'key', path: k } as Auth })),
    { label: 'Another key file…', value: { kind: 'other' }, hint: 'any private key, e.g. ~/.ssh/my_server' },
    { label: 'Password', value: { kind: 'password' }, hint: 'deployer creates a key for this server and installs it with your password' },
  ]
  const auth = await p.choose('How do you log in to the server?', choices)
  let identityFile: string | undefined
  if (auth.kind === 'key') identityFile = auth.path
  if (auth.kind === 'other') {
    identityFile = await p.ask('Path to the private key', {
      validate: (v) => (existsSync(S.expandTilde(v)) ? undefined : 'No such file'),
    })
  }
  if (auth.kind === 'password') identityFile = await installKey(p, remote, name)
  remote.identityFile = identityFile

  await connect(p, remote, name)

  // 3. What the server has
  section(3, STEPS, 'Server software')
  remote.dir = await p.ask('Deploy directory on the server', {
    default: old?.dir && old.host === host ? old.dir : S.defaultRemoteDir(user, name),
  })
  remote.dockerConfig = old?.dockerConfig ?? S.DEFAULT_DOCKER_CONFIG
  let probe = await S.probeServer(remote, config.deploy.envFile, registry)
  if (!probe.dirExists) {
    await S.makeServerDir(remote)
    probe = { ...probe, dirExists: true }
    r.info(`Created ${remote.dir}`)
  }
  if (!probe.deployer && probe.node && S.nodeMeetsFloor(probe.node)) {
    if (await p.confirm(`deployer is not installed on ${host}. Install it now (npm install -g ${S.PACKAGE})?`)) {
      const ok = await S.installDeployerOnServer(remote, probe, (l) => r.output(l))
      if (!ok) printError('npm install failed on the server (see above)')
      probe = await S.probeServer(remote, config.deploy.envFile, registry)
    }
  }
  const problems = reportServer(probe, remote, config.deploy.envFile)
  const command = probe.deployer ? S.deployerCommandFor(probe) : (old?.command ?? 'deployer')

  // 4. Registry token, stored on the server
  section(4, STEPS, 'Registry access for the server')
  const cfgShown = displayPath(remote, remote.dockerConfig)
  r.info(`The server pulls with its own login, kept in ${cfgShown} (other apps' docker logins are not touched).`)
  let login = !probe.registryLogin
  if (probe.registryLogin) {
    mark.ok(`${cfgShown} already holds a ${registry} login`)
    login = await p.confirm('Replace it with a new token?', false)
  }
  if (login) {
    if (!probe.dockerClient) throw new DeployerError(`Install docker on ${host} first, then run deployer setup again`)
    if (registry === 'ghcr.io') await ghcrLogin(p, remote, name, images)
    else {
      const username = await p.ask(`${registry} user name`)
      const secret = await p.secret(`${registry} password or token`)
      await S.serverRegistryLogin(remote, registry, username, secret)
      mark.ok(`the server is logged in to ${registry} as ${username}`)
    }
  }

  // 5. Save deployer.json and verify with a real pull
  section(5, STEPS, 'Save and verify')
  const answers: RemoteConfig = {
    host, user, port: remote.port, identityFile, dir: remote.dir, command,
    dockerConfig: remote.dockerConfig, ...(raw.remote?.files ? { files: raw.remote.files } : {}),
  }
  raw = S.applySetup(raw, { repo: raw.imagePrefix ? raw.repo : repo, remote: answers })
  S.writeRawConfig(file, raw)
  const saved = loadConfig(file) // validates what was written
  mark.ok(`saved ${file}`)

  let pulled: S.PullResult | undefined
  if (probe.dockerServer) {
    pulled = await reportPull(remote, `${images[0]}:latest`)
    if (pulled === 'denied' || pulled === 'failed') problems.push('the server cannot pull')
  }
  if (saved.remote && (await p.confirm(`Copy ${CONFIG_FILE}${saved.remote.files?.length ? ' and the compose files' : ''} to the server now (deployer sync)?`))) {
    await syncToRemote(await openProject(saved), r)
  }
  if (!probe.envFile) {
    const template = ['deploy/.env.example', '.env.example', 'deploy/.env.template'].find((f) => root && existsSync(join(root, f)))
    if (template) mark.hint(`start from ${template}: scp ${template} ${user}@${host}:${posix.join(remote.dir, config.deploy.envFile)} then fill in the secrets there`)
  }

  // 6. This machine
  section(6, STEPS, 'This machine')
  await reportPushSide(registry)

  process.stderr.write('\n')
  if (problems.length) {
    printError(`Almost there — still to fix on ${host}: ${problems.join(', ')}. Then check again: deployer setup --check`)
    throw new DeployerError('Setup incomplete', 1)
  }
  r.success(pulled === 'ok' ? 'Ready. Publish and deploy with: deployer build --deploy' : 'Ready. Publish the first images and deploy them with: deployer build --deploy')
}

/** Password login: a dedicated key, installed once with the password. */
async function installKey(p: Prompter, remote: S.SetupRemote, name: string): Promise<string> {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'server'
  const key = `~/.ssh/deployer_${slug}`
  await S.createKey(key, `deployer@${name}`)
  mark.ok(`key ${key} (no passphrase: deploys run unattended)`)
  r.info(`Installing it on ${remote.host} — ssh-copy-id asks for ${remote.user}'s password once:`)
  const ok = await p.suspend(() => S.copyKey(remote, key))
  if (!ok) throw new DeployerError('ssh-copy-id failed: check the password, or that password logins are allowed on the server')
  return key
}

async function connect(p: Prompter, remote: S.SetupRemote, name: string): Promise<void> {
  for (;;) {
    r.step(`Connecting to ${remote.user}@${remote.host}${remote.port ? `:${remote.port}` : ''}`)
    let res = await S.testSsh(remote)
    if (!res.ok && res.reason === 'hostkey-changed') {
      printError(`${remote.host}'s host key has CHANGED since you last connected. That can mean someone is intercepting the connection.\nIf you rebuilt the server, remove the old key with: ssh-keygen -R ${remote.host}`)
      throw new DeployerError('Stopped: host key mismatch')
    }
    if (!res.ok && res.reason === 'hostkey-new') {
      r.info(`This machine has never connected to ${remote.host}.`)
      if (await p.confirm('Trust its host key and remember it?')) res = await S.testSsh(remote, { acceptNewHostKey: true })
    }
    if (res.ok) {
      mark.ok('ssh works without a password prompt (as every deploy needs)')
      return
    }
    mark.bad(res.detail)
    const options: Array<Choice<'retry' | 'password' | 'stop'>> = [{ label: 'Try again', value: 'retry' }]
    if (res.reason === 'auth') options.push({ label: 'Log in with the password once and install a key', value: 'password' })
    options.push({ label: 'Stop', value: 'stop' })
    const next = await p.choose(res.reason === 'unreachable' ? 'The server is not reachable. Check the host, port and firewall.' : 'What now?', options)
    if (next === 'stop') throw new DeployerError('Setup stopped: no ssh access')
    if (next === 'password') remote.identityFile = await installKey(p, remote, name)
  }
}

async function ghcrLogin(p: Prompter, remote: S.SetupRemote, name: string, images: string[]): Promise<void> {
  const url = S.tokenUrl(S.tokenDescription(name))
  r.info('Create a GitHub token the server can only use to download images:')
  process.stderr.write(`\n    ${useColor() ? bold(url) : url}\n\n`)
  printHint('    Classic token · only "read:packages" ticked (the link does it) · pick an expiration.')
  printHint('    When it expires, deploys fail with "denied" until you run deployer setup again.\n')
  for (;;) {
    const token = await p.secret('Paste the token (hidden)')
    let info: S.GitHubTokenInfo
    try {
      info = await S.inspectGitHubToken(token)
    } catch (err) {
      mark.bad(err instanceof Error ? err.message : String(err))
      continue
    }
    const scopes = S.tokenScopeReport(info)
    if (!scopes.ok) { mark.bad(scopes.problem!); continue }
    mark.ok(`token of ${info.login}, scopes: ${info.scopes.join(', ')}`)
    if (scopes.extra.length) {
      mark.warn(`it can also ${scopes.extra.join(', ')} — a server only needs read:packages`)
      if (!(await p.confirm('Store it on the server anyway?', false))) continue
    }
    let denied = false
    for (const image of images) {
      const access = await pullAccess(image, { username: info.login, secret: token })
      if (access === 'ok') mark.ok(`it can read ${image}`)
      else if (access === 'missing') mark.warn(`${image} is not published yet (or not visible to ${info.login}) — fine before the first build`)
      else { mark.bad(`ghcr.io refuses ${image} to this token`); denied = true }
    }
    if (denied) {
      mark.hint('the token must belong to an account that can read the repository\'s packages')
      continue
    }
    await S.serverRegistryLogin(remote, 'ghcr.io', info.login, token)
    mark.ok(`the server is logged in to ghcr.io as ${info.login} (the token went over ssh's stdin, not a command line)`)
    return
  }
}

export async function cmdSetup({ flags }: Parsed): Promise<void> {
  const configFlag = typeof flags.config === 'string' ? flags.config : undefined
  if (flags.check) return check(configFlag)
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new DeployerError('deployer setup asks questions: run it in a terminal (or check an existing setup with `deployer setup --check`)')
  }
  const p = new Prompter()
  try {
    await wizard(p, configFlag)
  } finally {
    p.close()
  }
}
