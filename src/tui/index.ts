import { basename } from 'node:path'
import { gradient } from './ansi.js'
import { App } from './app.js'
import { HomeScreen, type HomeContext } from './screens/home.js'
import { brandGradient } from './theme.js'
import { loadConfig } from '../core/config.js'
import { openProject } from '../core/project.js'
import { DeployerError } from '../util/errors.js'
import { VERSION } from '../version.js'

/** Run the full-screen UI until the user quits. */
export async function launch(configPath?: string): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new DeployerError('The interactive UI needs a terminal. Use the commands instead — see `deployer --help`.')
  }
  const ctx: HomeContext = {
    reload: async () => {
      try {
        ctx.project = await openProject(loadConfig(configPath))
        ctx.problem = undefined
      } catch (err) {
        ctx.project = undefined
        ctx.problem = err instanceof Error ? err.message.split('\n').slice(0, 3).join(' ') : String(err)
      }
    },
  }
  await ctx.reload()

  const app = new App({
    location: () => (ctx.project ? ctx.project.config.name : basename(process.cwd())),
    version: VERSION,
  })
  try {
    await app.run(new HomeScreen(app, ctx))
  } finally {
    app.exit()
  }
  if (ctx.then === 'setup') {
    const { cmdSetup } = await import('../cli/setup.js')
    await cmdSetup({ positionals: [], flags: configPath ? { config: configPath } : {} })
    return
  }
  process.stderr.write(`${gradient('▲ deployer', brandGradient)}  bye.\n`)
}
