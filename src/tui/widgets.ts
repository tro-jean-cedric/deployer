import { bg, bold, fg, fit, inverse, truncate, visibleWidth, wrap } from './ansi.js'
import type { App, Frame, Hint } from './app.js'
import type { KeyEvent } from './input.js'
import { c, palette, spinnerFrame } from './theme.js'

const INDENT = '  '

// ── async data ──────────────────────────────────────────────────────────────

export class Resource<T> {
  state: 'loading' | 'ready' | 'error' = 'loading'
  data: T | undefined
  error: unknown
  /** True while a background refresh runs over already-shown data. */
  refreshing = false
  private seq = 0

  constructor(
    private readonly app: App,
    private readonly loader: () => Promise<T>,
  ) {}

  async load(options: { silent?: boolean } = {}): Promise<void> {
    const seq = ++this.seq
    if (options.silent && this.state === 'ready') this.refreshing = true
    else this.state = 'loading'
    this.app.invalidate()
    try {
      const data = await this.loader()
      if (seq !== this.seq) return
      this.data = data
      this.state = 'ready'
    } catch (err) {
      if (seq !== this.seq) return
      this.error = err
      this.state = 'error'
    } finally {
      if (seq === this.seq) this.refreshing = false
      this.app.invalidate()
    }
  }

  /** Discard any in-flight load so its result is ignored. */
  cancel(): void {
    this.seq++
  }
}

export function describeError(err: unknown): { title: string; detail: string; auth: boolean } {
  if (err instanceof Error) {
    const [first, ...rest] = err.message.split('\n')
    return { title: first || 'Something went wrong', detail: rest.join(' ').trim(), auth: false }
  }
  return { title: 'Something went wrong', detail: String(err), auth: false }
}

export interface Recovery {
  retry: () => void
  signIn?: () => void
}

/** Keys for a screen showing a failed resource: `r` retries, `s` signs in. */
export function recoveryKey(event: KeyEvent, resource: Resource<unknown>, actions: Recovery): boolean {
  if (resource.state !== 'error' || event.name !== 'char' || event.ctrl) return false
  if (event.char === 'r') {
    actions.retry()
    return true
  }
  if (event.char === 's' && actions.signIn && describeError(resource.error).auth) {
    actions.signIn()
    return true
  }
  return false
}

/** Footer hints for a failed resource, or null when it has not failed. */
export function recoveryHints(resource: Resource<unknown>, actions: Recovery): Hint[] | null {
  if (resource.state !== 'error') return null
  const hints: Hint[] = [{ key: 'r', label: 'retry', action: actions.retry }]
  if (actions.signIn && describeError(resource.error).auth) hints.unshift({ key: 's', label: 'sign in', action: actions.signIn })
  return hints
}

/**
 * Draw the loading or error state of a resource. Returns true only when the
 * data is ready and the caller should render it.
 */
export function renderResource(
  frame: Frame,
  resource: Resource<unknown>,
  app: App,
  label: string,
  actions: Recovery,
): boolean {
  if (resource.state === 'ready') return true
  if (resource.state === 'loading') {
    frame.blank()
    frame.line(`${INDENT}${c.brandSoft(spinnerFrame(app.tick))} ${c.muted(label)}`)
    return false
  }
  const info = describeError(resource.error)
  frame.blank()
  frame.line(`${INDENT}${c.danger('✗')} ${bold(c.danger(info.title))}`)
  for (const line of wrap(info.detail, Math.max(20, frame.width - 6))) {
    if (line) frame.line(`${INDENT}  ${c.muted(line)}`)
  }
  frame.blank()
  const buttons = new ButtonBar([
    ...(info.auth && actions.signIn ? [{ label: 'Sign in', action: actions.signIn }] : []),
    { label: 'Retry', action: actions.retry },
    { label: 'Back', action: () => app.pop() },
  ])
  buttons.render(frame, INDENT, false)
  return false
}

// ── list ────────────────────────────────────────────────────────────────────

export interface Column<T> {
  header: string
  /** Fixed width, or 'flex' to take the remaining space (one column). */
  width: number | 'flex'
  render: (item: T, tick: number) => string
  align?: 'left' | 'right'
}

export interface ListOptions<T> {
  columns: Column<T>[]
  onSelect: (item: T) => void
  /** Text the `/` filter matches against. */
  searchText: (item: T) => string
  emptyText?: string
  /** Called when the selection reaches the last item (infinite scroll). */
  onReachEnd?: () => void
}

export class ListView<T> {
  items: T[] = []
  selected = 0
  private offset = 0
  filter = ''
  filtering = false
  private lastViewport = 10

  constructor(private readonly opts: ListOptions<T>) {}

  setItems(items: T[]): void {
    const current = this.current
    this.items = items
    // Keep the cursor on the same item across refreshes.
    const index = current ? this.visible.indexOf(current) : -1
    this.selected = index >= 0 ? index : Math.min(this.selected, Math.max(0, this.visible.length - 1))
  }

  get visible(): T[] {
    if (!this.filter) return this.items
    const needle = this.filter.toLowerCase()
    return this.items.filter((item) => this.opts.searchText(item).toLowerCase().includes(needle))
  }

  get current(): T | undefined {
    return this.visible[this.selected]
  }

  move(delta: number): void {
    const count = this.visible.length
    if (count === 0) return
    this.selected = Math.min(count - 1, Math.max(0, this.selected + delta))
    if (this.selected === count - 1) this.opts.onReachEnd?.()
  }

  onWheel(direction: 1 | -1): void {
    this.move(direction * 3)
  }

  onKey(event: KeyEvent): boolean {
    if (this.filtering) {
      if (event.name === 'escape') {
        this.filtering = false
        this.filter = ''
        this.selected = 0
        return true
      }
      if (event.name === 'enter') {
        this.filtering = false
        return true
      }
      if (event.name === 'backspace') {
        this.filter = this.filter.slice(0, -1)
        this.selected = 0
        return true
      }
      if ((event.name === 'char' || event.name === 'space') && event.char && !event.ctrl) {
        this.filter += event.char
        this.selected = 0
        return true
      }
    }

    switch (event.name) {
      case 'up': this.move(-1); return true
      case 'down': this.move(1); return true
      case 'pageup': this.move(-this.lastViewport); return true
      case 'pagedown': this.move(this.lastViewport); return true
      case 'home': this.move(-Infinity); return true
      case 'end': this.move(Infinity); return true
      case 'enter': {
        const item = this.current
        if (item !== undefined) this.opts.onSelect(item)
        return true
      }
      case 'escape':
        if (this.filter) {
          this.filter = ''
          this.selected = 0
          return true
        }
        return false
      case 'char':
        if (event.ctrl && event.char === 'p') { this.move(-1); return true }
        if (event.ctrl && event.char === 'n') { this.move(1); return true }
        if (event.char === 'k') { this.move(-1); return true }
        if (event.char === 'j') { this.move(1); return true }
        if (event.char === '/') {
          this.filtering = true
          return true
        }
        return false
      default:
        return false
    }
  }

  render(frame: Frame, height = frame.remaining, tick = 0): void {
    const { columns } = this.opts
    const visible = this.visible
    const width = frame.width - INDENT.length - 2 // pointer column
    const fixed = columns.reduce((sum, col) => sum + (col.width === 'flex' ? 0 : col.width), 0)
    const gaps = (columns.length - 1) * 2
    const flex = Math.max(8, width - fixed - gaps)
    const widths = columns.map((col) => (col.width === 'flex' ? flex : col.width))

    const row = (cells: string[]) =>
      cells.map((cell, i) => fit(cell, widths[i], columns[i].align ?? 'left')).join('  ')

    const showFilter = this.filtering || this.filter !== ''
    if (showFilter) {
      const caret = this.filtering ? inverse(' ') : ''
      frame.line(`${INDENT}${c.accent('/')} ${c.text(this.filter)}${caret}  ${c.faint(`${visible.length} of ${this.items.length}`)}`)
    }
    frame.line(`${INDENT}  ${c.faint(bold(row(columns.map((col) => col.header))))}`)

    const viewport = Math.max(1, height - (showFilter ? 1 : 0) - 2)
    this.lastViewport = viewport

    if (visible.length === 0) {
      frame.line(`${INDENT}  ${c.muted(this.filter ? `No matches for “${this.filter}”` : this.opts.emptyText ?? 'Nothing here yet.')}`)
      return
    }

    this.selected = Math.min(this.selected, visible.length - 1)
    if (this.selected < this.offset) this.offset = this.selected
    if (this.selected >= this.offset + viewport) this.offset = this.selected - viewport + 1
    this.offset = Math.max(0, Math.min(this.offset, Math.max(0, visible.length - viewport)))

    const slice = visible.slice(this.offset, this.offset + viewport)
    slice.forEach((item, i) => {
      const index = this.offset + i
      const isSelected = index === this.selected
      const text = row(columns.map((col) => col.render(item, tick)))
      const pointer = isSelected ? c.brand('❯ ') : '  '
      const line = isSelected
        ? `${INDENT}${pointer}${bg(palette.selection, fit(text, frame.width - INDENT.length - 2))}`
        : `${INDENT}${pointer}${text}`
      frame.line(line, {
        onHover: () => { this.selected = index },
        onClick: () => {
          this.selected = index
          this.opts.onSelect(item)
        },
      })
    })

    const above = this.offset
    const below = visible.length - this.offset - slice.length
    if (above > 0 || below > 0) {
      const parts = [above > 0 ? `↑ ${above} more` : '', below > 0 ? `↓ ${below} more` : ''].filter(Boolean)
      frame.line(`${INDENT}  ${c.faint(parts.join('   '))}`)
    }
  }
}

// ── menu (single-column list with descriptions) ─────────────────────────────

export interface MenuItem {
  /** A non-selectable section heading (label is ignored). */
  heading?: string
  label: string
  description?: string
  icon?: string
  shortcut?: string
  disabled?: boolean
  action: () => void
}

export class Menu {
  selected = 0
  /** Called when the pointer hovers an item, so a parent can move focus here. */
  onFocus?: () => void

  constructor(public items: MenuItem[]) {}

  move(delta: number): void {
    const n = this.items.length
    if (n === 0) return
    let next = this.selected
    for (let step = 0; step < n; step++) {
      next = (next + Math.sign(delta) + n) % n
      if (!this.items[next].disabled && !this.items[next].heading) break
    }
    this.selected = next
  }

  onKey(event: KeyEvent): boolean {
    if (event.name === 'up' || (event.name === 'tab' && event.shift) || (event.name === 'char' && event.char === 'k')) {
      this.move(-1)
      return true
    }
    if (event.name === 'down' || event.name === 'tab' || (event.name === 'char' && event.char === 'j')) {
      this.move(1)
      return true
    }
    if (event.name === 'enter' || event.name === 'space') {
      const item = this.items[this.selected]
      if (item && !item.disabled && !item.heading) item.action()
      return true
    }
    if (event.name === 'char' && event.char && !event.ctrl) {
      const index = this.items.findIndex((item) => item.shortcut === event.char && !item.disabled && !item.heading)
      if (index >= 0) {
        this.selected = index
        this.items[index].action()
        return true
      }
    }
    return false
  }

  render(frame: Frame, indent = INDENT, labelWidth = 18, active = true): void {
    // Never leave the cursor on a heading or a disabled row.
    const here = this.items[this.selected]
    if (here && (here.heading || here.disabled)) this.move(1)
    this.items.forEach((item, index) => {
      if (item.heading) {
        if (index > 0) frame.blank()
        frame.line(sectionTitle(item.heading, frame.width))
        frame.blank()
        return
      }
      const isSelected = active && index === this.selected
      const shortcut = item.shortcut ? c.faint(`${item.shortcut} `) : '  '
      const icon = item.icon ? `${item.icon} ` : ''
      const labelText = fit(`${icon}${item.label}`, labelWidth)
      const label = item.disabled ? c.faint(labelText) : isSelected ? bold(c.text(labelText)) : c.text(labelText)
      const description = item.description ? (isSelected ? c.muted(item.description) : c.faint(item.description)) : ''
      const content = `${shortcut}${label}  ${description}`
      const pointer = isSelected ? c.brand('❯ ') : '  '
      const body = isSelected
        ? bg(palette.selection, fit(` ${content}`, frame.width - visibleWidth(indent) - 4))
        : ` ${content}`
      frame.line(`${indent}${pointer}${body}`, {
        onHover: () => {
          if (item.disabled) return
          this.selected = index
          this.onFocus?.()
        },
        onClick: () => {
          if (item.disabled) return
          this.selected = index
          item.action()
        },
      })
    })
  }
}

// ── buttons ─────────────────────────────────────────────────────────────────

export interface Button {
  label: string
  action: () => void
  tone?: 'primary' | 'danger' | 'default'
}

export class ButtonBar {
  focused = 0

  constructor(public buttons: Button[]) {}

  onKey(event: KeyEvent): boolean {
    const n = this.buttons.length
    if (n === 0) return false
    if (event.name === 'left' || (event.name === 'tab' && event.shift) || (event.name === 'char' && event.char === 'h')) {
      this.focused = (this.focused - 1 + n) % n
      return true
    }
    if (event.name === 'right' || event.name === 'tab' || (event.name === 'char' && event.char === 'l')) {
      this.focused = (this.focused + 1) % n
      return true
    }
    if (event.name === 'enter' || event.name === 'space') {
      this.buttons[this.focused]?.action()
      return true
    }
    return false
  }

  render(frame: Frame, indent = INDENT, active = true): void {
    const parts: Array<{ text: string; onClick?: () => void; onHover?: () => void }> = [{ text: indent }]
    this.buttons.forEach((button, index) => {
      const focused = active && index === this.focused
      const color = button.tone === 'danger' ? palette.danger : button.tone === 'primary' ? palette.brand : palette.border
      const label = ` ${button.label} `
      const text = focused
        ? bg(color, bold(fg([255, 255, 255], label)))
        : fg(button.tone === 'danger' ? palette.danger : button.tone === 'primary' ? palette.brandSoft : palette.muted, `[${button.label}]`)
      parts.push({
        text,
        onHover: () => { this.focused = index },
        onClick: () => {
          this.focused = index
          button.action()
        },
      })
      parts.push({ text: '  ' })
    })
    frame.segments(parts)
  }
}

// ── text input ──────────────────────────────────────────────────────────────

export class TextInput {
  value: string
  private cursorPos: number

  constructor(initial = '', readonly options: { mask?: boolean; placeholder?: string } = {}) {
    this.value = initial
    this.cursorPos = initial.length
  }

  insert(text: string): void {
    const clean = text.replace(/[\r\n\t]/g, '')
    this.value = this.value.slice(0, this.cursorPos) + clean + this.value.slice(this.cursorPos)
    this.cursorPos += clean.length
  }

  onKey(event: KeyEvent): boolean {
    switch (event.name) {
      case 'left': this.cursorPos = Math.max(0, this.cursorPos - 1); return true
      case 'right': this.cursorPos = Math.min(this.value.length, this.cursorPos + 1); return true
      case 'home': this.cursorPos = 0; return true
      case 'end': this.cursorPos = this.value.length; return true
      case 'backspace':
        if (this.cursorPos > 0) {
          this.value = this.value.slice(0, this.cursorPos - 1) + this.value.slice(this.cursorPos)
          this.cursorPos--
        }
        return true
      case 'delete':
        this.value = this.value.slice(0, this.cursorPos) + this.value.slice(this.cursorPos + 1)
        return true
      case 'space':
        this.insert(' ')
        return true
      case 'char':
        if (event.ctrl) {
          if (event.char === 'u') { this.value = ''; this.cursorPos = 0; return true }
          if (event.char === 'a') { this.cursorPos = 0; return true }
          if (event.char === 'e') { this.cursorPos = this.value.length; return true }
          return false
        }
        if (event.char) this.insert(event.char)
        return true
      default:
        return false
    }
  }

  render(width: number, focused = true): string {
    const shown = this.options.mask ? '•'.repeat(this.value.length) : this.value
    if (!shown && this.options.placeholder) {
      return (focused ? inverse(' ') : '') + c.faint(this.options.placeholder)
    }
    // Scroll horizontally so the cursor stays visible.
    const start = Math.max(0, this.cursorPos - width + 2)
    const view = shown.slice(start, start + width - 1)
    const at = this.cursorPos - start
    if (!focused) return c.text(view)
    const before = view.slice(0, at)
    const under = view[at] ?? ' '
    const after = view.slice(at + 1)
    return c.text(before) + inverse(under) + c.text(after)
  }
}

// ── layout helpers ──────────────────────────────────────────────────────────

/** A rounded box. `lines` are pre-styled; they are fitted to the inner width. */
export function box(lines: string[], width: number, title?: string, color = palette.border): string[] {
  const inner = Math.max(4, width - 4)
  const border = (s: string) => fg(color, s)
  let top = '╭' + '─'.repeat(width - 2) + '╮'
  if (title) {
    const label = ` ${truncate(title, width - 6)} `
    top = border('╭─') + label + border('─'.repeat(Math.max(0, width - 3 - visibleWidth(label))) + '╮')
  } else {
    top = border(top)
  }
  return [
    top,
    ...lines.map((line) => `${border('│')} ${fit(line, inner)} ${border('│')}`),
    border('╰' + '─'.repeat(width - 2) + '╯'),
  ]
}

/** Aligned `key  value` rows. */
export function keyValues(pairs: Array<[string, string]>, keyWidth = 12): string[] {
  return pairs.map(([k, v]) => `${c.muted(fit(k, keyWidth))} ${v}`)
}

export function sectionTitle(text: string, width: number): string {
  const label = ` ${text} `
  return `${INDENT}${c.bold(c.text(text))} ${c.border('─'.repeat(Math.max(0, width - visibleWidth(label) - INDENT.length - 1)))}`
}
