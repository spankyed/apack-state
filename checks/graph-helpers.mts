// Shared test helpers for `checks/graph*-check.mts`.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { StateGraph } from '../src/graph.ts'
import { system } from '../src/index.ts'
import { createInspector } from '../src/inspect.ts'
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

/**
 * A source's state `name` (the `index`th the tool reads in it) as the tool reads it, and as the kernel runs it under
 * `createInspector({ graphs })` given what was read: started, sent each event of `send` and asked `ask`, if any, and read
 * where it is. `undeclared` is each move or placement the inspector said the graph does not name, as `from on to`.
 */
export interface RanUnder {
  readonly graph: StateGraph
  readonly went: string
  readonly undeclared: readonly string[]
}
export const ranUnder = async (
  source: string,
  {
    name = 's',
    index = 0,
    send = ['GO'],
    ask,
    beside = {},
    strict = false,
  }: {
    readonly name?: string
    readonly index?: number
    readonly send?: readonly string[]
    readonly ask?: string
    readonly beside?: Record<string, string>
    readonly strict?: boolean
  } = {},
): Promise<RanUnder> => {
  const work = mkdtempSync(join(tmpdir(), 'apack-graph-ran-'))
  try {
    const file = join(work, 'states.ts')
    for (const [each, text] of Object.entries(beside)) writeFileSync(join(work, each), text)
    const kernel = join(root, 'src', 'index.ts').replaceAll('\\', '/')
    writeFileSync(file, `import { answered, forNet, state } from '${kernel}'\n${source}`)
    const graph = (analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json'), strict }).get(file) ?? [])[index]!
    let mod: Record<string, unknown>
    try {
      mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>
    } catch (error) {
      return { graph, went: `(refused: the module threw as it loaded: ${String(error)})`, undeclared: [] }
    }
    if (!graph || mod[name] === undefined) throw new Error(`no state ${name} (graph ${index}) in the source`)
    const undeclared: string[] = []
    const inspector = createInspector({
      graphs: { [name]: graph },
      onUndeclared: (move) => void undeclared.push(`${move.from} ${move.on} ${move.to}`),
    })
    const sys = system({ side: 'backend', ...inspector.hooks('one') })
    try {
      const h = sys.start(name, mod[name] as never)
      for (const type of send) sys.send(h, { type } as never)
      if (ask) await sys.ask(h as never, ask as never, {} as never).catch(() => undefined)
      return { graph, went: String((sys.read(h) as { at?: unknown }).at), undeclared }
    } catch (error) {
      return { graph, went: `(refused: ${String(error)})`, undeclared }
    } finally {
      sys.stop()
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
/**
 * What the graph tool is held to of a run, by its contract: a graph that says where `on` goes names where the kernel
 * went, or the inspector given it says the kernel went somewhere it does not name. One that says it cannot read where
 * `on` goes (`unknown`) says nothing wrong.
 */
export const namedOrCaught = ({ graph, went, undeclared }: RanUnder, on = 'GO'): void => {
  if (went.startsWith('(refused') || graph.unknown.some((each) => each.on === on)) return
  const to = graph.moves.filter((move) => move.on === on).flatMap((move) => move.to)
  const initial = graph.initials['']
  const starts = initial === 'any' ? [went] : (initial ?? [])
  if (to.includes(went) || starts.includes(went)) return
  if (!undeclared.some((said) => said.endsWith(` ${went}`)))
    throw new Error(
      `the graph reads ${on} → ${to.join(' | ') || 'nothing'}, the kernel went to ${went}, and the inspector did not say so`,
    )
}
