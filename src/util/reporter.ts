import { bold, dim, fg, type RGB } from '../tui/ansi.js'

/**
 * How long-running tasks (build, deploy) talk back. The scripted commands print
 * to stderr; the interactive UI collects the same events into a log view.
 */
export interface Reporter {
  /** A major step: "Building app". */
  step(message: string): void
  info(message: string): void
  warn(message: string): void
  success(message: string): void
  /** Raw output of a subprocess. */
  output(line: string): void
  /** The current step failed (the task may continue, e.g. to roll back). */
  fail?(message: string): void
}

const GREEN: RGB = [52, 211, 153]
const YELLOW: RGB = [250, 204, 21]
const RED: RGB = [248, 113, 113]
const GRAY: RGB = [148, 163, 184]

const useColor = () => process.stderr.isTTY && !('NO_COLOR' in process.env)
const paint = (color: RGB, text: string) => (useColor() ? fg(color, text) : text)

export const consoleReporter: Reporter = {
  step: (m) => process.stderr.write(`${paint(GREEN, '==>')} ${useColor() ? bold(m) : m}\n`),
  info: (m) => process.stderr.write(`    ${m}\n`),
  warn: (m) => process.stderr.write(`${paint(YELLOW, '!!')}  ${m}\n`),
  success: (m) => process.stderr.write(`${paint(GREEN, '✓')}   ${m}\n`),
  output: (line) => process.stderr.write(`    ${useColor() ? dim(line) : line}\n`),
}

export function printError(message: string): void {
  process.stderr.write(`${paint(RED, 'xx')}  ${message.split('\n').join('\n    ')}\n`)
}

export function printHint(message: string): void {
  process.stderr.write(`${paint(GRAY, message)}\n`)
}
