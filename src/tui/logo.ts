import { fg, gradient, lerp, visibleWidth } from './ansi.js'
import { brandGradient } from './theme.js'

// "ANSI Shadow" glyphs: 6 rows each, equal width per letter, so the word is
// assembled row by row and can never drift out of alignment.
const GLYPHS: Record<string, string[]> = {
  D: ['██████╗ ', '██╔══██╗', '██║  ██║', '██║  ██║', '██████╔╝', '╚═════╝ '],
  E: ['███████╗', '██╔════╝', '█████╗  ', '██╔══╝  ', '███████╗', '╚══════╝'],
  P: ['██████╗ ', '██╔══██╗', '██████╔╝', '██╔═══╝ ', '██║     ', '╚═╝     '],
  L: ['██╗     ', '██║     ', '██║     ', '██║     ', '███████╗', '╚══════╝'],
  O: [' ██████╗ ', '██╔═══██╗', '██║   ██║', '██║   ██║', '╚██████╔╝', ' ╚═════╝ '],
  Y: ['██╗   ██╗', '╚██╗ ██╔╝', ' ╚████╔╝ ', '  ╚██╔╝  ', '   ██║   ', '   ╚═╝   '],
  R: ['██████╗ ', '██╔══██╗', '██████╔╝', '██╔══██╗', '██║  ██║', '╚═╝  ╚═╝'],
}

function word(text: string): string[] {
  const rows = ['', '', '', '', '', '']
  for (const letter of text) {
    const glyph = GLYPHS[letter]
    for (let r = 0; r < 6; r++) rows[r] += glyph[r]
  }
  return rows
}

const DEPLOYER = word('DEPLOYER')
export const LOGO_WIDTH = visibleWidth(DEPLOYER[0])

const WHITE = [255, 255, 255] as const

/** One row along the brand gradient, revealed up to `progress` with a bright leading edge. */
function revealRow(row: string, progress: number, rowIndex: number): string {
  if (progress >= 1) return gradient(row, brandGradient)
  const chars = [...row]
  const span = Math.max(1, chars.length - 1)
  const edge = progress * (chars.length + 12) - rowIndex * 2
  return chars
    .map((ch, i) => {
      if (ch === ' ' || i > edge) return ' '
      const scaled = (i / span) * (brandGradient.length - 1)
      const idx = Math.min(brandGradient.length - 2, Math.floor(scaled))
      const base = lerp(brandGradient[idx], brandGradient[idx + 1], scaled - idx)
      const glow = Math.max(0, 1 - (edge - i) / 6)
      return fg(lerp(base, WHITE, glow * 0.85), ch)
    })
    .join('')
}

export function renderLogo(width: number, progress = 1): string[] {
  if (width >= LOGO_WIDTH) return DEPLOYER.map((row, i) => revealRow(row, progress, i))
  return [revealRow('▲ D E P L O Y E R', progress, 0)]
}
