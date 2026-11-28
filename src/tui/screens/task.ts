import { bold, stripAnsi, wrap } from '../ansi.js'
import type { App, Frame, Hint, Screen } from '../app.js'
import type { KeyEvent } from '../input.js'
import { c, formatClock, spinnerFrame } from '../theme.js'
import { ButtonBar, type Button } from '../widgets.js'
import { CancelledError } from '../../util/errors.js'
import type { Reporter } from '../../util/reporter.js'

interface Step {
  text: string
  state: 'running' | 'done' | 'failed'
  started: number
  ended?: number
}

interface LogLine {
  kind: 'step' | 'info' | 'warn' | 'success' | 'output' | 'error'
  text: string
}

export interface Outcome {
  lines: string[]
  buttons: Button[]
}

export interface TaskOptions<T> {
  title: string
  heading: string
  /** ctrl+c / the Cancel button aborts the signal. A deploy is not cancellable. */
  cancellable?: boolean
  run: (reporter: Reporter, signal: AbortSignal) => Promise<T>
  onSuccess: (result: T, screen: TaskScreen<T>) => Outcome
  onFailure?: (err: unknown, screen: TaskScreen<T>) => Outcome
}

const MAX_LOG = 5000

/** Runs one long task with a live step list and its output log. */
export class TaskScreen<T> implements Screen {
  readonly title: string
  private state: 'running' | 'success' | 'failed' | 'cancelled' = 'running'
  private readonly steps: Step[] = []
  private readonly log: LogLine[] = []
  private scroll = 0 // lines up from the bottom; 0 = follow
  private readonly started = Date.now()
  private ended?: number
  private outcome?: Outcome
  private buttons = new ButtonBar([])
  private readonly controller = new AbortController()

  constructor(private readonly app: App, private readonly opts: TaskOptions<T>) {
    this.title = opts.title
  }

  mount(): void {
    void this.start()
  }

  private reporter(): Reporter {
    const push = (kind: LogLine['kind'], text: string) => {
      this.log.push({ kind, text: stripAnsi(text) })
      if (this.log.length > MAX_LOG) this.log.splice(0, this.log.length - MAX_LOG)
      this.app.invalidate()
    }
    return {
      step: (m) => {
        const now = Date.now()
        const prev = this.steps[this.steps.length - 1]
        if (prev?.state === 'running') { prev.state = 'done'; prev.ended = now }
        this.steps.push({ text: m, state: 'running', started: now })
        push('step', m)
      },
      info: (m) => push('info', m),
      warn: (m) => push('warn', m),
      success: (m) => push('success', m),
      output: (l) => push('output', l),
      fail: () => {
        const last = this.steps[this.steps.length - 1]
        if (last?.state === 'running') { last.state = 'failed'; last.ended = Date.now() }
        this.app.invalidate()
      },
    }
  }

  private async start(): Promise<void> {
    try {
      const result = await this.opts.run(this.reporter(), this.controller.signal)
      this.finishSteps('done')
      this.state = 'success'
      this.outcome = this.opts.onSuccess(result, this)
    } catch (err) {
      const cancelled = err instanceof CancelledError || this.controller.signal.aborted
      this.finishSteps('failed')
      this.state = cancelled ? 'cancelled' : 'failed'
      const message = err instanceof Error ? err.message : String(err)
      this.outcome = this.opts.onFailure?.(err, this) ?? {
        lines: cancelled ? [c.warning('Cancelled.')] : message.split('\n').map((l, i) => (i === 0 ? c.danger(`✗ ${l}`) : c.muted(`  ${l}`))),
        buttons: [{ label: 'Back', action: () => this.app.pop() }],
      }
    } finally {
      this.ended = Date.now()
      this.buttons = new ButtonBar(this.outcome?.buttons ?? [])
      this.app.invalidate()
    }
  }

  private finishSteps(final: 'done' | 'failed'): void {
    const last = this.steps[this.steps.length - 1]
    // When a step already failed (and the task recovered, e.g. rolled back), the
    // steps after it did their job: do not blame the last one.
    const alreadyFailed = this.steps.some((s) => s.state === 'failed')
    if (last?.state === 'running') { last.state = alreadyFailed ? 'done' : final; last.ended = Date.now() }
  }

  get running(): boolean {
    return this.state === 'running'
  }

  private cancel(): void {
    if (this.running && this.opts.cancellable) {
      this.controller.abort()
      this.app.toast('Cancelling…', 'warning')
    }
  }

  animated(): boolean {
    return this.running
  }

  blocksExit(): string | undefined {
    if (!this.running) return undefined
    return this.opts.cancellable ? 'Still running — ctrl+c cancels it' : 'Deploy in progress — wait for it to finish'
  }

  onInterrupt(): boolean {
    if (!this.running) return false
    if (this.opts.cancellable) this.cancel()
    else this.app.toast('A deploy cannot be interrupted half-way — wait for it to finish', 'warning')
    return true
  }

  render(frame: Frame): void {
    const elapsed = formatClock((this.ended ?? Date.now()) - this.started)
    const badge = {
      running: c.brandSoft(spinnerFrame(this.app.tick)),
      success: c.success('✓'),
      failed: c.danger('✗'),
      cancelled: c.warning('■'),
    }[this.state]
    frame.blank()
    frame.line(`  ${badge} ${bold(c.text(this.opts.heading))}  ${c.faint(elapsed)}`)
    frame.blank()

    // Steps: keep the tail visible when there are many.
    const maxSteps = Math.max(3, Math.min(10, Math.floor(frame.height / 3)))
    const shown = this.steps.slice(-maxSteps)
    if (this.steps.length > shown.length) frame.line(c.faint(`    … ${this.steps.length - shown.length} earlier steps`))
    for (const step of shown) {
      const icon = step.state === 'running' ? c.brandSoft(spinnerFrame(this.app.tick)) : step.state === 'done' ? c.success('✓') : c.danger('✗')
      const time = formatClock((step.ended ?? Date.now()) - step.started)
      const text = step.state === 'running' ? c.text(step.text) : c.muted(step.text)
      frame.line(`    ${icon} ${text}  ${c.faint(time)}`)
    }
    frame.blank()

    const outcomeLines = this.outcome ? this.outcome.lines.length + 3 : 0
    const logHeight = Math.max(3, frame.remaining - outcomeLines - 1)
    const label = this.scroll > 0 ? ` Output · ↑ scrolled ${this.scroll} ` : ' Output '
    frame.line(`  ${c.border('─')}${c.faint(label)}${c.border('─'.repeat(Math.max(0, frame.width - label.length - 5)))}`)
    const width = frame.width - 6
    const rendered: string[] = []
    for (const entry of this.log) {
      for (const piece of wrap(entry.text, width)) rendered.push(this.styleLine(entry.kind, piece))
    }
    const maxScroll = Math.max(0, rendered.length - logHeight)
    this.scroll = Math.min(this.scroll, maxScroll)
    const end = rendered.length - this.scroll
    const view = rendered.slice(Math.max(0, end - logHeight), end)
    for (const line of view) frame.line(`    ${line}`)
    for (let i = view.length; i < logHeight; i++) frame.line()

    if (this.outcome) {
      frame.blank()
      for (const line of this.outcome.lines) frame.line(`  ${line}`)
      frame.blank()
      this.buttons.render(frame, '  ')
    }
  }

  private styleLine(kind: LogLine['kind'], text: string): string {
    switch (kind) {
      case 'step': return c.accent(`==> ${text}`)
      case 'warn': return c.warning(`!! ${text}`)
      case 'success': return c.success(`✓ ${text}`)
      case 'error': return c.danger(`✗ ${text}`)
      case 'info': return c.text(text)
      default: return c.faint(text)
    }
  }

  onWheel(direction: 1 | -1): void {
    this.scroll = Math.max(0, this.scroll - direction * 3)
  }

  onKey(event: KeyEvent): boolean {
    switch (event.name) {
      case 'up': this.scroll++; return true
      case 'down': this.scroll = Math.max(0, this.scroll - 1); return true
      case 'pageup': this.scroll += 10; return true
      case 'pagedown': this.scroll = Math.max(0, this.scroll - 10); return true
      case 'end': this.scroll = 0; return true
      case 'home': this.scroll = Number.MAX_SAFE_INTEGER; return true
    }
    if (this.running) {
      if (event.name === 'char' && event.char === 'c' && !event.ctrl && this.opts.cancellable) {
        this.cancel()
        return true
      }
      return false
    }
    return this.buttons.onKey(event)
  }

  hints(): Hint[] {
    const hints: Hint[] = [{ key: '↑↓', label: 'scroll output' }]
    if (this.running && this.opts.cancellable) hints.push({ key: 'c', label: 'cancel', action: () => this.cancel() })
    if (!this.running) hints.push({ key: '←→ ⏎', label: 'choose' })
    return hints
  }
}
