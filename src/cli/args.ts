import { DeployerError } from '../util/errors.js'

export interface FlagSpec {
  /** Takes a value (`--tag 1.2.0`) rather than being a switch. */
  value?: boolean
  alias?: string
}

export interface Parsed {
  positionals: string[]
  flags: Record<string, string | boolean>
}

/**
 * Tiny argv parser: `--flag`, `--no-flag`, `--key value`, `--key=value`,
 * single-letter aliases, and `--` to end flags. Unknown flags are errors.
 */
export function parseArgs(argv: string[], spec: Record<string, FlagSpec>): Parsed {
  const positionals: string[] = []
  const flags: Record<string, string | boolean> = {}
  const aliases = new Map(Object.entries(spec).flatMap(([name, s]) => (s.alias ? [[s.alias, name] as const] : [])))

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (arg.startsWith('--')) {
      let [name, inline] = arg.slice(2).split(/=(.*)/s, 2) as [string, string | undefined]
      let negated = false
      if (!spec[name] && name.startsWith('no-') && spec[name.slice(3)] && !spec[name.slice(3)].value) {
        name = name.slice(3)
        negated = true
      }
      const s = spec[name]
      if (!s) throw new DeployerError(`Unknown option --${name}`)
      if (s.value) {
        const value = inline ?? argv[++i]
        if (value === undefined || (inline === undefined && value.startsWith('-'))) throw new DeployerError(`--${name} needs a value`)
        flags[name] = value
      } else {
        if (inline !== undefined) throw new DeployerError(`--${name} does not take a value`)
        flags[name] = !negated
      }
      continue
    }
    if (arg.startsWith('-') && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const name = aliases.get(arg[j])
        if (!name) throw new DeployerError(`Unknown option -${arg[j]}`)
        if (spec[name].value) {
          const value = arg.slice(j + 1) || argv[++i]
          if (value === undefined) throw new DeployerError(`-${arg[j]} needs a value`)
          flags[name] = value
          break
        }
        flags[name] = true
      }
      continue
    }
    positionals.push(arg)
  }
  return { positionals, flags }
}

export function list(value: string | boolean | undefined): string[] | undefined {
  if (typeof value !== 'string') return undefined
  return value.split(',').map((s) => s.trim()).filter(Boolean)
}
