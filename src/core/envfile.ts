import { chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'

/**
 * Minimal, lossless .env editing: comments, ordering, blank lines and every
 * line we do not touch are kept byte for byte.
 */

const LINE = /^\s*(export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/

function unquote(value: string): string {
  const v = value.trim()
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0]) return v.slice(1, -1)
  // Unquoted values may carry a trailing comment.
  return v.replace(/\s+#.*$/, '')
}

export function parseEnv(text: string): Map<string, string> {
  const vars = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const m = LINE.exec(line)
    if (m && !vars.has(m[2])) vars.set(m[2], unquote(m[3]))
  }
  return vars
}

/** Set (or append) KEY=value on the first matching line; returns the new text. */
export function setEnvVar(text: string, key: string, value: string): string {
  const lines = text.split('\n')
  const index = lines.findIndex((line) => LINE.exec(line)?.[2] === key)
  if (index >= 0) {
    const m = LINE.exec(lines[index])!
    lines[index] = `${m[1] ?? ''}${key}=${value}${lines[index].endsWith('\r') ? '\r' : ''}`
    return lines.join('\n')
  }
  const base = text === '' || text.endsWith('\n') ? text : `${text}\n`
  return `${base}${key}=${value}\n`
}

export function removeEnvVar(text: string, key: string): string {
  return text
    .split('\n')
    .filter((line) => LINE.exec(line)?.[2] !== key)
    .join('\n')
}

export class EnvFile {
  text: string

  constructor(readonly path: string) {
    this.text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  }

  get vars(): Map<string, string> {
    return parseEnv(this.text)
  }

  get(key: string): string | undefined {
    return this.vars.get(key)
  }

  set(key: string, value: string): void {
    this.text = setEnvVar(this.text, key, value)
  }

  unset(key: string): void {
    this.text = removeEnvVar(this.text, key)
  }

  /** Atomic write that keeps the file's mode (a .env is usually 0600). */
  save(): void {
    const mode = existsSync(this.path) ? statSync(this.path).mode & 0o777 : 0o600
    const tmp = `${this.path}.deployer-tmp`
    writeFileSync(tmp, this.text, { mode })
    chmodSync(tmp, mode)
    renameSync(tmp, this.path)
  }
}
