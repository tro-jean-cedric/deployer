import type { App, Frame, Hint, Screen } from '../app.js'
import type { KeyEvent } from '../input.js'
import { c, relativeTime, statusBadge } from '../theme.js'
import { ListView, Resource, recoveryHints, recoveryKey, renderResource } from '../widgets.js'
import type { Backend } from '../backend.js'
import { ConfirmScreen } from './dialogs.js'
import { runTask } from './run.js'
import { deployableImages } from '../../core/config.js'
import type { HistoryEntry, Target } from '../../core/deploy.js'
import type { Project } from '../../core/project.js'

/** Past deploys; Enter re-deploys that exact set of tags. */
export class HistoryScreen implements Screen {
  readonly title = 'History'
  private readonly data: Resource<HistoryEntry[]>
  private readonly list: ListView<HistoryEntry>

  constructor(private readonly app: App, private readonly project: Project, private readonly backend: Backend) {
    this.data = new Resource(app, () => backend.history())
    this.list = new ListView<HistoryEntry>({
      columns: [
        { header: 'WHEN', width: 12, render: (h) => c.muted(relativeTime(h.at)) },
        { header: 'RESULT', width: 14, render: (h) => statusBadge(h.status === 'success' ? 'success' : h.status === 'rolled-back' ? 'degraded' : 'failed') },
        { header: 'IMAGES', width: 'flex', render: (h) => c.text(Object.entries(h.images).map(([k, v]) => `${k}:${v}`).join('  ')) },
        { header: 'BY', width: 14, render: (h) => c.faint(h.user) },
      ],
      searchText: (h) => `${h.status} ${h.user} ${Object.entries(h.images).flat().join(' ')}`,
      emptyText: 'No deploys recorded yet.',
      onSelect: (h) => this.redeploy(h),
    })
  }

  mount(): void {
    void this.load()
  }

  private async load(): Promise<void> {
    await this.data.load()
    if (this.data.data) this.list.setItems(this.data.data)
  }

  private redeploy(h: HistoryEntry): void {
    const images = deployableImages(this.project.config)
    const targets: Target[] = Object.entries(h.images).flatMap(([key, tag]) => {
      const image = images.find((i) => i.key === key)
      return image ? [{ image, tag }] : []
    })
    if (targets.length === 0) {
      this.app.toast('None of those images are in deployer.json any more', 'warning')
      return
    }
    this.app.push(new ConfirmScreen(this.app, {
      title: 'Re-deploy',
      message: `Deploy ${targets.map((t) => `${t.image.key}:${t.tag}`).join(', ')} again on ${this.backend.label}?`,
      confirmLabel: 'Deploy',
      onConfirm: () => runTask(this.app, {
        title: 'Deploying',
        heading: `Re-deploying ${[...new Set(targets.map((t) => t.tag))].join(', ')}`,
        run: (rep, signal) => this.backend.deploy(targets, rep, signal),
      }),
    }))
  }

  animated(): boolean {
    return this.data.state === 'loading'
  }

  capturesText(): boolean {
    return this.list.filtering
  }

  render(frame: Frame): void {
    if (!renderResource(frame, this.data, this.app, 'Loading history…', { retry: () => void this.load() })) return
    frame.blank()
    this.list.render(frame, frame.remaining, this.app.tick)
    const current = this.list.current
    if (current?.error && frame.remaining > 1) {
      frame.blank()
      frame.line(`  ${c.danger(current.error.split('\n')[0])}`)
    }
  }

  onWheel(direction: 1 | -1): void {
    this.list.onWheel(direction)
  }

  onKey(event: KeyEvent): boolean {
    if (recoveryKey(event, this.data as Resource<unknown>, { retry: () => void this.load() })) return true
    return this.list.onKey(event)
  }

  hints(): Hint[] {
    return recoveryHints(this.data as Resource<unknown>, { retry: () => void this.load() }) ?? [
      { key: '⏎', label: 're-deploy' },
      { key: '/', label: 'filter' },
    ]
  }
}
