import { bold } from '../ansi.js'
import type { App, Frame, Hint, Screen } from '../app.js'
import type { KeyEvent } from '../input.js'
import { c, spinnerFrame } from '../theme.js'
import { Menu, sectionTitle, type MenuItem } from '../widgets.js'
import type { Backend } from '../backend.js'
import { InputScreen } from './dialogs.js'
import { runTask } from './run.js'
import { build, formatSeconds, planBuild, type BuildPlan } from '../../core/build.js'
import { deployableImages } from '../../core/config.js'
import type { Target } from '../../core/deploy.js'
import type { Project } from '../../core/project.js'

/** Pick images and options, preview the tags, then build & push. */
export class BuildScreen implements Screen {
  readonly title = 'Build & push'
  private readonly selected: Set<string>
  private tag = ''
  private ref: string
  private pushLatest: boolean
  private runChecks = false
  private deployAfter = false
  private dryRun = false
  private readonly menu = new Menu([])
  private plan?: BuildPlan
  private planError = ''
  private planning = false
  private planSeq = 0

  constructor(private readonly app: App, private readonly project: Project, private readonly backend?: Backend) {
    const { config } = project
    this.selected = new Set(config.images.filter((i) => i.isDefault).map((i) => i.key))
    this.ref = config.ref
    this.pushLatest = config.pushLatest
  }

  mount(): void {
    this.replan()
  }

  private replan(): void {
    const seq = ++this.planSeq
    this.planning = true
    this.app.invalidate()
    planBuild(this.project, { images: [...this.selected], tag: this.tag || undefined, ref: this.ref, pushLatest: this.pushLatest })
      .then((plan) => {
        if (seq !== this.planSeq) return
        this.plan = plan
        this.planError = ''
      }, (err: unknown) => {
        if (seq !== this.planSeq) return
        this.plan = undefined
        this.planError = err instanceof Error ? err.message.split('\n')[0] : String(err)
      })
      .finally(() => {
        if (seq !== this.planSeq) return
        this.planning = false
        this.app.invalidate()
      })
  }

  private items(): MenuItem[] {
    const { config } = this.project
    const box = (on: boolean) => (on ? c.success('◉') : c.faint('○'))
    const items: MenuItem[] = [{ heading: 'Images', label: '', action: () => {} }]
    items.push(...config.images.map((img) => ({
      label: img.key,
      icon: box(this.selected.has(img.key)),
      description: `${img.dockerfile}${img.isDefault ? '' : '  (opt-in)'}${img.versioned ? '' : `  → ${img.tags.join(', ')}`}`,
      action: () => {
        if (this.selected.has(img.key)) this.selected.delete(img.key)
        else this.selected.add(img.key)
        this.replan()
      },
    })))
    items.push(
      { heading: 'Options', label: '', action: () => {} },
      {
        label: 'Tag',
        icon: c.accent('✎'),
        shortcut: 't',
        description: this.tag ? `${this.tag}  (custom)` : `auto: ${config.versionFormat}`,
        action: () => this.app.push(new InputScreen(this.app, {
          title: 'Image tag',
          label: 'Tag for this release (empty = the configured format)',
          initial: this.tag,
          placeholder: this.plan?.tag ?? config.versionFormat,
          submitLabel: 'Use',
          validate: (v) => (v && !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(v) ? 'Letters, digits, _ . - only (max 128)' : undefined),
          submit: async (v) => { this.tag = v; this.replan() },
        })),
      },
      {
        label: 'Git ref',
        icon: c.accent('✎'),
        shortcut: 'g',
        description: this.ref,
        action: () => this.app.push(new InputScreen(this.app, {
          title: 'Git ref',
          label: 'Branch, tag or commit to build (its committed tree only)',
          initial: this.ref,
          submitLabel: 'Use',
          submit: async (v) => { this.ref = v || 'HEAD'; this.replan() },
        })),
      },
      {
        label: 'Move :latest',
        icon: box(this.pushLatest),
        shortcut: 'l',
        description: 'also tag the images as latest',
        action: () => { this.pushLatest = !this.pushLatest; this.replan() },
      },
    )
    if (config.checks.length) {
      items.push({
        label: 'Run checks',
        icon: box(this.runChecks),
        shortcut: 'k',
        description: config.checks.map((ch) => ch.name).join(', '),
        action: () => { this.runChecks = !this.runChecks },
      })
    }
    if (this.backend) {
      items.push({
        label: 'Then deploy',
        icon: box(this.deployAfter),
        shortcut: 'p',
        description: `deploy the new version${this.backend.kind === 'remote' ? ` on ${config.remote!.host}` : ' here'} once pushed`,
        action: () => { this.deployAfter = !this.deployAfter },
      })
    }
    items.push(
      { label: 'Dry run', icon: box(this.dryRun), shortcut: 'n', description: 'print the docker commands only', action: () => { this.dryRun = !this.dryRun } },
      {
        label: this.dryRun ? 'Show commands' : 'Start build',
        icon: c.brand('▶'),
        shortcut: 's',
        description: this.plan ? `${this.selected.size} image${this.selected.size === 1 ? '' : 's'} as ${this.plan.tag}` : '',
        disabled: !this.plan || this.planning,
        action: () => this.start(),
      },
    )
    return items
  }

  private start(): void {
    const plan = this.plan
    if (!plan) return
    const opts = {
      images: [...this.selected],
      tag: plan.tag, // freeze the previewed tag (a {date}/{time} format must not drift)
      ref: this.ref,
      pushLatest: this.pushLatest,
      runChecks: this.runChecks,
      dryRun: this.dryRun,
    }
    const backend = this.deployAfter && !this.dryRun ? this.backend : undefined
    const project = this.project
    const app = this.app
    runTask(app, {
      title: 'Building',
      heading: `${this.dryRun ? 'Dry run of' : 'Building'} ${plan.tag}`,
      cancellable: true,
      run: async (rep, signal) => {
        const result = await build(project, rep, { ...opts, signal })
        if (backend) {
          const targets = deployTargets(project, result.images.map((i) => i.key), result.tag)
          if (targets.length) {
            rep.step(`Deploying ${result.tag}`)
            await backend.deploy(targets, rep, signal)
          }
        }
        return result
      },
      onSuccess: (result) => {
        const lines = this.dryRun
          ? [c.success('✓ Dry run — nothing was built or pushed')]
          : [
              c.success(`✓ Published ${bold(result.tag)} in ${formatSeconds(result.seconds)}`),
              ...result.pushed.map((t) => c.muted(`   ${t}`)),
            ]
        const targets = deployTargets(project, result.images.map((i) => i.key), result.tag)
        const canDeployNow = !this.dryRun && !backend && this.backend && targets.length > 0
        if (backend) lines.push(c.success(`✓ Deployed ${result.tag}`))
        return {
          lines,
          buttons: [
            ...(canDeployNow ? [{
              label: `Deploy ${result.tag}`,
              tone: 'primary' as const,
              action: () => runTask(app, {
                title: 'Deploying',
                heading: `Deploying ${result.tag}`,
                run: (rep, signal) => this.backend!.deploy(targets, rep, signal),
                successText: `Deployed ${result.tag}`,
              }),
            }] : []),
            { label: 'Done', tone: canDeployNow ? 'default' : 'primary', action: () => app.popTo(1) },
          ],
        }
      },
    })
  }

  render(frame: Frame): void {
    this.menu.items = this.items()
    frame.blank()
    this.menu.render(frame, '  ', 22)
    frame.blank()
    frame.line(sectionTitle('Will push', frame.width))
    frame.blank()
    if (this.planning) frame.line(`  ${c.brandSoft(spinnerFrame(this.app.tick))} ${c.muted('Resolving…')}`)
    else if (this.planError) frame.line(`  ${c.danger(`✗ ${this.planError}`)}`)
    else if (this.plan) {
      frame.line(`  ${c.muted('commit')} ${c.text(this.plan.sha.slice(0, 8))} ${c.faint(`(${this.plan.ref})`)}`)
      for (const tags of Object.values(this.plan.tags)) for (const t of tags) frame.line(`  ${c.text(t)}`)
    }
  }

  onWheel(direction: 1 | -1): void {
    this.menu.items = this.items()
    this.menu.move(direction)
  }

  onKey(event: KeyEvent): boolean {
    this.menu.items = this.items()
    return this.menu.onKey(event)
  }

  hints(): Hint[] {
    return [
      { key: '↑↓', label: 'move' },
      { key: '⏎/space', label: 'toggle' },
      { key: 's', label: 'start', action: () => this.start() },
    ]
  }
}

function deployTargets(project: Project, keys: string[], tag: string): Target[] {
  return deployableImages(project.config).filter((i) => keys.includes(i.key)).map((image) => ({ image, tag }))
}
