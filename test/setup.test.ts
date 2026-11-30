import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildxArgs, type BuildPlan } from '../src/core/build.js'
import { parseConfig, resolveImages } from '../src/core/config.js'
import { dockerConfigPrefix, remoteCommand, remotePathExpr } from '../src/core/remote.js'
import {
  applySetup, classifyPullOutput, classifySshFailure, defaultRemoteDir, deployerCommandFor, nodeMeetsFloor,
  parseProbe, pullCheckLine, serverPath, tokenDescription, tokenScopeReport, tokenUrl,
} from '../src/core/setup.js'

describe('token link', () => {
  it('pre-ticks read:packages and names the token after the project', () => {
    assert.equal(tokenDescription('vigor'), 'vigor-vps-ghcr-pull')
    assert.equal(tokenDescription('VIGOR Security!'), 'vigor-security-vps-ghcr-pull')
    assert.equal(
      tokenUrl(tokenDescription('vigor')),
      'https://github.com/settings/tokens/new?scopes=read:packages&description=vigor-vps-ghcr-pull',
    )
  })

  it('accepts read or write:packages, flags extras and fine-grained tokens', () => {
    assert.deepEqual(tokenScopeReport({ classic: true, scopes: ['read:packages'] }), { ok: true, extra: [] })
    assert.deepEqual(tokenScopeReport({ classic: true, scopes: ['repo', 'write:packages'] }), { ok: true, extra: ['repo', 'write:packages'] })
    assert.equal(tokenScopeReport({ classic: true, scopes: ['repo'] }).ok, false)
    assert.match(tokenScopeReport({ classic: false, scopes: [] }).problem!, /fine-grained/)
  })
})

describe('server probe', () => {
  it('parses what the server reports', () => {
    const probe = parseProbe([
      'user=root', 'os=Ubuntu 24.04.4 LTS', 'docker_client=29.6.1', 'docker_server=29.6.1', 'compose=5.3.1',
      'nvm=1', 'node=v23.7.0', 'node_via=nvm', 'deployer=0.1.0', 'deployer_via=nvm', 'dir=1', 'login=1',
    ].join('\n'))
    assert.equal(probe.os, 'Ubuntu 24.04.4 LTS')
    assert.equal(probe.dockerServer, '29.6.1')
    assert.equal(probe.nodeVia, 'nvm')
    assert.equal(probe.deployer, '0.1.0')
    assert.equal(probe.dirExists, true)
    assert.equal(probe.envFile, false)
    assert.equal(probe.registryLogin, true)
  })

  it('treats empty values as missing (daemon unreachable)', () => {
    const probe = parseProbe('user=deploy\ndocker_client=27.0\ndocker_server=\ncompose=\n')
    assert.equal(probe.dockerClient, '27.0')
    assert.equal(probe.dockerServer, undefined)
    assert.equal(probe.compose, undefined)
    assert.equal(probe.node, undefined)
  })

  it('loads nvm for ssh commands only when deployer lives there', () => {
    assert.equal(deployerCommandFor({ deployerVia: 'nvm' }), '. ~/.nvm/nvm.sh >/dev/null 2>&1 && deployer')
    assert.equal(deployerCommandFor({ deployerVia: 'path', nodeVia: 'nvm' }), 'deployer')
    assert.equal(deployerCommandFor({ nodeVia: 'nvm' }), '. ~/.nvm/nvm.sh >/dev/null 2>&1 && deployer')
    assert.equal(deployerCommandFor({}), 'deployer')
  })

  it('knows the node floor', () => {
    assert.equal(nodeMeetsFloor('v18.19.1'), true)
    assert.equal(nodeMeetsFloor('v18.16.0'), false)
    assert.equal(nodeMeetsFloor('v23.7.0'), true)
    assert.equal(nodeMeetsFloor(undefined), false)
  })

  it('suggests /opt for root, the home directory otherwise', () => {
    assert.equal(defaultRemoteDir('root', 'vigor'), '/opt/vigor')
    assert.equal(defaultRemoteDir('deploy', 'vigor'), '~/vigor')
  })
})

describe('ssh and pull failures', () => {
  it('classifies ssh errors', () => {
    assert.equal(classifySshFailure('Host key verification failed.').reason, 'hostkey-new')
    assert.equal(classifySshFailure('@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key verification failed.').reason, 'hostkey-changed')
    assert.equal(classifySshFailure('root@1.2.3.4: Permission denied (publickey,password).').reason, 'auth')
    assert.equal(classifySshFailure('ssh: connect to host 1.2.3.4 port 22: Connection timed out').reason, 'unreachable')
  })

  it('classifies docker pull results', () => {
    assert.equal(classifyPullOutput(0, ''), 'ok')
    assert.equal(classifyPullOutput(1, 'Error response from daemon: error from registry: denied'), 'denied')
    assert.equal(classifyPullOutput(1, 'Error response from daemon: manifest unknown'), 'missing')
    assert.equal(classifyPullOutput(1, 'no space left on device'), 'failed')
  })
})

describe('project docker config on the server', () => {
  const remote = { host: '144.91.126.76', user: 'root', dir: '/opt/vigor', dockerConfig: '.docker', command: 'deployer' }

  it('prints the pull check the way a person would type it', () => {
    assert.equal(
      pullCheckLine(remote, 'ghcr.io/tro-jean-cedric/vigor-security/api:latest'),
      "ssh root@144.91.126.76 'docker --config /opt/vigor/.docker pull ghcr.io/tro-jean-cedric/vigor-security/api:latest'",
    )
    assert.equal(
      pullCheckLine({ ...remote, port: 2222, identityFile: '~/.ssh/vps', dir: '~/vigor' }, 'img:latest'),
      `ssh -i '~/.ssh/vps' -p 2222 root@144.91.126.76 'docker --config "$HOME"/vigor/.docker pull img:latest'`,
    )
  })

  it('resolves paths for the remote shell', () => {
    assert.equal(serverPath('/opt/vigor', '.docker'), '/opt/vigor/.docker')
    assert.equal(serverPath('~/vigor', '.docker'), '"$HOME"/vigor/.docker')
    assert.equal(serverPath('/opt/vigor', '/srv/docker'), '/srv/docker')
    assert.equal(remotePathExpr('.docker'), '"$PWD"/.docker')
    assert.equal(remotePathExpr('~/.docker'), '"$HOME"/.docker')
  })

  it('runs deployer with DOCKER_CONFIG when set', () => {
    assert.equal(dockerConfigPrefix({}), '')
    assert.equal(
      remoteCommand(remote, ['deploy', 'latest', '--yes']),
      'cd /opt/vigor && export DOCKER_CONFIG="$PWD"/.docker && deployer deploy latest --yes',
    )
    // The variable must reach deployer even when `command` loads nvm first.
    assert.equal(
      remoteCommand({ ...remote, command: '. ~/.nvm/nvm.sh >/dev/null 2>&1 && deployer' }, ['status', '--json']),
      'cd /opt/vigor && export DOCKER_CONFIG="$PWD"/.docker && . ~/.nvm/nvm.sh >/dev/null 2>&1 && deployer status --json',
    )
  })
})

describe('config', () => {
  const base = { repo: 'acme/shop', images: { api: { context: 'api' } } }

  it('validates remote.dockerConfig and remote.port', () => {
    const ok = parseConfig({ ...base, remote: { host: 'h', dir: '/opt/shop', dockerConfig: '.docker', port: 2222 } }, '/x/deployer.json')
    assert.equal(ok.remote?.dockerConfig, '.docker')
    assert.throws(() => parseConfig({ ...base, remote: { host: 'h', dir: '/d', dockerConfig: '' } }, '/x/deployer.json'), /remote.dockerConfig/)
    assert.throws(() => parseConfig({ ...base, remote: { host: 'h', dir: '/d', port: 70000 } }, '/x/deployer.json'), /remote.port/)
  })

  it('writes the answers back without default noise, keeping other fields', () => {
    const raw = applySetup(
      { ...base, remote: { host: 'your.server.example', user: 'deploy', dir: '~/shop', files: [{ from: 'compose.yml' }] } },
      { repo: 'acme/shop', remote: { host: '1.2.3.4', user: 'root', port: 22, dir: '/opt/shop', command: 'deployer', dockerConfig: '.docker' } },
    )
    assert.deepEqual(raw.remote, { host: '1.2.3.4', user: 'root', dir: '/opt/shop', dockerConfig: '.docker', files: [{ from: 'compose.yml' }] })
    assert.deepEqual(Object.keys(raw.remote!), ['host', 'user', 'dir', 'dockerConfig', 'files'])
  })
})

describe('GHCR repository link', () => {
  const config = parseConfig({ repo: 'acme/shop', images: { api: { context: 'api' } } }, '/x/deployer.json')
  resolveImages(config, 'ghcr.io/acme/shop')
  const plan = { sha: 'abc', tag: '1.0.0-abc', ref: 'HEAD', images: config.images, pushLatest: true, tags: { api: ['ghcr.io/acme/shop/api:1.0.0-abc'] } } as BuildPlan

  it('puts the source on the label and on the index + manifest annotations', () => {
    const args = buildxArgs(config.images[0], plan, '/tmp/src', 'acme/shop', '2026-01-01T00:00:00Z')
    const src = 'org.opencontainers.image.source=https://github.com/acme/shop'
    assert.ok(args.join(' ').includes(`--label ${src}`))
    assert.ok(args.join(' ').includes(`--annotation index,manifest:${src}`))
  })

  it('can fall back to the manifest only (single-manifest builders)', () => {
    const args = buildxArgs(config.images[0], plan, '/tmp/src', 'acme/shop', '2026-01-01T00:00:00Z', 'manifest')
    assert.ok(args.includes('manifest:org.opencontainers.image.source=https://github.com/acme/shop'))
  })
})
