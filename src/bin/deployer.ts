// Node 18 (Ubuntu 24.04's packaged version) flags `fetch` as experimental and
// prints a warning to stderr — which would tear the full-screen UI. Keep every
// other warning.
process.removeAllListeners('warning')
process.on('warning', (w) => {
  if (w.name !== 'ExperimentalWarning') process.stderr.write(`${w.name}: ${w.message}\n`)
})

import { parseArgs, type FlagSpec } from '../cli/args.js'
import { CancelledError, DeployerError } from '../util/errors.js'
import { printError } from '../util/reporter.js'
import { VERSION } from '../version.js'

const GLOBAL: Record<string, FlagSpec> = {
  config: { value: true, alias: 'c' },
  help: { alias: 'h' },
  version: { alias: 'v' },
}

interface CommandDef {
  summary: string
  usage: string
  flags: Record<string, FlagSpec>
  details?: string
  run: () => Promise<(p: ReturnType<typeof parseArgs>) => Promise<void>>
}

const COMMANDS: Record<string, CommandDef> = {
  build: {
    summary: 'Build images from a commit and push them to the registry',
    usage: 'deployer build [image...] [--tag T] [--ref R] [--platforms P] [--no-latest] [--checks] [--deploy] [--dry-run] [--plan]',
    details: [
      '  image...        only these images (default: every image without "default": false)',
      '  --tag T         explicit tag instead of the configured format',
      '  --ref R         branch or commit to build (default: config "ref", else HEAD)',
      '  --platforms P   e.g. linux/amd64,linux/arm64',
      '  --no-latest     do not move :latest',
      '  --checks        run the configured checks on the exported tree first',
      '  --deploy        then run `deployer deploy` on the server over ssh ("remote")',
      '  --dry-run       print the docker commands without running them',
      '  --plan          print the resolved tag and image names as JSON, and stop',
    ].join('\n'),
    flags: { tag: { value: true, alias: 't' }, ref: { value: true }, platforms: { value: true }, latest: {}, checks: {}, deploy: {}, 'dry-run': {}, plan: {} },
    run: async () => (await import('../cli/commands.js')).cmdBuild,
  },
  versions: {
    summary: 'List published versions (newest first)',
    usage: 'deployer versions [--limit N] [--json]',
    flags: { limit: { value: true, alias: 'n' }, json: {} },
    run: async () => (await import('../cli/commands.js')).cmdVersions,
  },
  deploy: {
    summary: 'Pull a version and run it with docker compose (on the server)',
    usage: 'deployer deploy [tag|latest] [--images a,b] [--yes]',
    details: [
      '  tag             a published tag, or "latest" (default)',
      '  --images a,b    only these images (default: every image published under the tag)',
      '  --yes           do not ask for confirmation (required without a terminal)',
    ].join('\n'),
    flags: { images: { value: true, alias: 'i' }, yes: { alias: 'y' } },
    run: async () => (await import('../cli/commands.js')).cmdDeploy,
  },
  rollback: {
    summary: 'Put back the versions the last successful deploy replaced',
    usage: 'deployer rollback [--yes]',
    flags: { yes: { alias: 'y' } },
    run: async () => (await import('../cli/commands.js')).cmdRollback,
  },
  status: {
    summary: 'Show which tag each image runs',
    usage: 'deployer status [--json]',
    flags: { json: {} },
    run: async () => (await import('../cli/commands.js')).cmdStatus,
  },
  history: {
    summary: 'Show past deploys on this server',
    usage: 'deployer history [--json]',
    flags: { json: {} },
    run: async () => (await import('../cli/commands.js')).cmdHistory,
  },
  sync: {
    summary: 'Copy deployer.json and the compose files to the server ("remote")',
    usage: 'deployer sync',
    flags: {},
    run: async () => (await import('../cli/commands.js')).cmdSync,
  },
  setup: {
    summary: 'Connect this project to its server, step by step (ssh, deployer, registry token)',
    usage: 'deployer setup [--check]',
    details: [
      '  Asks for the GitHub repository and the server (host, port, user, ssh key or',
      '  password), checks ssh, docker and deployer there, stores a read-only registry',
      '  token in the project\'s own docker config on the server, and proves it with a',
      '  real pull. Run it again any time: current values are the defaults.',
      '',
      '  --check         run every check without asking anything (exit 1 if not ready)',
    ].join('\n'),
    flags: { check: {} },
    run: async () => (await import('../cli/setup.js')).cmdSetup,
  },
  init: {
    summary: 'Create a deployer.json from the Dockerfiles in this repository',
    usage: 'deployer init [--force]',
    flags: { force: {} },
    run: async () => (await import('../cli/commands.js')).cmdInit,
  },
  ui: {
    summary: 'Open the interactive UI (the default with no command)',
    usage: 'deployer ui',
    flags: {},
    run: async () => async ({ flags }) => (await import('../tui/index.js')).launch(typeof flags.config === 'string' ? flags.config : undefined),
  },
}

function help(): string {
  const width = Math.max(...Object.keys(COMMANDS).map((k) => k.length))
  return [
    `deployer ${VERSION} — build Docker images, push them, deploy any version`,
    '',
    'Usage: deployer [command] [options]',
    '',
    'Commands:',
    ...Object.entries(COMMANDS).map(([name, c]) => `  ${name.padEnd(width)}  ${c.summary}`),
    '',
    'Options:',
    '  -c, --config <file>   deployer.json to use (default: nearest one upward; or $DEPLOYER_CONFIG)',
    '  -h, --help            help for a command: deployer <command> --help',
    '  -v, --version',
    '',
    'Run `deployer` with no command in a terminal for the interactive UI.',
  ].join('\n')
}

async function main(argv: string[]): Promise<void> {
  // The command is the first positional that is not the value of -c/--config.
  let at = -1
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '-c' || argv[i] === '--config') { i++; continue }
    if (argv[i] === '--') break
    if (!argv[i].startsWith('-')) { at = i; break }
  }
  const first = at >= 0 ? argv[at] : undefined
  const name = first && COMMANDS[first] ? first : undefined
  if (first && !name) throw new DeployerError(`Unknown command "${first}"\n\n${help()}`)

  const rest = name ? argv.filter((_, i) => i !== at) : argv
  const def = name ? COMMANDS[name] : undefined
  const parsed = parseArgs(rest, { ...GLOBAL, ...(def?.flags ?? {}) })

  if (parsed.flags.version) {
    process.stdout.write(`${VERSION}\n`)
    return
  }
  if (parsed.flags.help) {
    process.stdout.write(def ? `${def.summary}\n\nUsage: ${def.usage}\n${def.details ? `\n${def.details}\n` : ''}` : `${help()}\n`)
    return
  }
  if (!def) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      process.stdout.write(`${help()}\n`)
      return
    }
    await (await import('../tui/index.js')).launch(typeof parsed.flags.config === 'string' ? parsed.flags.config : undefined)
    return
  }
  const handler = await def.run()
  await handler(parsed)
}

main(process.argv.slice(2)).catch((err: unknown) => {
  if (err instanceof CancelledError) {
    printError(err.message)
    process.exit(130)
  }
  if (err instanceof DeployerError) {
    printError(err.message)
    process.exit(err.exitCode)
  }
  printError(err instanceof Error ? (err.stack ?? err.message) : String(err))
  process.exit(1)
})
