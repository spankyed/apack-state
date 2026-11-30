// Shared test helpers for `checks/graph*-check.mts`.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StateGraph } from '../src/graph.ts'
import { analyseGraphs, runGraphCli } from './analyser.mts'

export const root = join(import.meta.dirname, '..')
/** Long enough for any source to be read on any machine: a reading still going then is one that does not end. */
const NEVER_ENDS = 300_000
/**
 * The tool as a process of its own, waited for: what it printed, and how it ended. It is stopped if it is still
 * reading after `NEVER_ENDS`, so a reading that does not end fails its case and the cases after it are run. The
 * process started is the one that reads, with nothing between that would be stopped in its place and leave it running.
 */
export const graph = (...args: string[]): { out: string; err: string; status: number | null } => {
  const ran = spawnSync(process.execPath, ['--import', 'tsx', join(root, 'tools', 'graph.mts'), ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: NEVER_ENDS,
    killSignal: 'SIGKILL',
  })
  return { out: ran.stdout, err: ran.stderr, status: ran.status }
}
export const runCli = (...args: string[]): { out: string; err: string; status: number } => runGraphCli(args)

/** A source as a file of its own, with the files it is written `beside`, for as long as `read` takes. */
export const written = <T,>(source: string, beside: Record<string, string>, read: (file: string) => T): T => {
  const work = mkdtempSync(join(tmpdir(), 'apack-graph-findings-'))
  try {
    const file = join(work, 'states.ts')
    for (const [name, text] of Object.entries(beside)) writeFileSync(join(work, name), text)
    writeFileSync(
      file,
      `import { answered, forNet, state } from '${join(root, 'src', 'index.ts').replaceAll('\\', '/')}'\n${source}`,
    )
    return read(file)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
/** The graph of each state a source declares, in the order they are written. */
export const graphsIn = (source: string, beside: Record<string, string> = {}): readonly StateGraph[] =>
  written(source, beside, (file) => analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json') }).get(file) ?? [])
/** The graph of each state a source declares, analysed in strict mode. */
export const strictGraphsIn = (source: string): readonly StateGraph[] =>
  written(
    source,
    {},
    (file) => analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json'), strict: true }).get(file) ?? [],
  )
/** What the tool finds in each state a source declares, in the order they are written, with the files it is written `beside`. */
export const messages = (g: StateGraph): string[] => g.findings.map((f) => f.message)
export const findingsIn = (source: string, beside: Record<string, string> = {}): string[][] =>
  graphsIn(source, beside).map(messages)
/** The tool run on a source as a process of its own (`graph`). */
export const graphOf = (source: string): { out: string; err: string; status: number | null } =>
  written(source, {}, (file) => graph('--tsconfig', join(root, 'tsconfig.json'), file))
/** What is said of what cannot happen, without the notes of what could not be read and the events nothing takes. */
export const dead = (found: readonly string[]): string[] =>
  found.filter((finding) => finding.includes(' is never entered') || finding.startsWith('nothing arms '))
