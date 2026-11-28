import { bold } from '../ansi.js'
import type { App, Frame, Hint, Screen } from '../app.js'
import type { KeyEvent } from '../input.js'
import { c, palette, relativeTime } from '../theme.js'
import { box, ButtonBar, Menu, type MenuItem } from '../widgets.js'
import type { Backend } from '../backend.js'
import { runTask } from './run.js'
import { deployableImages } from '../../core/config.js'
import { planVars, type Target } from '../../core/deploy.js'
import type { Project } from '../../core/project.js'
import type { Release } from '../../core/registry.js'

/** Review what moves (current → new, per image), choose images, deploy. */
export class DeployScreen implements Screen {
  readonly title: string
  private readonly chosen = new Set<string>()
  private readonly menu = new Menu([])
  private readonly buttons: ButtonBar
  private focus: 'menu' | 'buttons' = 'buttons'
  private running?: Map<string, string | undefined>
  private envVars?: Map<string, string>
  private loadingState = false

  constructor(
    private readonly app: App,
    private readonly project: Project,
    private readonly backend: Backend,
    private readonly release: Release,
    running?: Map<string, string | undefined>,
  ) {
    this.title = `Deploy ${release.tag}`
    this.running = running
    this.buttons = new ButtonBar([
      { label: `Deploy ${release.tag}`, tone: 'primary', action: () => this.start() },
      { label: 'Cancel', action: () => this.app.pop() },
    ])
    this.menu.onFocus = () => { this.focus = 'menu' }
    this.pickDefaults()
  }

  mount(): void {
    void this.backend.vars().then((v) => {
      this.envVars = v
      this.app.invalidate()
    }, () => undefined)
    if (!this.running) {
      this.loadingState = true
      this.backend.state().then((s) => {
        this.running = s
        this.pickDefaults()
      }, () => { this.running = new Map() }).finally(() => {
        this.loadingState = false
        this.app.invalidate()
      })
    }
  }

  /** Everything published under the tag, minus what already runs it (unless that is everything). */
  private pickDefaults(): void {
    this.chosen.clear()
    const available = deployableImages(this.project.config).filter((i) => this.release.images.includes(i.key))
    const moving = available.filter((i) => this.running?.get(i.key) !== this.release.tag)
    for (const i of moving.length ? moving : available) this.chosen.add(i.key)
  }

  private targets(): Target[] {
    return deployableImages(this.project.config)
      .filter((i) => this.chosen.has(i.key))
      .map((image) => ({ image, tag: this.release.tag }))
  }

  private items(): MenuItem[] {
    return deployableImages(this.project.config).map((img) => {
      const published = this.release.images.includes(img.key)
      const now = this.running?.get(img.key)
      const on = this.chosen.has(img.key)
      const change = !published
        ? c.faint('not published at this tag')
        : now === this.release.tag
          ? c.faint(`${now}  (already running)`)
          : `${c.muted(now ?? 'unset')} ${c.faint('→')} ${c.success(this.release.tag)}`
      return {
        label: img.key,
        icon: published ? (on ? c.success('◉') : c.faint('○')) : c.faint('·'),
        description: change,
        disabled: !published,
        action: () => {
          if (on) this.chosen.delete(img.key)
          else this.chosen.add(img.key)
        },
      }
    })
  }

  private start(): void {
    const targets = this.targets()
    if (targets.length === 0) {
      this.app.toast('Select at least one image', 'warning')
      return
    }
    const backend = this.backend
    const tag = this.release.tag
    const app = this.app
    app.pop()
    runTask(app, {
      title: 'Deploying',
      heading: `Deploying ${tag}${backend.kind === 'remote' ? ` on ${this.project.config.remote!.host}` : ''}`,
      run: (rep, signal) => backend.deploy(targets, rep, signal),
      successText: `${targets.map((t) => t.image.key).join(', ')} now run ${tag}`,
    })
  }

  render(frame: Frame): void {
    this.menu.items = this.items()
    const width = Math.min(frame.width - 4, 90)
    const where = this.backend.kind === 'remote' ? `${this.backend.label} (over ssh)` : this.backend.label
    const info = [
      `${c.muted('Version  ')} ${bold(c.text(this.release.tag))}${this.release.latest ? c.accent('  ★ latest') : ''}`,
      `${c.muted('Published')} ${c.text(this.release.created ? `${relativeTime(this.release.created)}  (${this.release.created.slice(0, 16).replace('T', ' ')})` : 'unknown')}`,
      `${c.muted('Target   ')} ${c.text(where)}`,
    ]
    frame.blank()
    for (const l of box(info, width, bold('Deploy'), palette.brand)) frame.line(`  ${l}`)
    frame.blank()
    frame.line(`  ${c.bold(c.text('Images'))} ${this.loadingState ? c.faint('reading what runs now…') : ''}`)
    this.menu.render(frame, '  ', 18, this.focus === 'menu')

    // Pins the deploy will add (an unmoved image that follows a moved variable).
    if (this.envVars) {
      const { set, warnings } = planVars(this.project.config, this.targets(), this.envVars)
      const pins = set.filter((s) => s.reason.startsWith('pin'))
      if (pins.length || warnings.length) frame.blank()
      for (const p of pins) frame.line(`  ${c.faint(`also sets ${p.key}=${p.value} (${p.reason})`)}`)
      for (const w of warnings) frame.line(`  ${c.warning(`! ${w}`)}`)
    }
    frame.blank()
    const cfg = this.project.config.deploy
    const checks = [cfg.waitForServices ? 'containers up' : '', cfg.healthcheck ? `GET ${cfg.healthcheck.url}` : '', ...cfg.postDeploy.map((h) => h.name)].filter(Boolean)
    if (this.backend.kind === 'local') {
      frame.line(`  ${c.faint(`After deploy: ${checks.join(' · ') || 'no checks'}`)}`)
      if (cfg.autoRollback && checks.length) frame.line(`  ${c.faint('If a check fails, the previous tags are put back automatically.')}`)
      frame.blank()
    }
    this.buttons.render(frame, '  ', this.focus === 'buttons')
  }

  onWheel(direction: 1 | -1): void {
    this.focus = 'menu'
    this.menu.move(direction)
  }

  onKey(event: KeyEvent): boolean {
    this.menu.items = this.items()
    if (event.name === 'char' && event.char === 'd' && !event.ctrl) {
      this.start()
      return true
    }
    if (event.name === 'up' || event.name === 'down') {
      if (this.focus === 'buttons' && event.name === 'up') {
        this.focus = 'menu'
        this.menu.selected = Math.max(0, this.menu.items.length - 1)
        if (this.menu.items[this.menu.selected]?.disabled) this.menu.move(-1)
        return true
      }
      if (this.focus === 'menu' && event.name === 'down' && this.isLastEnabled()) {
        this.focus = 'buttons'
        return true
      }
      this.focus = 'menu'
      return this.menu.onKey(event)
    }
    if (event.name === 'tab') {
      this.focus = this.focus === 'menu' ? 'buttons' : 'menu'
      return true
    }
    if (this.focus === 'menu') {
      if (event.name === 'space' || event.name === 'enter') return this.menu.onKey(event)
      return false
    }
    return this.buttons.onKey(event)
  }

  private isLastEnabled(): boolean {
    const items = this.menu.items
    for (let i = items.length - 1; i >= 0; i--) if (!items[i].disabled) return i === this.menu.selected
    return true
  }

  hints(): Hint[] {
    return [
      { key: 'space', label: 'toggle image' },
      { key: 'd', label: 'deploy', action: () => this.start() },
      { key: 'tab', label: 'focus' },
    ]
  }
}
