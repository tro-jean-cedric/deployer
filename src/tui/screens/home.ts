import { bold } from '../ansi.js'
import type { App, Frame, Hint, Screen } from '../app.js'
import type { KeyEvent } from '../input.js'
import { renderLogo } from '../logo.js'
import { c, palette, relativeTime } from '../theme.js'
import { box, keyValues, Menu, type MenuItem } from '../widgets.js'
import { backendFor, type Backend } from '../backend.js'
import { BuildScreen } from './build.js'
import { ConfirmScreen } from './dialogs.js'
import { DeployScreen } from './deploy.js'
import { HistoryScreen } from './history.js'
import { StatusScreen } from './status.js'
import { runTask } from './run.js'
import { VersionsScreen } from './versions.js'
import { deployableImages } from '../../core/config.js'
import { currentBranch, headCommit, isDirty } from '../../core/git.js'
import { initConfig } from '../../core/init.js'
import type { Project } from '../../core/project.js'
import { latestRelease, listReleases } from '../../core/registry.js'
import { syncToRemote } from '../../core/remote.js'

export interface HomeContext {
  project?: Project
  /** Why there is no project (no deployer.json, invalid config…). */
  problem?: string
  reload: () => Promise<void>
  /** Set when the user leaves the UI to run the line-by-line `deployer setup` wizard. */
  then?: 'setup'
}

export class HomeScreen implements Screen {
  readonly title = 'Home'
  readonly fullBleed = true
  private readonly menu = new Menu([])
  private revealStart = Date.now()
  private source = ''
  private running = ''
  private backend?: Backend

  constructor(private readonly app: App, private readonly ctx: HomeContext) {}

  mount(): void {
    this.refresh()
  }

  resume(): void {
    this.refresh()
  }

  private refresh(): void {
    const p = this.ctx.project
    this.backend = p ? backendFor(p) : undefined
    this.menu.items = this.items()
    if (p?.gitRoot) {
      const root = p.gitRoot
      void Promise.all([currentBranch(root), headCommit(root), isDirty(root)]).then(([branch, sha, dirty]) => {
        this.source = `${branch} @ ${sha?.slice(0, 8) ?? '?'}${dirty ? c.warning('  (uncommitted changes)') : ''}`
        this.app.invalidate()
      })
    }
    if (this.backend) {
      this.running = c.faint(this.backend.kind === 'remote' ? 'asking the server…' : '…')
      void this.backend.state().then((state) => {
        const tags = [...new Set(state.values())]
        this.running = tags.length === 0 || tags.every((t) => !t)
          ? c.muted('nothing deployed yet')
          : tags.length === 1 ? c.success(tags[0]!) : [...state].map(([k, v]) => `${k}:${v ?? '—'}`).join('  ')
        this.app.invalidate()
      }, (err: unknown) => {
        this.running = c.danger(err instanceof Error ? err.message.split('\n')[0] : String(err))
        this.app.invalidate()
      })
    }
  }

  private items(): MenuItem[] {
    const p = this.ctx.project
    if (!p) {
      return [
        { label: 'Create deployer.json', icon: '✚', shortcut: 'i', description: 'detect the Dockerfiles in this repository', action: () => void this.init() },
        this.setupItem('create deployer.json, then connect the server step by step'),
        { label: 'Quit', icon: '⏻', shortcut: 'q', action: () => this.app.exit() },
      ]
    }
    const backend = this.backend
    const where = backend?.kind === 'remote' ? ` on ${p.config.remote!.host}` : ''
    const noDeploy = !backend ? 'needs a compose file here, or a "remote" section' : undefined
    return [
      {
        label: 'Build & push',
        icon: '⬢',
        shortcut: 'b',
        description: p.canBuild ? `build images and push them to ${p.imagePrefix.split('/')[0] || 'the registry'}` : 'needs a git checkout with the Dockerfiles',
        disabled: !p.canBuild,
        action: () => this.app.push(new BuildScreen(this.app, p, backend)),
      },
      {
        label: 'Deploy latest',
        icon: '▲',
        shortcut: 'l',
        description: noDeploy ?? `pull the newest version and run it${where}`,
        disabled: !backend,
        action: () => void this.deployLatest(),
      },
      {
        label: 'Pick a version',
        icon: '☰',
        shortcut: 'd',
        description: noDeploy ?? 'browse every published version and deploy one',
        disabled: !backend,
        action: () => this.app.push(new VersionsScreen(this.app, p, backend!)),
      },
      {
        label: 'Roll back',
        icon: '↺',
        shortcut: 'r',
        description: noDeploy ?? 'put back what the last deploy replaced',
        disabled: !backend,
        action: () => void this.rollback(),
      },
      {
        label: 'Status',
        icon: '◉',
        shortcut: 's',
        description: noDeploy ?? `running tags and containers${where}`,
        disabled: !backend,
        action: () => this.app.push(new StatusScreen(this.app, p, backend!)),
      },
      {
        label: 'History',
        icon: '◷',
        shortcut: 'h',
        description: noDeploy ?? 'past deploys — re-deploy any of them',
        disabled: !backend,
        action: () => this.app.push(new HistoryScreen(this.app, p, backend!)),
      },
      ...(p.config.remote && p.canBuild ? [{
        label: 'Sync to server',
        icon: '⇪',
        shortcut: 'y',
        description: `copy deployer.json + compose files to ${p.config.remote.host}`,
        action: () => runTask(this.app, {
          title: 'Sync',
          heading: `Sync to ${p.config.remote!.host}`,
          cancellable: true,
          run: (rep, signal) => syncToRemote(p, rep, signal),
        }),
      }] : []),
      ...(p.canBuild ? [this.setupItem(p.config.remote ? `check or change ${p.config.remote.host}: ssh, deployer, registry token` : 'connect a server: ssh, deployer, registry token')] : []),
      { label: 'Quit', icon: '⏻', shortcut: 'q', action: () => this.app.exit() },
    ]
  }

  /** The wizard asks line-by-line questions, so it runs after the UI closes. */
  private setupItem(description: string): MenuItem {
    return {
      label: 'Set up server',
      icon: '⚙',
      shortcut: 'u',
      description,
      action: () => {
        this.ctx.then = 'setup'
        this.app.exit()
      },
    }
  }

  private async init(): Promise<void> {
    try {
      const { path } = await initConfig(process.cwd())
      this.app.toast(`Wrote ${path} — edit "remote" for your server`, 'success', 6000)
      await this.ctx.reload()
      this.refresh()
    } catch (err) {
      this.app.toast(err instanceof Error ? err.message.split('\n')[0] : String(err), 'danger', 6000)
    }
  }

  private async deployLatest(): Promise<void> {
    const p = this.ctx.project!
    const backend = this.backend!
    this.app.toast('Looking up the latest version…', 'info')
    try {
      const listing = await listReleases(deployableImages(p.config))
      const rel = latestRelease(listing)
      if (!rel) {
        this.app.toast('No published versions yet — build one first', 'warning')
        return
      }
      this.app.push(new DeployScreen(this.app, p, backend, rel))
    } catch (err) {
      this.app.toast(err instanceof Error ? err.message.split('\n')[0] : String(err), 'danger', 8000)
    }
  }

  private async rollback(): Promise<void> {
    const backend = this.backend!
    try {
      const rb = await backend.rollbackPreview()
      if (!rb) {
        this.app.toast('Nothing to roll back to yet', 'warning')
        return
      }
      const lines = rb.targets.map((t) => `${t.image.key}: ${rb.entry.images[t.image.key]} → ${t.tag}`).join(', ')
      this.app.push(new ConfirmScreen(this.app, {
        title: 'Roll back',
        message: `Undo the deploy of ${relativeTime(rb.entry.at)} (${rb.entry.user}). ${lines}`,
        confirmLabel: 'Roll back',
        danger: true,
        onConfirm: () => runTask(this.app, {
          title: 'Rollback',
          heading: 'Rolling back',
          run: (rep, signal) => backend.rollback(rep, signal),
        }),
      }))
    } catch (err) {
      this.app.toast(err instanceof Error ? err.message.split('\n')[0] : String(err), 'danger', 8000)
    }
  }

  animated(): boolean {
    return Date.now() - this.revealStart < 900
  }

  render(frame: Frame): void {
    const progress = Math.min(1, (Date.now() - this.revealStart) / 800)
    frame.blank()
    for (const line of renderLogo(frame.width - 4, progress)) frame.line(`  ${line}`)
    frame.line(`  ${c.muted('build · push · pull · deploy')}`)
    frame.blank()

    const p = this.ctx.project
    const width = Math.min(frame.width - 4, 96)
    if (!p) {
      const lines = [c.warning(this.ctx.problem ?? 'No deployer.json here.'), c.muted('Create one, or cd into a project / deploy directory.')]
      for (const l of box(lines, width, bold('Setup'), palette.warning)) frame.line(`  ${l}`)
    } else {
      const rows: Array<[string, string]> = [
        ['Project', c.text(p.config.name)],
        ['Images', c.text(imageSummary(p))],
      ]
      if (p.gitRoot) rows.push(['Source', this.source || c.faint('…')])
      if (this.backend) rows.push([this.backend.kind === 'remote' ? 'Server' : 'Deploy dir', c.text(this.backend.label)], ['Running', this.running])
      rows.push(['Config', c.faint(p.config.file)])
      for (const l of box(keyValues(rows, 11), width)) frame.line(`  ${l}`)
    }
    frame.blank()
    this.menu.render(frame, '  ', 18)
  }

  onWheel(direction: 1 | -1): void {
    this.menu.move(direction)
  }

  onKey(event: KeyEvent): boolean {
    if (event.name === 'char' && event.char === 'q') return false
    return this.menu.onKey(event)
  }

  hints(): Hint[] {
    return [{ key: '↑↓', label: 'move' }, { key: '⏎', label: 'select' }]
  }
}

function imageSummary(p: Project): string {
  const keys = p.config.images.map((i) => i.key)
  const prefixed = p.config.images.every((i) => !i.explicitRepository)
  return prefixed ? `${p.imagePrefix}/{${keys.join(',')}}` : p.config.images.map((i) => i.repository).join('  ')
}
