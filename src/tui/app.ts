import { cursor, fg, fit, gradient, mouse, screen as term, visibleWidth } from './ansi.js'
import { parseInput, type InputEvent, type KeyEvent } from './input.js'
import { brandGradient, c, palette, toneColor, type StatusTone } from './theme.js'

export interface HitHandlers {
  onClick?: () => void
  onHover?: () => void
}

interface Hit extends HitHandlers {
  y: number
  x0: number
  x1: number
}

/**
 * One screen's worth of output: fitted lines plus the clickable regions on
 * them. `offset` is the absolute terminal row of line 0, so hit rows are stored
 * in terminal coordinates and the mouse can be matched directly.
 */
export class Frame {
  readonly lines: string[] = []
  readonly hits: Hit[] = []

  constructor(
    readonly width: number,
    readonly height: number,
    private readonly offset = 0,
    private readonly sharedHits?: Hit[],
  ) {}

  /** Row index the next `line()` will write to. */
  get y(): number {
    return this.lines.length
  }

  get remaining(): number {
    return Math.max(0, this.height - this.lines.length)
  }

  line(text = '', hit?: HitHandlers): this {
    if (this.lines.length >= this.height) return this
    if (hit) this.hit(this.lines.length, 0, this.width, hit)
    this.lines.push(fit(text, this.width))
    return this
  }

  blank(count = 1): this {
    for (let i = 0; i < count; i++) this.line()
    return this
  }

  /** Register a clickable span on row `y` (frame-relative), columns [x0, x1). */
  hit(y: number, x0: number, x1: number, handlers: HitHandlers): void {
    const entry = { y: y + this.offset, x0, x1, ...handlers }
    ;(this.sharedHits ?? this.hits).push(entry)
  }

  /**
   * Write a row made of segments, each optionally clickable. Returns the column
   * where every segment started, for callers that need it.
   */
  segments(parts: Array<{ text: string } & HitHandlers>): this {
    if (this.lines.length >= this.height) return this
    let x = 0
    let out = ''
    for (const part of parts) {
      const w = visibleWidth(part.text)
      if (part.onClick || part.onHover) this.hit(this.lines.length, x, x + w, part)
      out += part.text
      x += w
    }
    this.lines.push(fit(out, this.width))
    return this
  }

  fill(): this {
    while (this.lines.length < this.height) this.lines.push(' '.repeat(this.width))
    return this
  }
}

export interface Hint {
  key: string
  label: string
  action?: () => void
}

export interface Screen {
  /** Breadcrumb label. */
  readonly title: string
  /** Hide the breadcrumb header (the home screen draws its own logo). */
  readonly fullBleed?: boolean
  mount?(): void
  unmount?(): void
  /** Called when the screen becomes the top of the stack again after a pop. */
  resume?(): void
  render(frame: Frame): void
  /** Return true when the key was consumed. */
  onKey?(event: KeyEvent): boolean
  onPaste?(text: string): void
  onWheel?(direction: 1 | -1): void
  hints?(): Hint[]
  /** True while the screen shows something that moves (spinners, timers). */
  animated?(): boolean
  /** True while the screen is taking free text, so letter shortcuts must not fire. */
  capturesText?(): boolean
  /**
   * Called on q / ctrl+c / esc-at-root. Return a message to refuse leaving
   * (a deploy is half-way through), or nothing to allow it.
   */
  blocksExit?(): string | undefined
  /** ctrl+c while blocked: e.g. cancel the running task. Return true when handled. */
  onInterrupt?(): boolean
}

interface Toast {
  message: string
  tone: StatusTone
  until: number
}

export interface AppContext {
  /** Shown on the right of the header (project name / directory). */
  location: () => string
  version: string
}

export class App {
  tick = 0
  private stack: Screen[] = []
  private prevLines: string[] = []
  private hits: Hit[] = []
  private hovered: Hit | null = null
  private toastState: Toast | null = null
  private renderQueued = false
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false
  private resolveExit: (() => void) | null = null
  private readonly out = process.stdout
  private readonly inp = process.stdin

  constructor(readonly ctx: AppContext) {}

  get width(): number {
    return this.out.columns || 80
  }

  get height(): number {
    return this.out.rows || 24
  }

  get current(): Screen | undefined {
    return this.stack[this.stack.length - 1]
  }

  get depth(): number {
    return this.stack.length
  }

  // ── navigation ────────────────────────────────────────────────────────────

  push(next: Screen): void {
    this.stack.push(next)
    next.mount?.()
    this.invalidate()
  }

  pop(): void {
    this.popTo(this.stack.length - 1)
  }

  /** Leave the current screen unless it is busy with something that must finish. */
  requestPop(): void {
    const blocked = this.current?.blocksExit?.()
    if (blocked) {
      this.toast(blocked, 'warning')
      return
    }
    this.pop()
  }

  /** Quit unless any screen on the stack is busy. */
  requestExit(): void {
    for (const s of this.stack) {
      const blocked = s.blocksExit?.()
      if (blocked) {
        this.toast(blocked, 'warning')
        return
      }
    }
    this.exit()
  }

  /** Pop until `depth` screens remain. */
  popTo(depth: number): void {
    if (this.stack.length <= Math.max(1, depth)) return
    while (this.stack.length > Math.max(1, depth)) this.stack.pop()?.unmount?.()
    this.current?.resume?.()
    this.invalidate()
  }

  replace(next: Screen): void {
    this.stack.pop()?.unmount?.()
    this.push(next)
  }

  toast(message: string, tone: StatusTone = 'info', ms = 3500): void {
    this.toastState = { message, tone, until: Date.now() + ms }
    this.invalidate()
  }

  invalidate(): void {
    if (this.renderQueued || !this.running) return
    this.renderQueued = true
    setImmediate(() => {
      this.renderQueued = false
      this.render()
    })
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────

  run(root: Screen): Promise<void> {
    this.running = true
    this.inp.setRawMode?.(true)
    this.inp.setEncoding('utf8')
    this.inp.resume()
    this.inp.on('data', this.onData)
    this.out.on('resize', this.onResize)
    process.on('exit', this.restoreTerminal)

    this.out.write(
      term.enterAlt + cursor.hide + term.clear + mouse.enable +
      '\x1b[?2004h' + // bracketed paste
      '\x1b[?7l', // no autowrap: a full-width last row must never scroll the screen
    )

    this.timer = setInterval(() => {
      this.tick++
      const toastExpired = this.toastState && Date.now() > this.toastState.until
      if (toastExpired) this.toastState = null
      if (toastExpired || this.current?.animated?.()) this.render()
    }, 80)

    this.push(root)
    this.render()

    return new Promise((resolve) => {
      this.resolveExit = resolve
    })
  }

  exit(): void {
    if (!this.running) return
    this.running = false
    while (this.stack.length) this.stack.pop()?.unmount?.()
    if (this.timer) clearInterval(this.timer)
    this.inp.off('data', this.onData)
    this.out.off('resize', this.onResize)
    this.restoreTerminal()
    process.off('exit', this.restoreTerminal)
    this.inp.setRawMode?.(false)
    this.inp.pause()
    this.resolveExit?.()
  }

  private restoreTerminal = (): void => {
    this.out.write(mouse.disable + '\x1b[?2004l' + '\x1b[?7h' + cursor.show + term.leaveAlt)
  }

  private onResize = (): void => {
    this.prevLines = []
    this.out.write(term.clear)
    this.render()
  }

  // ── input ─────────────────────────────────────────────────────────────────

  private onData = (data: string): void => {
    for (const event of parseInput(data)) {
      if (!this.running) return
      try {
        this.dispatch(event)
      } catch (err) {
        // A bug in one handler must not leave the terminal in raw mode on the alt screen.
        this.toast(err instanceof Error ? err.message : String(err), 'danger', 6000)
      }
    }
  }

  private dispatch(event: InputEvent): void {
    const screen = this.current
    if (!screen) return

    if (event.type === 'paste') {
      screen.onPaste?.(event.text)
      this.invalidate()
      return
    }

    if (event.type === 'mouse') {
      this.onMouse(event.action, event.x, event.y)
      return
    }

    if (event.ctrl && event.char === 'c') {
      if (screen.onInterrupt?.()) {
        this.invalidate()
        return
      }
      this.requestExit()
      return
    }

    if (screen.onKey?.(event)) {
      this.invalidate()
      return
    }

    const typing = screen.capturesText?.() ?? false
    if (event.name === 'escape' || (event.name === 'backspace' && !typing)) {
      this.requestPop()
      return
    }
    if (!typing && event.name === 'char' && event.char === 'q') {
      this.requestExit()
    }
  }

  private onMouse(action: 'press' | 'release' | 'move' | 'wheelup' | 'wheeldown', x: number, y: number): void {
    if (action === 'wheelup' || action === 'wheeldown') {
      this.current?.onWheel?.(action === 'wheelup' ? -1 : 1)
      this.invalidate()
      return
    }
    const hit = this.hits.find((h) => h.y === y && x >= h.x0 && x < h.x1) ?? null
    if (action === 'move') {
      if (hit !== this.hovered) {
        this.hovered = hit
        hit?.onHover?.()
        this.invalidate()
      }
      return
    }
    if (action === 'press' && hit?.onClick) {
      hit.onClick()
      this.invalidate()
    }
  }

  // ── rendering ─────────────────────────────────────────────────────────────

  private render(): void {
    if (!this.running) return
    const screen = this.current
    if (!screen) return

    const { width, height } = this
    const hits: Hit[] = []
    const lines: string[] = []

    if (!screen.fullBleed) lines.push(...this.renderHeader(width, hits))

    const footerHeight = 2
    const body = new Frame(width, Math.max(1, height - lines.length - footerHeight), lines.length, hits)
    screen.render(body)
    body.fill()
    lines.push(...body.lines)

    lines.push(...this.renderFooter(screen, width, height - 1, hits))

    this.hits = hits
    // Keep the hovered region pointing at this frame's hit, or hover highlight sticks.
    if (this.hovered) {
      const prev = this.hovered
      this.hovered = hits.find((h) => h.y === prev.y && h.x0 === prev.x0 && h.x1 === prev.x1) ?? null
    }

    let changes = ''
    for (let i = 0; i < height; i++) {
      const line = lines[i] ?? ''
      if (this.prevLines[i] === line) continue
      changes += cursor.to(i + 1, 1) + line + '\x1b[0m\x1b[K'
    }
    this.prevLines = lines.slice(0, height)
    if (changes) this.out.write(term.beginSync + changes + term.endSync)
  }

  private renderHeader(width: number, hits: Hit[]): string[] {
    const parts: Array<{ text: string; depth?: number }> = [
      { text: ' ' + gradient('▲ DEPLOYER', brandGradient), depth: 1 },
    ]
    this.stack.slice(1).forEach((s, i) => {
      parts.push({ text: c.faint('  ›  ') })
      const isLast = i === this.stack.length - 2
      parts.push({ text: isLast ? c.bold(c.text(s.title)) : c.muted(s.title), depth: i + 2 })
    })

    let x = 0
    let left = ''
    for (const part of parts) {
      const w = visibleWidth(part.text)
      if (part.depth !== undefined && part.depth < this.stack.length) {
        const depth = part.depth
        hits.push({ y: 0, x0: x, x1: x + w, onClick: () => this.popTo(depth) })
      }
      left += part.text
      x += w
    }

    const right = c.faint(this.ctx.location()) + ' '
    const gap = width - visibleWidth(left) - visibleWidth(right)
    const header = gap > 2 ? left + ' '.repeat(gap) + right : left
    return [fit(header, width), c.border('─'.repeat(width))]
  }

  private renderFooter(screen: Screen, width: number, y: number, hits: Hit[]): string[] {
    const hints: Hint[] = [...(screen.hints?.() ?? [])]
    if (this.stack.length > 1) hints.push({ key: 'esc', label: 'back', action: () => this.requestPop() })
    hints.push({ key: 'q', label: 'quit', action: () => this.requestExit() })

    let right = c.faint(`v${this.ctx.version} `)
    if (this.toastState) {
      right = fg(toneColor(this.toastState.tone), `● ${this.toastState.message}`) + ' '
    }
    // A toast must stay readable: drop hints from the end until it fits (esc / q stay).
    const hintWidth = (h: Hint) => visibleWidth(`${h.key} ${h.label}`) + 3
    if (this.toastState) {
      const room = width - visibleWidth(right) - 2
      while (hints.length > 2 && hints.reduce((sum, h) => sum + hintWidth(h), 1) > room) {
        hints.splice(hints.length - 3, 1)
      }
    }

    let x = 1
    let left = ' '
    for (const hint of hints) {
      const text = `${c.accent(hint.key)} ${c.muted(hint.label)}`
      const w = visibleWidth(text)
      if (hint.action) hits.push({ y, x0: x, x1: x + w, onClick: hint.action })
      left += text + '   '
      x += w + 3
    }
    const gap = width - visibleWidth(left) - visibleWidth(right)
    const footer = gap >= 1 ? left + ' '.repeat(gap) + right : left
    return [fg(palette.border, '─'.repeat(width)), fit(footer, width)]
  }
}
