import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DeployerError } from '../util/errors.js'
import { resolveImages, type Config } from './config.js'
import { gitRoot, originRepo } from './git.js'

/**
 * Everything derived from the environment the config sits in: is this a
 * source checkout (can build), a server directory (can deploy), or both.
 */
export interface Project {
  config: Config
  /** git top-level when the config sits in a checkout. */
  gitRoot?: string
  repo?: string
  imagePrefix: string
  canBuild: boolean
  canDeploy: boolean
  composePath: string
}

export async function openProject(config: Config): Promise<Project> {
  const root = await gitRoot(config.root)
  const repo = config.repo ?? (root ? await originRepo(root) : undefined)
  const imagePrefix = config.imagePrefix ?? (repo ? `ghcr.io/${repo.toLowerCase()}` : undefined)
  const needsPrefix = config.images.some((i) => !i.explicitRepository)
  if (!imagePrefix && needsPrefix) {
    throw new DeployerError(
      `Cannot tell where the images live: set "repo" (owner/name) or "imagePrefix" in ${config.file}.` +
      (root ? '' : '\nThis directory is not a git checkout, so the origin remote cannot be used.'),
    )
  }
  resolveImages(config, imagePrefix ?? '')
  const composePath = join(config.deploy.dir, config.deploy.composeFile)
  return {
    config,
    gitRoot: root,
    repo,
    imagePrefix: imagePrefix ?? '',
    canBuild: Boolean(root) && config.images.some((i) => existsSync(join(root!, i.dockerfile))),
    canDeploy: existsSync(composePath),
    composePath,
  }
}

/** The repository root that image contexts are relative to. */
export function sourceRoot(project: Project): string {
  if (!project.gitRoot) throw new DeployerError('Building needs a git checkout — this directory is not one.')
  return project.gitRoot
}
