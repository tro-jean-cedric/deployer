import { bold, dim, fg, type RGB } from './ansi.js'

export const palette = {
  brand: [16, 185, 129] as RGB,
  brandSoft: [110, 231, 183] as RGB,
  accent: [56, 189, 248] as RGB,
  text: [229, 231, 235] as RGB,
  muted: [148, 163, 184] as RGB,
  faint: [100, 116, 139] as RGB,
  border: [71, 85, 105] as RGB,
  selection: [6, 78, 59] as RGB,
  hover: [30, 41, 59] as RGB,
  success: [74, 222, 128] as RGB,
  warning: [250, 204, 21] as RGB,
  danger: [248, 113, 113] as RGB,
  info: [96, 165, 250] as RGB,
}

/** Gradient used by the logo and accents: lime → emerald → cyan → blue. */
export const brandGradient: readonly RGB[] = [
  [163, 230, 53],
  [52, 211, 153],
  [16, 185, 129],
  [34, 211, 238],
  [59, 130, 246],
]

export const c = {
  brand: (t: string) => fg(palette.brand, t),
  brandSoft: (t: string) => fg(palette.brandSoft, t),
  accent: (t: string) => fg(palette.accent, t),
  text: (t: string) => fg(palette.text, t),
  muted: (t: string) => fg(palette.muted, t),
  faint: (t: string) => fg(palette.faint, t),
  border: (t: string) => fg(palette.border, t),
  success: (t: string) => fg(palette.success, t),
  warning: (t: string) => fg(palette.warning, t),
  danger: (t: string) => fg(palette.danger, t),
  info: (t: string) => fg(palette.info, t),
  bold,
  dim,
}

export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

export function spinnerFrame(tick: number): string {
  return SPINNER_FRAMES[tick % SPINNER_FRAMES.length]
}

export type StatusTone = 'success' | 'danger' | 'warning' | 'info' | 'muted'

const STATUS_TONES: Record<string, StatusTone> = {
  passed: 'success', success: 'success', ok: 'success', up: 'success', healthy: 'success',
  active: 'success', enabled: 'success', completed: 'success',
  failed: 'danger', error: 'danger', down: 'danger', unhealthy: 'danger', blocked: 'danger',
  timeout: 'danger',
  running: 'info', queued: 'info', pending: 'info', in_progress: 'info',
  paused: 'warning', degraded: 'warning', cancelled: 'warning', canceled: 'warning',
  disabled: 'muted', inactive: 'muted', idle: 'muted',
}

export const ACTIVE_STATUSES = new Set(['running', 'queued', 'pending', 'in_progress'])
export const TERMINAL_STATUSES = new Set(['passed', 'failed', 'error', 'blocked', 'cancelled', 'canceled', 'timeout'])

export function statusTone(status: unknown): StatusTone {
  return STATUS_TONES[String(status ?? '').toLowerCase()] ?? 'muted'
}

export function toneColor(tone: StatusTone): RGB {
  switch (tone) {
    case 'success': return palette.success
    case 'danger': return palette.danger
    case 'warning': return palette.warning
    case 'info': return palette.info
    default: return palette.muted
  }
}

/** `● passed` — coloured dot + label; active states get a spinner instead of a dot. */
export function statusBadge(status: unknown, tick = 0): string {
  const label = String(status ?? '').trim() || 'unknown'
  const lower = label.toLowerCase()
  const color = toneColor(statusTone(lower))
  const glyph = ACTIVE_STATUSES.has(lower) ? spinnerFrame(tick) : statusTone(lower) === 'muted' ? '○' : '●'
  return fg(color, `${glyph} ${lower}`)
}

export function statusDot(status: unknown, tick = 0): string {
  const lower = String(status ?? '').toLowerCase()
  if (!lower) return c.faint('○')
  const color = toneColor(statusTone(lower))
  return fg(color, ACTIVE_STATUSES.has(lower) ? spinnerFrame(tick) : '●')
}

export function relativeTime(value: unknown): string {
  if (!value) return '—'
  const date = new Date(String(value))
  const ms = date.getTime()
  if (Number.isNaN(ms)) return '—'
  const diff = Date.now() - ms
  const future = diff < 0
  const s = Math.abs(diff) / 1000
  const fmt = (n: number, unit: string) => {
    const v = Math.floor(n)
    return future ? `in ${v}${unit}` : `${v}${unit} ago`
  }
  if (s < 45) return future ? 'in a moment' : 'just now'
  if (s < 3600) return fmt(s / 60, 'm')
  if (s < 86_400) return fmt(s / 3600, 'h')
  if (s < 86_400 * 30) return fmt(s / 86_400, 'd')
  return date.toISOString().slice(0, 10)
}

export function formatDuration(ms: unknown): string {
  const n = typeof ms === 'number' ? ms : Number(ms)
  if (!Number.isFinite(n) || n <= 0) return '—'
  const total = Math.round(n / 1000)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}h ${m}m`
  if (m > 0) return `${m}m ${s}s`
  return `${s}s`
}

export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function shortId(id: unknown): string {
  const s = String(id ?? '')
  return s.length > 8 ? s.slice(0, 8) : s
}
