import { deployableImages } from '../core/config.js'
import { composePs, currentState, deploy, envPath, readHistory, rollbackTargets, type HistoryEntry, type Target } from '../core/deploy.js'
import { EnvFile } from '../core/envfile.js'
import type { Project } from '../core/project.js'
import { remoteJson, remoteLabel, remoteRun } from '../core/remote.js'
import type { Reporter } from '../util/reporter.js'

/**
 * Where deploys happen. On the server the UI acts directly ("local"); on a
 * build machine with a "remote" section it drives `deployer` over ssh.
 */
export interface Backend {
  kind: 'local' | 'remote'
  label: string
  /** Image key → the tag the server's .env selects. */
  state(): Promise<Map<string, string | undefined>>
  history(): Promise<HistoryEntry[]>
  /** The server's .env variables, when readable (local only). */
  vars(): Promise<Map<string, string> | undefined>
  services(): Promise<Array<{ service: string; state: string; health: string; status: string }> | undefined>
  deploy(targets: Target[], reporter: Reporter, signal: AbortSignal): Promise<void>
  rollback(reporter: Reporter, signal: AbortSignal): Promise<void>
  rollbackPreview(): Promise<{ targets: Target[]; entry: HistoryEntry } | undefined>
}

export function backendFor(project: Project): Backend | undefined {
  if (project.canDeploy) return localBackend(project)
  if (project.config.remote) return remoteBackend(project)
  return undefined
}

function localBackend(project: Project): Backend {
  const { config } = project
  return {
    kind: 'local',
    label: config.deploy.dir,
    async state() {
      return new Map(currentState(config).map((s) => [s.image.key, s.tag]))
    },
    async history() {
      return readHistory(config)
    },
    async vars() {
      return new EnvFile(envPath(config)).vars
    },
    async services() {
      const ps = await composePs(config)
      return ps.map((e) => ({ service: e.Service ?? '?', state: e.State ?? '', health: e.Health ?? '', status: e.Status ?? '' }))
    },
    async deploy(targets, reporter, signal) {
      await deploy(project, targets, reporter, { signal })
    },
    async rollback(reporter, signal) {
      const rb = rollbackTargets(project)
      if (!rb) throw new Error('Nothing to roll back to')
      await deploy(project, rb.targets, reporter, { signal, rollbackOf: rb.entry.id })
    },
    async rollbackPreview() {
      return rollbackTargets(project)
    },
  }
}

interface RemoteStatus {
  images: Array<{ image: string; tag: string | null }>
}

function remoteBackend(project: Project): Backend {
  const { config } = project
  return {
    kind: 'remote',
    label: remoteLabel(config),
    async state() {
      const status = await remoteJson<RemoteStatus>(config, ['status', '--json'])
      const known = new Set(deployableImages(config).map((i) => i.key))
      return new Map(status.images.filter((s) => known.has(s.image)).map((s) => [s.image, s.tag ?? undefined]))
    },
    async history() {
      return remoteJson<HistoryEntry[]>(config, ['history', '--json'])
    },
    async vars() {
      return undefined
    },
    async services() {
      return undefined
    },
    async deploy(targets, reporter, signal) {
      const tags = new Set(targets.map((t) => t.tag))
      // One remote call per tag (normally just one).
      for (const tag of tags) {
        const keys = targets.filter((t) => t.tag === tag).map((t) => t.image.key)
        await remoteRun(config, ['deploy', tag, '--images', keys.join(','), '--yes'], reporter, signal)
      }
    },
    async rollback(reporter, signal) {
      await remoteRun(config, ['rollback', '--yes'], reporter, signal)
    },
    async rollbackPreview() {
      return rollbackTargets(project, await this.history())
    },
  }
}
