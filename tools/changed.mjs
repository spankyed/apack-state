// What a checkout has changed since it left `master`, and whether that is documents alone. The two long parts of
// `npm run check` run the kernels and the analyser against their cases, and neither reads a document, so a change
// to documents alone cannot move them.
import { spawnSync } from 'node:child_process'

/** Whether every path is a document. No path at all is not "only documents": nothing was seen to have changed. */
export const onlyDocuments = (paths) => paths.length > 0 && paths.every((file) => file.endsWith('.md'))

/**
 * The paths that differ from where this checkout left `origin/master`, what is not committed and what is not
 * tracked among them. `undefined` where git cannot say, which a caller reads as "run everything".
 */
export const changedPaths = (root) => {
  const git = (...args) => {
    const ran = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
    return ran.status === 0 ? ran.stdout.split('\n').filter((line) => line !== '') : undefined
  }
  const base = git('merge-base', 'HEAD', 'origin/master')?.[0]
  if (base === undefined) return undefined
  const tracked = git('diff', '--name-only', base)
  const untracked = git('ls-files', '--others', '--exclude-standard')
  return tracked === undefined || untracked === undefined ? undefined : [...tracked, ...untracked]
}
