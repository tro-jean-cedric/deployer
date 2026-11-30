import { createInterface, type Interface } from 'node:readline'
import { bold, fg, type RGB } from '../tui/ansi.js'
import { CancelledError } from '../util/errors.js'

/**
 * Line-by-line questions on stderr (stdout stays for data), for `deployer setup`.
 * ctrl+c / ctrl+d cancels the whole wizard.
 */

const CYAN: RGB = [103, 232, 249]
const GRAY: RGB = [148, 163, 184]
const useColor = () => process.stderr.isTTY && !('NO_COLOR' in process.env)
const paint = (color: RGB, text: string) => (useColor() ? fg(color, text) : text)

export interface Choice<T> {
  label: string
  value: T
  hint?: string
}

export class Prompter {
  private rl: Interface
  private closed = false
  private muted = false

  constructor() {
    this.rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true })
    // Hidden input: swallow the echo while `muted` (readline has no public switch for it).
    const rl = this.rl as unknown as { _writeToOutput: (s: string) => void }
    const write = rl._writeToOutput.bind(rl)
    rl._writeToOutput = (s: string) => {
      if (!this.muted) write(s)
      else if (s.includes('\n') || s.includes('\r')) write('\n')
    }
    this.rl.on('close', () => { this.closed = true })
    this.rl.on('SIGINT', () => {
      this.closed = true
      this.rl.close()
      process.stderr.write('\n')
      this.reject?.(new CancelledError('Setup cancelled'))
    })
  }

  private reject?: (err: Error) => void

  private question(text: string): Promise<string> {
    if (this.closed) return Promise.reject(new CancelledError('Setup cancelled'))
    return new Promise((resolve, reject) => {
      this.reject = reject
      const onClose = () => reject(new CancelledError('Setup cancelled'))
      this.rl.once('close', onClose)
      this.rl.question(text, (answer) => {
        this.rl.off('close', onClose)
        resolve(answer)
      })
    })
  }

  private label(q: string, def?: string): string {
    return `${paint(CYAN, '?')} ${useColor() ? bold(q) : q}${def ? paint(GRAY, ` (${def})`) : ''} `
  }

  /** Free text; Enter keeps the default. `validate` returns an error message or undefined. */
  async ask(q: string, opts: { default?: string; validate?: (v: string) => string | undefined } = {}): Promise<string> {
    for (;;) {
      const answer = (await this.question(this.label(q, opts.default))).trim() || opts.default || ''
      const problem = opts.validate?.(answer) ?? (answer ? undefined : 'An answer is needed')
      if (!problem) return answer
      process.stderr.write(`  ${paint([248, 113, 113], problem)}\n`)
    }
  }

  async confirm(q: string, def = true): Promise<boolean> {
    for (;;) {
      const answer = (await this.question(this.label(q, def ? 'Y/n' : 'y/N'))).trim().toLowerCase()
      if (!answer) return def
      if (/^y(es)?$/.test(answer)) return true
      if (/^no?$/.test(answer)) return false
    }
  }

  async choose<T>(q: string, choices: Array<Choice<T>>, def = 0): Promise<T> {
    process.stderr.write(`${this.label(q)}\n`)
    choices.forEach((c, i) => {
      process.stderr.write(`  ${paint(CYAN, `${i + 1})`)} ${c.label}${c.hint ? paint(GRAY, `  ${c.hint}`) : ''}\n`)
    })
    const n = Number(await this.ask('Choice', {
      default: String(def + 1),
      validate: (v) => (/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= choices.length ? undefined : `Pick 1-${choices.length}`),
    }))
    return choices[n - 1].value
  }

  /** Typed (or pasted) without being shown. */
  async secret(q: string): Promise<string> {
    for (;;) {
      process.stderr.write(this.label(q))
      this.muted = true
      let answer: string
      try {
        answer = (await this.question('')).trim()
      } finally {
        this.muted = false
      }
      if (answer) return answer
      process.stderr.write(`  ${paint([248, 113, 113], 'Nothing was entered')}\n`)
    }
  }

  /** Hand the terminal to a child process that prompts by itself (ssh-copy-id), then take it back. */
  async suspend<T>(fn: () => Promise<T>): Promise<T> {
    this.rl.pause()
    const wasRaw = process.stdin.isTTY && process.stdin.isRaw
    if (wasRaw) process.stdin.setRawMode(false)
    try {
      return await fn()
    } finally {
      if (wasRaw) process.stdin.setRawMode(true)
      this.rl.resume()
    }
  }

  close(): void {
    if (!this.closed) this.rl.close()
  }
}
