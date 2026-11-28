/**
 * ANSI primitives for the interactive UI: colour (truecolor with a 256-colour
 * fallback), and width-aware measuring/truncating of strings that already carry
 * escape sequences. Kept dependency-free on purpose — see build_and_release.md.
 */

const ESC = '\x1b['
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g

type ColorDepth = 'none' | '256' | 'truecolor'

function detectColorDepth(): ColorDepth {
  const env = process.env
  if ('NO_COLOR' in env) return 'none'
  if (env.FORCE_COLOR === '0') return 'none'
  const colorterm = (env.COLORTERM ?? '').toLowerCase()
  if (colorterm.includes('truecolor') || colorterm.includes('24bit')) return 'truecolor'
  const program = env.TERM_PROGRAM ?? ''
  if (['iTerm.app', 'WezTerm', 'vscode', 'ghostty', 'WarpTerminal'].includes(program)) return 'truecolor'
  return '256'
}

export const colorDepth: ColorDepth = detectColorDepth()

export type RGB = readonly [number, number, number]

function rgbTo256([r, g, b]: RGB): number {
  if (r === g && g === b) {
    if (r < 8) return 16
    if (r > 248) return 231
    return Math.round(((r - 8) / 247) * 24) + 232
  }
  const q = (v: number) => Math.round((v / 255) * 5)
  return 16 + 36 * q(r) + 6 * q(g) + q(b)
}

export function fg(color: RGB, text: string): string {
  if (colorDepth === 'none') return text
  const code = colorDepth === 'truecolor'
    ? `38;2;${color[0]};${color[1]};${color[2]}`
    : `38;5;${rgbTo256(color)}`
  return `${ESC}${code}m${text}${ESC}39m`
}

export function bg(color: RGB, text: string): string {
  if (colorDepth === 'none') return text
  const code = colorDepth === 'truecolor'
    ? `48;2;${color[0]};${color[1]};${color[2]}`
    : `48;5;${rgbTo256(color)}`
  return `${ESC}${code}m${text}${ESC}49m`
}

export const bold = (text: string) => `${ESC}1m${text}${ESC}22m`
export const dim = (text: string) => `${ESC}2m${text}${ESC}22m`
export const italic = (text: string) => `${ESC}3m${text}${ESC}23m`
export const underline = (text: string) => `${ESC}4m${text}${ESC}24m`
export const inverse = (text: string) => `${ESC}7m${text}${ESC}27m`

export function lerp(a: RGB, b: RGB, t: number): RGB {
  const k = Math.min(1, Math.max(0, t))
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
  ]
}

/** Colour a plain string character by character along a multi-stop gradient. */
export function gradient(text: string, stops: readonly RGB[], offset = 0): string {
  const chars = [...text]
  const span = Math.max(1, chars.length - 1)
  return chars
    .map((ch, i) => {
      if (ch === ' ') return ch
      // `offset` shifts the gradient so it can be animated as a shimmer.
      let t = i / span + offset
      // Wrap only past the end, so the last character keeps the final colour.
      if (t > 1) t %= 1
      if (t < 0) t += 1
      const scaled = t * (stops.length - 1)
      const idx = Math.min(stops.length - 2, Math.floor(scaled))
      return fg(lerp(stops[idx], stops[idx + 1], scaled - idx), ch)
    })
    .join('')
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '')
}

function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  )
}

function charWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0
  if (cp >= 0x300 && cp <= 0x36f) return 0 // combining marks
  if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0 // ZWJ, variation selectors
  return isWide(cp) ? 2 : 1
}

export function visibleWidth(text: string): number {
  let width = 0
  for (const ch of stripAnsi(text)) width += charWidth(ch)
  return width
}

/**
 * Cut `text` to at most `max` visible columns, keeping escape sequences intact
 * and closing any open styling with a reset.
 */
export function truncate(text: string, max: number, ellipsis = '…'): string {
  if (max <= 0) return ''
  if (visibleWidth(text) <= max) return text
  const room = max - visibleWidth(ellipsis)
  let out = ''
  let width = 0
  let i = 0
  while (i < text.length) {
    ANSI_PATTERN.lastIndex = i
    const match = text[i] === '\x1b' ? ANSI_PATTERN.exec(text) : null
    if (match && match.index === i) {
      out += match[0]
      i += match[0].length
      continue
    }
    const ch = String.fromCodePoint(text.codePointAt(i) ?? 0)
    const w = charWidth(ch)
    if (width + w > room) break
    out += ch
    width += w
    i += ch.length
  }
  return `${out}${ESC}39;22;23;24m${ellipsis}`
}

/** Pad (or truncate) to exactly `width` visible columns. */
export function fit(text: string, width: number, align: 'left' | 'right' | 'center' = 'left'): string {
  const cut = truncate(text, width)
  const gap = Math.max(0, width - visibleWidth(cut))
  if (align === 'right') return ' '.repeat(gap) + cut
  if (align === 'center') {
    const left = Math.floor(gap / 2)
    return ' '.repeat(left) + cut + ' '.repeat(gap - left)
  }
  return cut + ' '.repeat(gap)
}

/** Word-wrap plain text to `width` columns. Escape sequences are stripped. */
export function wrap(text: string, width: number): string[] {
  const lines: string[] = []
  for (const paragraph of stripAnsi(text).split('\n')) {
    let line = ''
    for (const word of paragraph.split(/(\s+)/)) {
      if (visibleWidth(line + word) > width && line.trim() !== '') {
        lines.push(line.trimEnd())
        line = word.trimStart()
      } else {
        line += word
      }
      while (visibleWidth(line) > width) {
        lines.push(line.slice(0, width))
        line = line.slice(width)
      }
    }
    lines.push(line.trimEnd())
  }
  return lines
}

export const cursor = {
  hide: `${ESC}?25l`,
  show: `${ESC}?25h`,
  home: `${ESC}H`,
  to: (row: number, col: number) => `${ESC}${row};${col}H`,
}

export const screen = {
  enterAlt: `${ESC}?1049h`,
  leaveAlt: `${ESC}?1049l`,
  clear: `${ESC}2J`,
  clearLine: `${ESC}2K`,
  // Synchronized output (DEC 2026): terminals that support it paint a frame atomically.
  beginSync: `${ESC}?2026h`,
  endSync: `${ESC}?2026l`,
}

// 1000 = clicks, 1003 = any motion (hover), 1006 = SGR encoding (no 223-column limit).
export const mouse = {
  enable: `${ESC}?1000h${ESC}?1003h${ESC}?1006h`,
  disable: `${ESC}?1006l${ESC}?1003l${ESC}?1000l`,
}
