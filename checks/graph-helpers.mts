// Shared test helpers for `checks/graph*-check.mts`.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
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
/**
 * What TypeScript says is wrong with a source: an honest one compiles. The checks read sources whose types are wrong on
 * purpose too (a lie, as `@ts-expect-error` would make it), so nothing asks this of a source but the case it matters to.
 */
export const typeErrorsIn = (source: string, beside: Record<string, string> = {}): string[] =>
  written(source, beside, (file) => {
    const { config } = ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile) as { config: unknown }
    const { options } = ts.parseJsonConfigFileContent(config, ts.sys, root)
    const program = ts.createProgram([file], { ...options, noEmit: true, noUnusedLocals: false })
    const read = program.getSourceFile(file)!
    return [...program.getSyntacticDiagnostics(read), ...program.getSemanticDiagnostics(read)].map((each) =>
      ts.flattenDiagnosticMessageText(each.messageText, ' '),
    )
  })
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
 * where it is. `started` is where it was before anything was sent, `undeclared` each thing the inspector said the graph
 * does not name, as `from on to`: a move (`a GO b`), a placement (` (start) b`) or a timer armed (`a (arm) keep`), and
 * `failures` what the kernel said went wrong as it ran (each defect), and why the ask failed, if it did. What the source
 * only declares (`declare const flag: boolean`) is what `ambient` gives it, as a global for as long as the run: a
 * declaration says the value is there as the program runs, and a run without it never reaches what it reads. A run
 * whose module throws as it loads is no run, and fails the case that asked for it.
 */
export interface RanUnder {
  readonly graph: StateGraph
  readonly started: string
  readonly went: string
  readonly undeclared: readonly string[]
  readonly failures: readonly string[]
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
    ambient = {},
  }: {
    readonly name?: string
    readonly index?: number
    readonly send?: readonly string[]
    readonly ask?: string
    readonly beside?: Record<string, string>
    readonly strict?: boolean
    readonly ambient?: Record<string, unknown>
  } = {},
): Promise<RanUnder> => {
  const work = mkdtempSync(join(tmpdir(), 'apack-graph-ran-'))
  const globals = globalThis as Record<string, unknown>
  for (const [each, value] of Object.entries(ambient)) {
    if (each in globals) throw new Error(`${each} is a global already, and is not the source's to declare`)
    globals[each] = value
  }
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
      throw new Error(`the program never ran: its module threw as it loaded: ${String(error)}`, { cause: error })
    }
    if (!graph || mod[name] === undefined) throw new Error(`no state ${name} (graph ${index}) in the source`)
    const undeclared: string[] = []
    const failures: string[] = []
    const inspector = createInspector({
      graphs: { [name]: graph },
      onUndeclared: (move) => void undeclared.push(`${move.from} ${move.on} ${move.to}`),
    })
    const sys = system({
      side: 'backend',
      ...inspector.hooks('one', { onDefect: (defect) => void failures.push(defect.message) }),
    })
    const at = (h: unknown): string => String((sys.read(h as never) as { at?: unknown }).at)
    let started = '(refused)'
    try {
      const h = sys.start(name, mod[name] as never)
      started = at(h)
      for (const type of send) sys.send(h, { type } as never)
      if (ask)
        await sys.ask(h as never, ask as never, {} as never).catch((error: unknown) => {
          failures.push(`the ask ${ask} failed: ${String(error)}`)
        })
      return { graph, started, went: at(h), undeclared, failures }
    } catch (error) {
      return { graph, started, went: `(refused: ${String(error)})`, undeclared, failures }
    } finally {
      sys.stop()
    }
  } finally {
    for (const each of Object.keys(ambient)) delete globals[each]
    rmSync(work, { recursive: true, force: true })
  }
}
/**
 * The kernel refusing a value a state was given as where to be, which is what a lie about one comes to where it names
 * no state: `initial` gave what is not a name, or a name no state has.
 */
const KERNEL_REFUSED_THE_STATE =
  /^\S+ (?:\S+'s )?(?:initial returned a non-string value|has no state \S* to (?:start at|go to))$/
/**
 * What a run under the inspector says of what the graph reads for `on` (`(start)` for where it starts): the graph names
 * where the kernel went (`named`), the kernel stayed where it started (`stayed`), the inspector said the kernel went
 * where the graph does not name (`caught`, its report naming `on` and the state), the kernel refused the state it was
 * given (`refused`, `KERNEL_REFUSED_THE_STATE`), or the graph says it cannot read where `on` goes (`unread`). Anything
 * else throws: a state the graph misses that nothing says, and a run refused for any other reason, which never reached
 * what the graph says.
 */
export type Verdict = 'named' | 'stayed' | 'caught' | 'refused' | 'unread'
export const verdictOf = ({ graph, started, went, undeclared, failures }: RanUnder, on = 'GO'): Verdict => {
  const refusal = went.match(/^\(refused: Error: (.*)\)$/s)?.[1]
  const said = [...failures, ...(went.startsWith('(refused') ? [refusal ?? went] : [])]
  const other = said.find((each) => !KERNEL_REFUSED_THE_STATE.test(each))
  if (other !== undefined) throw new Error(`the run never reached what the graph reads of ${on}: ${other}`)
  if (said.length) return 'refused'
  const initial = graph.initials['']
  if (on === '(start)' ? initial === 'any' : graph.unknown.some((each) => each.on === on)) return 'unread'
  const to =
    on === '(start)'
      ? initial === 'any'
        ? []
        : (initial ?? [])
      : graph.moves.filter((move) => move.on === on).flatMap((move) => move.to)
  if (to.includes(went)) return 'named'
  if (undeclared.some((said) => said.endsWith(` ${on} ${went}`))) return 'caught'
  if (on !== '(start)' && went === started) return 'stayed'
  throw new Error(
    `the graph reads ${on} → ${to.join(' | ') || 'nothing'}, the kernel went to ${went}, and the inspector did not say so`,
  )
}
/**
 * What the graph tool is held to of a run, by its contract: a graph that says where `on` goes names where the kernel
 * went, or the inspector given it says the kernel went somewhere it does not name, or the kernel refused the state it
 * was given. One that says it cannot read where `on` goes (`unknown`) says nothing wrong (`verdictOf`).
 */
export const namedOrCaught = (ran: RanUnder, on = 'GO'): void => void verdictOf(ran, on)
