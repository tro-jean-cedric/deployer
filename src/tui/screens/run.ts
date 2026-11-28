import type { App } from '../app.js'
import { c } from '../theme.js'
import { TaskScreen, type TaskOptions } from './task.js'
import type { Reporter } from '../../util/reporter.js'

/** Push a task screen with sensible default outcomes (Done → home). */
export function runTask<T>(
  app: App,
  opts: Omit<TaskOptions<T>, 'onSuccess'> & { onSuccess?: TaskOptions<T>['onSuccess']; successText?: string },
): void {
  const depth = app.depth
  app.push(new TaskScreen<T>(app, {
    ...opts,
    run: (rep: Reporter, signal: AbortSignal) => opts.run(rep, signal),
    onSuccess: opts.onSuccess ?? (() => ({
      lines: [c.success(`✓ ${opts.successText ?? 'Done'}`)],
      buttons: [{ label: 'Done', tone: 'primary', action: () => app.popTo(1) }, { label: 'Back', action: () => app.popTo(depth) }],
    })),
  }))
}
