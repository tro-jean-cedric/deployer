import { bold } from '../ansi.js'
import type { App, Frame, Hint, Screen } from '../app.js'
import type { KeyEvent } from '../input.js'
import { c, relativeTime, statusBadge } from '../theme.js'
import { box, keyValues, Resource, recoveryHints, recoveryKey, renderResource, sectionTitle } from '../widgets.js'
import type { Backend } from '../backend.js'
import { deployableImages } from '../../core/config.js'
import type { HistoryEntry } from '../../core/deploy.js'
import type { Project } from '../../core/project.js'

interface Data {
  state: Map<string, string | undefined>
  services?: Awaited<ReturnType<Backend['services']>>
  last?: HistoryEntry
}

export class StatusScreen implements Screen {
  readonly title = 'Status'
  private readonly data: Resource<Data>

  constructor(private readonly app: App, private readonly project: Project, private readonly backend: Backend) {
    this.data = new Resource(app, async () => {
      const [state, services, history] = await Promise.all([backend.state(), backend.services(), backend.history()])
      return { state, services, last: history[0] }
    })
  }

  mount(): void {
    void this.data.load()
  }

  animated(): boolean {
    return this.data.state === 'loading'
  }

  render(frame: Frame): void {
    if (!renderResource(frame, this.data, this.app, `Reading ${this.backend.label}…`, { retry: () => void this.data.load() })) return
    const d = this.data.data!
    const width = Math.min(frame.width - 4, 96)
    frame.blank()
    const rows: Array<[string, string]> = deployableImages(this.project.config).map((img) => [
      img.key,
      `${d.state.get(img.key) ? c.text(d.state.get(img.key)!) : c.faint('unset')}  ${c.faint(img.tagVar)}`,
    ])
    for (const l of box(keyValues(rows, 16), width, bold(`Running on ${this.backend.label}`))) frame.line(`  ${l}`)

    if (d.services) {
      frame.blank()
      frame.line(sectionTitle('Containers', frame.width))
      frame.blank()
      if (d.services.length === 0) frame.line(`  ${c.muted('No containers — the stack is not up.')}`)
      for (const s of d.services) {
        const state = s.health ? (s.health === 'healthy' ? 'healthy' : s.health) : s.state
        frame.line(`  ${s.service.padEnd(18)} ${statusBadge(state === 'running' ? 'up' : state, this.app.tick).padEnd(20)}  ${c.faint(s.status)}`)
      }
    }
    if (d.last) {
      frame.blank()
      frame.line(sectionTitle('Last deploy', frame.width))
      frame.blank()
      const l = d.last
      frame.line(`  ${statusBadge(l.status === 'success' ? 'success' : l.status === 'rolled-back' ? 'degraded' : 'failed')}  ${c.text(relativeTime(l.at))} ${c.faint(`by ${l.user} · ${l.seconds} s`)}`)
      frame.line(`  ${c.muted(Object.entries(l.images).map(([k, v]) => `${k}:${v}`).join('  '))}`)
      if (l.error) frame.line(`  ${c.danger(l.error.split('\n')[0])}`)
    }
  }

  onKey(event: KeyEvent): boolean {
    if (recoveryKey(event, this.data as Resource<unknown>, { retry: () => void this.data.load() })) return true
    if (event.name === 'char' && event.char === 'r') {
      void this.data.load({ silent: true })
      return true
    }
    return false
  }

  hints(): Hint[] {
    return recoveryHints(this.data as Resource<unknown>, { retry: () => void this.data.load() }) ?? [
      { key: 'r', label: 'refresh', action: () => void this.data.load({ silent: true }) },
    ]
  }
}
