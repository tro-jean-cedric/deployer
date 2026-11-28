import { bold, wrap } from '../ansi.js'
import type { App, Frame, Hint, Screen } from '../app.js'
import type { KeyEvent } from '../input.js'
import { c, palette, spinnerFrame } from '../theme.js'
import { box, ButtonBar, describeError, Menu, TextInput } from '../widgets.js'

const panelWidth = (frame: Frame) => Math.min(72, frame.width - 4)

export interface ConfirmOptions {
  title: string
  message: string
  confirmLabel?: string
  danger?: boolean
  /** Runs after the dialog closes. */
  onConfirm: () => void
}

/** Yes/No dialog. `y`/`n` answer directly; arrows + Enter or a click work too. */
export class ConfirmScreen implements Screen {
  readonly title: string
  private readonly buttons: ButtonBar

  constructor(private readonly app: App, private readonly opts: ConfirmOptions) {
    this.title = opts.title
    this.buttons = new ButtonBar([
      { label: opts.confirmLabel ?? 'Confirm', tone: opts.danger ? 'danger' : 'primary', action: () => this.confirm() },
      { label: 'Cancel', action: () => this.app.pop() },
    ])
  }

  private confirm(): void {
    this.app.pop()
    this.opts.onConfirm()
  }

  render(frame: Frame): void {
    const width = panelWidth(frame)
    const lines = ['', ...wrap(this.opts.message, width - 4).map((l) => c.text(l)), '']
    const color = this.opts.danger ? palette.danger : palette.brand
    frame.blank(Math.max(1, Math.floor((frame.height - lines.length - 5) / 3)))
    for (const line of box(lines, width, bold(this.opts.title), color)) frame.line(`  ${line}`)
    frame.blank()
    this.buttons.render(frame, '    ')
  }

  onKey(event: KeyEvent): boolean {
    if (event.name === 'char' && event.char === 'y') {
      this.confirm()
      return true
    }
    if (event.name === 'char' && event.char === 'n') {
      this.app.pop()
      return true
    }
    return this.buttons.onKey(event)
  }

  hints(): Hint[] {
    return [
      { key: 'y', label: this.opts.confirmLabel?.toLowerCase() ?? 'yes', action: () => this.confirm() },
      { key: 'n', label: 'cancel', action: () => this.app.pop() },
      { key: '←→', label: 'choose' },
    ]
  }
}

export interface InputOptions {
  title: string
  label: string
  help?: string[]
  initial?: string
  placeholder?: string
  mask?: boolean
  submitLabel?: string
  /** Return an error message to keep the dialog open, or nothing on success. */
  validate?: (value: string) => string | undefined
  /** Runs with a spinner; a thrown error is shown inline. Closes the dialog on success. */
  submit: (value: string) => Promise<void>
}

export class InputScreen implements Screen {
  readonly title: string
  private readonly input: TextInput
  private busy = false
  private error = ''
  private readonly buttons: ButtonBar

  constructor(private readonly app: App, private readonly opts: InputOptions) {
    this.title = opts.title
    this.input = new TextInput(opts.initial ?? '', { mask: opts.mask, placeholder: opts.placeholder })
    this.buttons = new ButtonBar([
      { label: opts.submitLabel ?? 'Save', tone: 'primary', action: () => void this.submit() },
      { label: 'Cancel', action: () => this.app.pop() },
    ])
  }

  private async submit(): Promise<void> {
    if (this.busy) return
    const value = this.input.value.trim()
    const invalid = this.opts.validate?.(value)
    if (invalid) {
      this.error = invalid
      this.app.invalidate()
      return
    }
    this.busy = true
    this.error = ''
    this.app.invalidate()
    try {
      await this.opts.submit(value)
      // The user may have pressed esc while this was in flight.
      if (this.app.current === this) this.app.pop()
    } catch (err) {
      const info = describeError(err)
      this.error = info.detail ? `${info.title} — ${info.detail}` : info.title
    } finally {
      this.busy = false
      this.app.invalidate()
    }
  }

  animated(): boolean {
    return this.busy
  }

  capturesText(): boolean {
    return true
  }

  render(frame: Frame): void {
    const width = panelWidth(frame)
    const inner = width - 4
    const field = box([this.input.render(inner - 2, !this.busy)], inner, undefined, this.error ? palette.danger : palette.brand)
    const lines: string[] = ['', c.bold(c.text(this.opts.label)), '']
    for (const line of this.opts.help ?? []) lines.push(...wrap(line, inner).map((l) => c.muted(l)))
    if (this.opts.help?.length) lines.push('')
    lines.push(...field)
    lines.push(this.busy
      ? `${c.brandSoft(spinnerFrame(this.app.tick))} ${c.muted('Checking…')}`
      : this.error ? c.danger(`✗ ${this.error}`) : '')

    frame.blank(Math.max(1, Math.floor((frame.height - lines.length - 5) / 3)))
    for (const line of box(lines, width, bold(this.opts.title))) frame.line(`  ${line}`)
    frame.blank()
    this.buttons.render(frame, '    ', !this.busy)
  }

  onPaste(text: string): void {
    if (!this.busy) this.input.insert(text.trim())
  }

  onKey(event: KeyEvent): boolean {
    if (this.busy) return event.name !== 'escape'
    if (event.name === 'enter') {
      void this.submit()
      return true
    }
    if (event.name === 'tab') return this.buttons.onKey(event)
    return this.input.onKey(event)
  }

  hints(): Hint[] {
    return [
      { key: '⏎', label: this.opts.submitLabel?.toLowerCase() ?? 'save', action: () => void this.submit() },
      { key: 'ctrl+u', label: 'clear' },
    ]
  }
}

export interface Choice {
  label: string
  /** Pre-styled marker before the label (a status dot, an icon). */
  icon?: string
  description?: string
  shortcut?: string
  /** The current value: marked, and selected when the dialog opens. */
  current?: boolean
  disabled?: boolean
  value: string
}

export interface ChoiceOptions {
  title: string
  message?: string
  choices: Choice[]
  /** Runs after the dialog closes. */
  onChoose: (value: string) => void
}

/** Pick one value from a short list: arrows + Enter, a shortcut key, or a click. */
export class ChoiceScreen implements Screen {
  readonly title: string
  private readonly menu: Menu

  constructor(private readonly app: App, private readonly opts: ChoiceOptions) {
    this.title = opts.title
    this.menu = new Menu(opts.choices.map((choice) => ({
      label: choice.current ? `${choice.label} ✓` : choice.label,
      icon: choice.icon,
      description: choice.description,
      shortcut: choice.shortcut,
      disabled: choice.disabled,
      action: () => {
        this.app.pop()
        this.opts.onChoose(choice.value)
      },
    })))
    const current = opts.choices.findIndex((choice) => choice.current && !choice.disabled)
    this.menu.selected = current >= 0 ? current : Math.max(0, opts.choices.findIndex((choice) => !choice.disabled))
  }

  render(frame: Frame): void {
    const width = panelWidth(frame)
    const lines = ['', ...(this.opts.message ? wrap(this.opts.message, width - 4).map((l) => c.muted(l)) : []), '']
    frame.blank(Math.max(1, Math.floor((frame.height - this.opts.choices.length - lines.length - 4) / 3)))
    for (const line of box(lines, width, bold(this.opts.title), palette.brand)) frame.line(`  ${line}`)
    frame.blank()
    const longest = Math.max(...this.opts.choices.map((choice) => choice.label.length + (choice.icon ? 2 : 0) + (choice.current ? 2 : 0)))
    this.menu.render(frame, '    ', Math.min(Math.max(12, longest + 1), width - 8))
  }

  onWheel(direction: 1 | -1): void {
    this.menu.move(direction)
  }

  onKey(event: KeyEvent): boolean {
    return this.menu.onKey(event)
  }

  hints(): Hint[] {
    return [{ key: '↑↓', label: 'choose' }, { key: '⏎', label: 'select' }]
  }
}
