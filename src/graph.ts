// Static analysis of states written on the kernel. Nothing here runs one: it asks the TypeScript checker what each
// handler can return, reads the moves off those types, and reads who each state reaches off its code.
import { accessSync, constants, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { analyseFile } from './graph/analyse.ts'
import { createCachedProgram, loadTs, readConfigOptions } from './graph/program.ts'
import { createGraphEnv } from './graph/types.ts'

/** Options for analysing state graphs from TypeScript source files. */
export interface GraphOptions {
  /** Path to the `tsconfig.json` whose compiler options and path aliases are used. Defaults to the nearest `tsconfig.json`. */
  readonly tsconfig?: string
  /** Called for each state definition skipped during analysis (for example, one suppressed by `@ts-expect-error` or `@ts-ignore`). */
  readonly onSkipped?: (skipped: GraphFinding) => void
  /**
   * When `true`, a type no value was checked against is not relied on: a value read for a move, an `initial` or an
   * `arm` that is computed, through any name, parameter, function's return, property or spread of the program's code,
   * from one declared without a value TypeScript checked (`declare`, a declaration file outside the default library
   * and this package) is unknown, with a finding naming that declaration. A property is followed by its name, since a
   * value read off an object may have been written into any object and handed on; a function written against a
   * function type is given what each call through that type passes. In `answers`, only an answer that may be
   * `answered(...)` with a move is read for it. Without it, every static type is relied on.
   */
  readonly strict?: boolean
}

/** One finding from static graph analysis, with its 1-based source location. */
export interface GraphFinding {
  /** `'defect'` for proven dead states/timers, unhandled events/asks, or `run` defects; `'uncertain'` for constructs the analyser could not read statically. */
  readonly kind: 'defect' | 'uncertain'
  /** Absolute resolved path of the source file containing the finding (may be an imported file when the offending node lives there). */
  readonly file: string
  /** 1-based line number in `file`. */
  readonly line: number
  /** 1-based column number in `file`. */
  readonly column: number
  /** Human-readable description of the finding. */
  readonly message: string
}

/** Static graph of one state definition, derived from its TypeScript types and AST. */
export interface StateGraph {
  readonly title: string
  readonly states: readonly string[]
  /** Declared initial child state(s) for each compound state (`''` for the root), or `'any'` when dynamic. */
  readonly initials: Readonly<Record<string, readonly string[] | 'any'>>
  readonly moves: ReadonlyArray<{ readonly from: string; readonly on: string; readonly to: readonly string[] }>
  readonly stays: readonly string[]
  /** Handlers whose move targets could not be statically determined (printed as `→ ?` in `text`). */
  readonly unknown: ReadonlyArray<{ readonly from: string; readonly on: string }>
  readonly answers: readonly string[]
  readonly starts: readonly string[]
  readonly follows: readonly string[]
  readonly loads: readonly string[]
  readonly calls: readonly string[]
  /**
   * The timers it may arm whose entry in an `arms` table was read, each naming the timer (`name`), the state path that
   * declares it (`in`, `''` for the root state), its kind (`'single'` or `'each'`), its formatted duration (`after`),
   * and whether re-arming while armed ignores or restarts (`whenArmed`). A timer nothing can arm is in neither this nor
   * `unreadArms`, and a finding says so: where the state that declares it can be entered, one names the timer after
   * `nothing arms` (`nothing arms u, so nothing arms v`); where it cannot, one names that state as never entered
   * (`b is never entered`, `p is never entered, so nothing enters p.b`), and not the timer.
   */
  readonly arms: ReadonlyArray<{
    readonly name: string
    readonly in: string
    readonly kind: 'single' | 'each'
    readonly after: string
    readonly whenArmed: 'restart' | 'ignore'
  }>
  /**
   * The timers it may arm whose entry in an `arms` table could not be read, each `{ name, in }` (`in: ''` for the root
   * state): the table is not an arrow function returning an object literal, the entry is spread in or is not a call of
   * `single` or `each`, or the definition is not an inline object literal. An `uncertain` finding says what was not
   * read. `createInspector({ graphs })` holds an arm of one to the state that declares it, as it does one in `arms`.
   */
  readonly unreadArms: ReadonlyArray<{ readonly name: string; readonly in: string }>
  readonly reaches: readonly string[]
  /** Static analysis findings for this state, each with its 1-based `file`, `line`, and `column`. */
  readonly findings: readonly GraphFinding[]
  /**
   * `true` when every handler, move target, table, arm target and `initial` was read without uncertainty: every move,
   * initial, arm and start the graph names covers what the kernel can do, as far as TypeScript's static types are
   * right at run time. A type is not read as saying more than it does: a result typed `void`, one whose `at` is
   * optional or only an index signature's (`at?: never` included), one that declares no `at`, an answer of a type
   * `answered(...)` is assignable to, and what `Object.assign` or a merge of type parameters makes where a source says
   * nothing of `at`, each leaves the graph incomplete with a finding naming the value, its type and one fix (an `at`
   * its type requires, `at: undefined` where it stays, or an object written out). So does a definition held in a name,
   * which is not read where it is written. A value whose static type is wrong at run time is outside it, whether a lie
   * made it so (a cast that lies, `any`, `eval`, a Proxy, a write through a wider name or one the type does not allow,
   * a getter that writes, `__proto__`) or one of TypeScript's own holes: a narrowing kept past a call that undoes it
   * (and what is made from the narrowed name), `in` on a union, a spread or a merge of type parameters typed as if
   * what is spread held nothing more, an `answered(...)` merged with fields a type requires and, under `strict`, a
   * function called through a function type it is not written against. `createInspector({ graphs })` catches the
   * move, placement or armed timer such a value makes that the graph does not name, where a run goes through it.
   */
  readonly complete: boolean
  readonly text: string
}

/** Versioned JSON envelope emitted by `apack-state-graph --json`. */
export interface GraphJson {
  /** Envelope schema version (always `1`). */
  readonly version: 1
  /** Analysed source files and the static `StateGraph`s discovered in each. */
  readonly files: ReadonlyArray<{
    readonly file: string
    readonly graphs: readonly StateGraph[]
  }>
}

/** Formats a file's analysed state graphs into the canonical text form used by `etc/graphs/*.txt`. */
export function formatGraphs(graphs: readonly StateGraph[]): string {
  const joined = graphs.map((graph) => graph.text).join('\n\n')
  return joined ? `${joined}\n` : ''
}

const checkReadableFile = (file: string, kind: 'file' | 'tsconfig' = 'file'): string | undefined => {
  try {
    const stat = statSync(file)
    if (stat.isDirectory()) return `${file} is a directory`
    if (!stat.isFile()) return `${file} is not a file`
    accessSync(file, constants.R_OK)
    return undefined
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return `No such ${kind}: ${file}`
    return `${file} cannot be read: ${code ?? String(error)}`
  }
}

/**
 * Analyses one or more TypeScript files and returns the state graphs found in each (keyed by resolved file path).
 * Detects state definitions by their resolved `State<S, E, A, G>` return type, so `state`, `hostState`, `forNet<Net>()`,
 * or any alias all work identically. Throws, naming each, for a path that is not there, is a directory, cannot be read,
 * or is not a file TypeScript reads as source under the compiler options.
 */
export function analyseGraphs(
  files: readonly string[],
  options?: GraphOptions,
): ReadonlyMap<string, readonly StateGraph[]> {
  const resolved = [...new Set(files.map((file) => resolve(file)))]
  // A path that is not a file it can read is refused, each one named: read as a file with no states in it, it would
  // pass for one.
  const unread = resolved.flatMap((file) => {
    const why = checkReadableFile(file)
    return why ? [why] : []
  })
  if (unread.length) throw new Error(unread.join('\n'))

  const baseDir = options?.tsconfig
    ? dirname(resolve(options.tsconfig))
    : resolved[0]
      ? dirname(resolved[0])
      : process.cwd()
  const ts = loadTs(baseDir)

  const configPath = options?.tsconfig
    ? resolve(options.tsconfig)
    : resolved[0]
      ? ts.findConfigFile(dirname(resolved[0]), ts.sys.fileExists, 'tsconfig.json')
      : undefined
  const explicit = Boolean(options?.tsconfig)
  if (explicit) {
    const why = checkReadableFile(configPath!, 'tsconfig')
    if (why) throw new Error(why)
  }

  const configOptions = configPath ? readConfigOptions(ts, configPath, explicit) : undefined
  const program = createCachedProgram(ts, resolved, { ...configOptions, noEmit: true })
  const env = createGraphEnv(ts, program)

  const notSource = resolved.filter((file) => !program.getSourceFile(file))
  if (notSource.length)
    throw new Error(
      notSource.map((file) => `${file} is not a file TypeScript reads as source under its compiler options`).join('\n'),
    )
  const results = new Map<string, readonly StateGraph[]>()
  for (const file of resolved) results.set(file, analyseFile(env, file, program.getSourceFile(file)!, options))
  return results
}

/** Runs the `apack-state-graph` CLI (`[--tsconfig <path>] [--check] [--strict] [--json] <file...>`), returning the exit code. */
export function runGraphCli(
  argv: readonly string[],
  io: { readonly out?: (text: string) => void; readonly err?: (text: string) => void } = {},
): number {
  const out =
    io.out ??
    ((text: string) => {
      process.stdout.write(text)
    })
  const err =
    io.err ??
    ((text: string) => {
      process.stderr.write(text)
    })
  let tsconfig: string | undefined
  let check = false
  let strict = false
  let json = false
  const files: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') {
      files.push(...argv.slice(i + 1))
      break
    } else if (arg === '--tsconfig') {
      const next = argv[++i]
      if (!next) {
        err('Missing path after --tsconfig\n')
        return 1
      }
      tsconfig = next
    } else if (arg.startsWith('--tsconfig=')) {
      const value = arg.slice('--tsconfig='.length)
      if (!value) {
        err('Missing path after --tsconfig=\n')
        return 1
      }
      tsconfig = value
    } else if (arg === '--check') {
      check = true
    } else if (arg === '--strict') {
      strict = true
    } else if (arg === '--json') {
      json = true
    } else if (arg.startsWith('--')) {
      err(`Unknown option: ${arg}\n`)
      return 1
    } else {
      files.push(arg)
    }
  }
  if (!files.length) {
    err('Name a file to print its graphs, or give [--tsconfig <path>] [--check] [--strict] [--json] <file...>.\n')
    return 1
  }
  try {
    const skippedByFile = new Map<string, GraphFinding[]>()
    const all = analyseGraphs(files, {
      ...(tsconfig ? { tsconfig } : {}),
      ...(strict ? { strict } : {}),
      onSkipped: (entry) => {
        const list = skippedByFile.get(entry.file) ?? []
        list.push(entry)
        skippedByFile.set(entry.file, list)
      },
    })
    let failed = false
    let checkFailingFiles = 0
    let checkDefects = 0
    let strictFailingFiles = 0
    let strictFindings = 0
    let strictIncomplete = 0
    let strictSkipped = 0
    let strictEmpty = 0
    const collected: Array<{ readonly file: string; readonly graphs: readonly StateGraph[] }> = []
    for (const [file, graphs] of all) {
      const skipped = skippedByFile.get(file) ?? []
      for (const entry of skipped) err(`Skipped ${entry.file}:${entry.line}:${entry.column}: ${entry.message}\n`)
      const isEmpty = !graphs.length && !skipped.length
      if (isEmpty) err(`No state definitions found in ${file}\n`)
      let fileStrictFailed = strict && (Boolean(skipped.length) || isEmpty)
      if (strict) {
        strictSkipped += skipped.length
        if (isEmpty) strictEmpty++
      }
      const fileDefects = check
        ? graphs.reduce((sum, graph) => sum + graph.findings.filter((finding) => finding.kind === 'defect').length, 0)
        : 0
      if (fileDefects) {
        failed = true
        checkDefects += fileDefects
        checkFailingFiles++
      }
      for (const graph of graphs) {
        if (!strict) continue
        if (graph.findings.length || !graph.complete) fileStrictFailed = true
        strictFindings += graph.findings.length
        if (!graph.complete) strictIncomplete++
        if (!graph.complete && !graph.findings.length) err(`Incomplete graph: ${graph.title} in ${file}\n`)
      }
      if (fileStrictFailed) {
        failed = true
        strictFailingFiles++
      }
      if (json) collected.push({ file, graphs })
      else out(formatGraphs(graphs))
    }
    // A failing exit under --json says why in one line, so that a log of it is never blank: --strict fails on all
    // that --check does, and says it all.
    if (json && failed && strict) {
      const reasons: string[] = []
      if (strictFindings) reasons.push(`${strictFindings} finding(s)`)
      if (strictIncomplete) reasons.push(`${strictIncomplete} incomplete graph(s)`)
      if (strictSkipped) reasons.push(`${strictSkipped} skipped definition(s)`)
      if (strictEmpty) reasons.push(`${strictEmpty} empty file(s)`)
      err(`apack-state-graph --strict failed: ${reasons.join(', ')} in ${strictFailingFiles} file(s)\n`)
    } else if (json && failed) {
      err(`apack-state-graph --check failed: ${checkDefects} defect finding(s) in ${checkFailingFiles} file(s)\n`)
    }
    if (json) out(`${JSON.stringify({ version: 1, files: collected }, null, 2)}\n`)
    return failed ? 1 : 0
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}
