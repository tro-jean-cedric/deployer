import { spawn, type SpawnOptions } from 'node:child_process'
import { CancelledError, DeployerError } from './errors.js'

/**
 * Every subprocess goes through here: array arguments, never `shell: true`
 * (a hook that wants a shell says so explicitly with `sh -c`).
 */

export interface RunOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  /** Written to the child's stdin, then closed. */
  input?: string
  signal?: AbortSignal
}

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/** Run to completion and capture output. Never throws on a non-zero exit. */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        signal: opts.signal,
      } satisfies SpawnOptions)
    } catch (err) {
      reject(err)
      return
    }
    let stdout = ''
    let stderr = ''
    child.stdout?.setEncoding('utf8').on('data', (d: string) => { stdout += d })
    child.stderr?.setEncoding('utf8').on('data', (d: string) => { stderr += d })
    if (opts.input !== undefined) child.stdin?.end(opts.input)
    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.name === 'AbortError') reject(new CancelledError())
      else if (err.code === 'ENOENT') resolve({ code: 127, stdout, stderr: `${cmd}: command not found` })
      else reject(err)
    })
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }))
  })
}

/** Run, and throw with the command's stderr when it fails. Returns trimmed stdout. */
export async function runOk(cmd: string, args: string[], opts: RunOptions = {}): Promise<string> {
  const res = await run(cmd, args, opts)
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout).trim().split('\n').slice(-5).join('\n')
    throw new DeployerError(`\`${cmd} ${args.join(' ')}\` failed (exit ${res.code})${detail ? `\n${detail}` : ''}`)
  }
  return res.stdout.trim()
}

/**
 * Run attached to the terminal (stdin/stdout/stderr inherited) — for commands that
 * prompt the user themselves, like `ssh-copy-id` asking for a password. Never in the UI.
 */
export function interactive(cmd: string, args: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit' })
    child.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') resolve(127)
      else reject(e)
    })
    child.on('close', (code) => resolve(code ?? 1))
  })
}

export interface StreamOptions extends RunOptions {
  /** Each complete output line, stdout and stderr interleaved. */
  onLine: (line: string, stream: 'stdout' | 'stderr') => void
}

/**
 * Run while streaming output line by line (builds, pulls). Carriage-return
 * progress redraws are collapsed: only the final state of a line is emitted.
 * Resolves with the exit code; rejects only on cancel or spawn failure.
 */
export function stream(cmd: string, args: string[], opts: StreamOptions): Promise<number> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new CancelledError())
      return
    }
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    })
    const onAbort = () => child.kill('SIGTERM')
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    const splitter = (name: 'stdout' | 'stderr') => {
      let buf = ''
      return {
        push(chunk: string) {
          buf += chunk
          let nl: number
          while ((nl = buf.indexOf('\n')) >= 0) {
            const raw = buf.slice(0, nl)
            buf = buf.slice(nl + 1)
            const line = raw.split('\r').filter(Boolean).pop() ?? ''
            if (line.trim()) opts.onLine(line, name)
          }
        },
        flush() {
          const line = buf.split('\r').filter(Boolean).pop()
          if (line?.trim()) opts.onLine(line, name)
          buf = ''
        },
      }
    }
    const out = splitter('stdout')
    const err = splitter('stderr')
    child.stdout!.setEncoding('utf8').on('data', (d: string) => out.push(d))
    child.stderr!.setEncoding('utf8').on('data', (d: string) => err.push(d))
    if (opts.input !== undefined) child.stdin?.end(opts.input)

    child.on('error', (e: NodeJS.ErrnoException) => {
      opts.signal?.removeEventListener('abort', onAbort)
      if (e.code === 'ENOENT') reject(new DeployerError(`${cmd}: command not found`))
      else reject(e)
    })
    child.on('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort)
      out.flush()
      err.flush()
      if (opts.signal?.aborted) reject(new CancelledError())
      else resolve(code ?? 1)
    })
  })
}

/** Quote one argument for display / for a remote shell command line. */
export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_\/.,:=@%+-]+$/.test(arg)) return arg
  return `'${arg.replace(/'/g, `'\\''`)}'`
}
