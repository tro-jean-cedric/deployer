import type { App, Frame, Hint, Screen } from '../app.js'
import type { KeyEvent } from '../input.js'
import { c, relativeTime } from '../theme.js'
import { ListView, Resource, recoveryHints, recoveryKey, renderResource } from '../widgets.js'
import type { Backend } from '../backend.js'
import { DeployScreen } from './deploy.js'
import { deployableImages } from '../../core/config.js'
import type { Project } from '../../core/project.js'
import { latestRelease, listReleases, type Release, type ReleaseList } from '../../core/registry.js'

interface Data {
  listing: ReleaseList
  running: Map<string, string | undefined>
  stateError?: string
}

/** Every published version, newest first; Enter deploys one. */
export class VersionsScreen implements Screen {
  readonly title = 'Versions'
  private readonly data: Resource<Data>
  private readonly list: ListView<Release>
  private latestTag?: string
  private runningTags = new Set<string>()

  constructor(private readonly app: App, private readonly project: Project, private readonly backend: Backend) {
    const images = deployableImages(project.config)
    this.data = new Resource(app, async () => {
      const [listing, running] = await Promise.all([
        listReleases(images),
        backend.state().then((s) => ({ s }), (err: unknown) => ({ err })),
      ])
      return 's' in running
        ? { listing, running: running.s }
        : { listing, running: new Map(), stateError: running.err instanceof Error ? running.err.message.split('\n')[0] : String(running.err) }
    })
    const total = images.length
    this.list = new ListView<Release>({
      columns: [
        { header: '', width: 2, render: (r) => (this.runningTags.has(r.tag) ? c.success('●') : r.tag === this.latestTag ? c.accent('★') : ' ') },
        { header: 'TAG', width: 'flex', render: (r) => c.text(r.tag) },
        { header: 'PUBLISHED', width: 12, render: (r) => c.muted(r.created ? relativeTime(r.created) : '—') },
        { header: 'IMAGES', width: 26, render: (r) => (r.images.length === total ? c.muted(`all ${total}`) : c.warning(r.images.join(' '))) },
        {
          header: '',
          width: 16,
          render: (r) => [
            this.runningTags.has(r.tag) ? c.success('running') : '',
            r.tag === this.latestTag ? c.accent('latest') : '',
          ].filter(Boolean).join(' '),
        },
      ],
      searchText: (r) => `${r.tag} ${r.images.join(' ')}`,
      emptyText: 'No published versions yet — build one first.',
      onSelect: (r) => this.app.push(new DeployScreen(this.app, this.project, this.backend, r, this.data.data?.running)),
    })
  }

  mount(): void {
    void this.load()
  }

  private async load(): Promise<void> {
    await this.data.load({ silent: true })
    const d = this.data.data
    if (!d) return
    this.latestTag = latestRelease(d.listing)?.tag
    this.runningTags = new Set([...d.running.values()].filter((t): t is string => Boolean(t)))
    this.list.setItems(d.listing.releases)
    this.app.invalidate()
  }

  animated(): boolean {
    return this.data.state === 'loading'
  }

  capturesText(): boolean {
    return this.list.filtering
  }

  render(frame: Frame): void {
    if (!renderResource(frame, this.data, this.app, 'Loading published versions…', { retry: () => void this.load() })) return
    const d = this.data.data!
    frame.blank()
    const notes: string[] = []
    if (d.listing.releases.length && d.listing.releases.every((r) => !r.created)) notes.push(c.faint('dates unavailable from this registry — sorted by tag'))
    for (const e of d.listing.errors) notes.push(c.warning(`! ${e.image}: ${e.message.split('\n')[0]}`))
    if (d.stateError) notes.push(c.warning(`! could not read what runs: ${d.stateError}`))
    frame.line(`  ${c.muted(`${d.listing.releases.length} versions`)}  ${c.success('●')} ${c.faint('running')}  ${c.accent('★')} ${c.faint('latest')}${this.data.refreshing ? c.faint('  refreshing…') : ''}`)
    for (const n of notes) frame.line(`  ${n}`)
    frame.blank()
    this.list.render(frame, frame.remaining, this.app.tick)
  }

  onWheel(direction: 1 | -1): void {
    this.list.onWheel(direction)
  }

  onKey(event: KeyEvent): boolean {
    if (recoveryKey(event, this.data as Resource<unknown>, { retry: () => void this.load() })) return true
    if (!this.list.filtering && event.name === 'char' && event.char === 'r') {
      void this.load()
      return true
    }
    return this.list.onKey(event)
  }

  hints(): Hint[] {
    return recoveryHints(this.data as Resource<unknown>, { retry: () => void this.load() }) ?? [
      { key: '⏎', label: 'deploy' },
      { key: '/', label: 'filter' },
      { key: 'r', label: 'refresh', action: () => void this.load() },
    ]
  }
}
