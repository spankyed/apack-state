// Static analysis of states written on the kernel. Nothing here runs one: it asks the TypeScript checker what each
// handler can return, reads the moves off those types, and reads who each state reaches off its code.
import { existsSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import type { AnyEvent, Net, Scope } from './types.ts'

/** Options for analysing state graphs from TypeScript source files. */
export interface GraphOptions {
  /** Path to the `tsconfig.json` whose compiler options and path aliases are used. Defaults to the nearest `tsconfig.json`. */
  readonly tsconfig?: string
  /** Called for each state definition skipped during analysis (for example, one suppressed by `@ts-expect-error` or `@ts-ignore`). */
  readonly onSkipped?: (skipped: GraphFinding) => void
  /**
   * When `true`, treats unfollowable calls (including `await`ed calls) and `new` expressions returning a non-primitive
   * type without `at` (for example, injected ports, interface methods, or ambient `.d.ts` helpers — excluding global
   * `Object.freeze(...)`), as well as unfollowable calls or `new` expressions in `answers` returning `unknown`,
   * `object`, `{}`, `Record<string, unknown>`, `Record<string, any>`, or an unconstrained or openly constrained type
   * parameter, as unreadable rather than reading them by their declared type alone.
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
  readonly arms: readonly string[]
  readonly reaches: readonly string[]
  /** Static analysis findings for this state, each with its 1-based `file`, `line`, and `column`. */
  readonly findings: readonly GraphFinding[]
  /** `true` when every handler, move target, table, arm target, and `initial` was statically read without uncertainty and without relying on an unfollowed call or `new` expression's declared type alone. */
  readonly complete: boolean
  readonly text: string
}

type Type = any

const VERBS = new Set(['tell', 'ask', 'broadcast', 'call', 'cancel', 'arm', 'disarm'])
/** The waits a state's work is given: each ends with its owner. */
const WAITS = new Set(['ask', 'sleep', 'outside'])
/**
 * Exhaustive classification of every `Scope` member: `true` for kernel-guarded actions/waits (ignored after state exit),
 * `false` for read-only properties/accessors (`data`, `snapshot`, `now`, `signal`, `read`, `child`). Adding a new member
 * to `Scope` fails `typecheck` until it is classified here.
 */
const SCOPE_SPEAKS: Record<keyof Scope<{}, '', AnyEvent, Net>, boolean> = {
  data: false,
  snapshot: false,
  now: false,
  signal: false,
  read: false,
  child: false,
  raise: true,
  tell: true,
  ask: true,
  broadcast: true,
  report: true,
  call: true,
  cancel: true,
  arm: true,
  disarm: true,
  onExit: true,
  defer: true,
  sleep: true,
  outside: true,
}
const SCOPE_ACTIONS = new Set(
  Object.entries(SCOPE_SPEAKS)
    .filter(([, speaks]) => speaks)
    .map(([name]) => name),
)
const SIGNAL_ONLY = new Set(['signal'])
/** Promise combinators that preserve rejection (`all`, `any`, `race`) or settle all (`allSettled`). */
const COMBINATORS = new Set(['all', 'allSettled', 'any', 'race'])
/** How many states deep a definition is read: one whose type never comes to an end is read this far. */
const DEEPEST = 64
/** What a state's work is listed under, where it goes by what it returns. */
const WORK = '(its work ends)'
/** A handler written so that where it goes is not read. */
const UNREAD = Symbol('unread')

const loadTs = (fromDir: string): any => {
  try {
    return createRequire(resolve(fromDir, 'package.json'))('typescript')
  } catch {
    return createRequire(import.meta.url)('typescript')
  }
}

const MAX_CONFIG_CACHE = 32
const MAX_PROGRAM_BUCKETS = 8
const MAX_LIB_FILES = 2_000
const MAX_USER_FILES = 500

interface CachedConfig {
  readonly files: ReadonlyArray<readonly [string, string | undefined]>
  readonly exists: ReadonlyArray<readonly [string, boolean]>
  readonly options: Record<string, any> | undefined
}
interface CachedLibFile {
  readonly mtimeMs: number
  readonly size: number
  readonly sf: any
}
interface CachedUserFile {
  readonly text: string
  readonly sf: any
}
interface OptionsBucket {
  readonly libFiles: Map<string, CachedLibFile>
  readonly userFiles: Map<string, CachedUserFile>
}
interface TsCache {
  readonly configs: Map<string, CachedConfig>
  readonly buckets: Map<string, OptionsBucket>
}

const tsCaches = new WeakMap<object, TsCache>()

const cacheFor = (ts: any): TsCache => {
  let cache = tsCaches.get(ts)
  if (!cache) {
    cache = { configs: new Map(), buckets: new Map() }
    tsCaches.set(ts, cache)
  }
  return cache
}

const setBounded = <K, V>(map: Map<K, V>, key: K, value: V, limit: number): void => {
  map.delete(key)
  if (map.size >= limit) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

const readConfigOptions = (ts: any, cache: TsCache, configPath: string): Record<string, any> | undefined => {
  const hit = cache.configs.get(configPath)
  if (
    hit &&
    hit.files.every(([path, text]) => ts.sys.readFile(path) === text) &&
    hit.exists.every(([path, present]) => ts.sys.fileExists(path) === present)
  ) {
    setBounded(cache.configs, configPath, hit, MAX_CONFIG_CACHE)
    return hit.options
  }
  const files: Array<readonly [string, string | undefined]> = []
  const exists: Array<readonly [string, boolean]> = []
  const host = {
    ...ts.sys,
    readDirectory: () => [],
    fileExists: (path: string) => {
      const present = ts.sys.fileExists(path)
      exists.push([path, present])
      return present
    },
    readFile: (path: string, encoding?: string) => {
      const text = ts.sys.readFile(path, encoding)
      files.push([path, text])
      return text
    },
    onUnRecoverableConfigFileDiagnostic: () => {},
  }
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, host)
  const options = parsed?.options
  if (files.length) setBounded(cache.configs, configPath, { files, exists, options }, MAX_CONFIG_CACHE)
  return options
}

const bucketFor = (cache: TsCache, optionsKey: string): OptionsBucket => {
  let bucket = cache.buckets.get(optionsKey)
  if (!bucket) bucket = { libFiles: new Map(), userFiles: new Map() }
  setBounded(cache.buckets, optionsKey, bucket, MAX_PROGRAM_BUCKETS)
  return bucket
}

const sourceFileKey = (languageVersionOrOptions: any): string =>
  typeof languageVersionOrOptions === 'object' && languageVersionOrOptions !== null
    ? `${languageVersionOrOptions.languageVersion ?? ''}:${languageVersionOrOptions.impliedNodeFormat ?? ''}:${languageVersionOrOptions.jsDocParsingMode ?? ''}`
    : String(languageVersionOrOptions ?? '')

const isLibFile = (fileName: string, defaultLibDir: string): boolean =>
  fileName.includes('/node_modules/') ||
  fileName.includes('\\node_modules\\') ||
  fileName.startsWith(`${defaultLibDir}/`) ||
  fileName.startsWith(`${defaultLibDir}\\`)

const readText = (ts: any, fileName: string, onError?: (message: string) => void): string | undefined | null => {
  try {
    return ts.sys.readFile(fileName)
  } catch (err: any) {
    onError?.(err?.message ?? String(err))
    return null
  }
}

const getLibSourceFile = (
  ts: any,
  bucket: OptionsBucket,
  cacheKey: string,
  fileName: string,
  languageVersionOrOptions: any,
  onError: ((message: string) => void) | undefined,
  fresh: boolean,
): any => {
  let stat: { mtimeMs: number; size: number }
  try {
    stat = statSync(fileName)
  } catch {
    bucket.libFiles.delete(cacheKey)
    return undefined
  }
  const hit = fresh ? undefined : bucket.libFiles.get(cacheKey)
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    setBounded(bucket.libFiles, cacheKey, hit, MAX_LIB_FILES)
    return hit.sf
  }
  const text = readText(ts, fileName, onError)
  if (text === undefined) {
    bucket.libFiles.delete(cacheKey)
    return undefined
  }
  if (text === null) return ts.createSourceFile(fileName, '', languageVersionOrOptions, true)
  const sf = ts.createSourceFile(fileName, text, languageVersionOrOptions, true)
  setBounded(bucket.libFiles, cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, sf }, MAX_LIB_FILES)
  return sf
}

const getUserSourceFile = (
  ts: any,
  bucket: OptionsBucket,
  cacheKey: string,
  fileName: string,
  languageVersionOrOptions: any,
  onError: ((message: string) => void) | undefined,
  fresh: boolean,
): any => {
  const text = readText(ts, fileName, onError)
  if (text === undefined) {
    bucket.userFiles.delete(cacheKey)
    return undefined
  }
  if (text === null) return ts.createSourceFile(fileName, '', languageVersionOrOptions, true)
  const hit = fresh ? undefined : bucket.userFiles.get(cacheKey)
  if (hit && hit.text === text) {
    setBounded(bucket.userFiles, cacheKey, hit, MAX_USER_FILES)
    return hit.sf
  }
  const sf = ts.createSourceFile(fileName, text, languageVersionOrOptions, true)
  setBounded(bucket.userFiles, cacheKey, { text, sf }, MAX_USER_FILES)
  return sf
}

const createCachedProgram = (ts: any, resolved: readonly string[], compilerOptions: Record<string, any>): any => {
  const cache = cacheFor(ts)
  const optionsKey = JSON.stringify(compilerOptions)
  const bucket = bucketFor(cache, optionsKey)
  const host = ts.createCompilerHost(compilerOptions, true)
  const defaultLibDir = host.getDefaultLibLocation?.() ?? dirname(host.getDefaultLibFileName(compilerOptions))
  host.getSourceFile = (
    fileName: string,
    languageVersionOrOptions: any,
    onError?: (message: string) => void,
    shouldCreateNewSourceFile?: boolean,
  ) => {
    const cacheKey = `${sourceFileKey(languageVersionOrOptions)}\0${fileName}`
    const fresh = Boolean(shouldCreateNewSourceFile)
    return isLibFile(fileName, defaultLibDir)
      ? getLibSourceFile(ts, bucket, cacheKey, fileName, languageVersionOrOptions, onError, fresh)
      : getUserSourceFile(ts, bucket, cacheKey, fileName, languageVersionOrOptions, onError, fresh)
  }
  return ts.createProgram(resolved, compilerOptions, host)
}

/** Formats a file's analysed state graphs into the canonical text form used by `etc/graphs/*.txt`. */
export function formatGraphs(graphs: readonly StateGraph[]): string {
  const joined = graphs.map((graph) => graph.text).join('\n\n')
  return joined ? `${joined}\n` : ''
}

/**
 * Analyses one or more TypeScript files and returns the state graphs found in each (keyed by resolved file path).
 * Detects state definitions by their resolved `State<S, E, A, G>` return type, so `state`, `hostState`, `forNet<Net>()`,
 * or any alias all work identically.
 */
export function analyseGraphs(
  files: readonly string[],
  options?: GraphOptions,
): ReadonlyMap<string, readonly StateGraph[]> {
  const resolved = [...new Set(files.map((file) => resolve(file)))]
  const missing = resolved.filter((file) => !existsSync(file))
  if (missing.length) throw new Error(`No such file: ${missing.join(', ')}`)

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
  if (options?.tsconfig && !existsSync(configPath!)) throw new Error(`No such tsconfig: ${configPath}`)

  const configOptions = configPath ? readConfigOptions(ts, cacheFor(ts), configPath) : undefined
  const program = createCachedProgram(ts, resolved, { ...configOptions, noEmit: true })
  const checker = program.getTypeChecker()

  const members = (type: Type): Type[] => (type.isUnion() ? type.types : [type])
  const real = (type: Type): Type[] =>
    members(type).filter(
      (m: Type) => !(m.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Null | ts.TypeFlags.Never)),
    )
  const typeOf = (symbol: any): Type => checker.getTypeOfSymbol(symbol)
  /** What each thing a type may be comes to: a promise is what it is of, and one of nothing known is left as it is. */
  const unwrap = (type: Type): Type[] =>
    real(type).flatMap((m: Type) => {
      const held =
        m.symbol?.name === 'Promise' || m.symbol?.name === 'PromiseLike' ? checker.getTypeArguments(m)[0] : undefined
      return held ? real(held) : [m]
    })
  const literalsOf = (type: Type): string[] =>
    members(type)
      .filter((m: Type) => m.isStringLiteral())
      .map((m: Type) => m.value as string)
  const join = (within: string, name: string): string => (within ? `${within}.${name}` : name)

  const isScopeReceiver = (expr: any): boolean => {
    const t = checker.getTypeAtLocation(expr)
    return Boolean(t?.getProperty?.('tell') && t?.getProperty?.('broadcast') && t?.getProperty?.('onExit'))
  }
  const isScopeBinding = (decl: any): boolean =>
    Boolean(decl && ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent) && isScopeReceiver(decl.parent))
  const verbOf = (expr: any): string | undefined => memberOf(expr, VERBS)
  const symbolOfExpr = (node: any): any =>
    node.parent && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node)
  const resolveAlias = (symbol: any): any =>
    symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
  /** Which of `among` a scope's member is, by the name the scope has it under, whatever it is called by here. */
  const memberOf = (expr: any, among: ReadonlySet<string>): string | undefined => {
    if (ts.isIdentifier(expr)) {
      const sym = symbolOfExpr(expr)
      const decl = sym?.valueDeclaration
      if (isScopeBinding(decl)) {
        const key = decl.propertyName
          ? ts.isIdentifier(decl.propertyName) || ts.isStringLiteralLike(decl.propertyName)
            ? decl.propertyName.text
            : decl.propertyName.getText()
          : expr.text
        if (among.has(key)) return key
      } else if (!sym?.declarations?.length && among.has(expr.text)) {
        return expr.text
      }
    }
    if (ts.isPropertyAccessExpression(expr) && among.has(expr.name.text) && isScopeReceiver(expr.expression))
      return expr.name.text
    return undefined
  }
  /** Where a name is declared, if it names a `const`: its own name, one it is imported under, or one of a file imported whole. */
  const constOf = (name: any): any => {
    if (!ts.isIdentifier(name) && !ts.isPropertyAccessExpression(name)) return undefined
    const symbol = ts.isIdentifier(name) ? symbolOfExpr(name) : checker.getSymbolAtLocation(name)
    const decl = resolveAlias(symbol)?.valueDeclaration
    return decl && ts.isVariableDeclaration(decl) && ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const
      ? decl
      : undefined
  }
  const unwrapConst = (expr: any): any => {
    const seen = new Set<any>()
    let current = expr
    while (current && !seen.has(current)) {
      seen.add(current)
      while (ts.isParenthesizedExpression(current)) current = current.expression
      const given = constOf(current)?.initializer
      if (!given) break
      current = given
    }
    return current
  }
  const isChildCall = (expr: any): boolean =>
    ts.isCallExpression(expr) &&
    expr.arguments.length > 0 &&
    ((ts.isIdentifier(expr.expression) && expr.expression.text === 'child') ||
      (ts.isPropertyAccessExpression(expr.expression) &&
        expr.expression.name.text === 'child' &&
        isScopeReceiver(expr.expression.expression)))
  const hasStaticTarget = (target: any): boolean => {
    const resolvedTarget = unwrapConst(target)
    if (ts.isStringLiteralLike(resolvedTarget)) return true
    if (isChildCall(resolvedTarget)) return hasStaticTarget(resolvedTarget.arguments[0])
    if (ts.isObjectLiteralExpression(resolvedTarget)) {
      const prop = resolvedTarget.properties.find(
        (p: any) =>
          (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
          (p.name.getText() === 'peer' || p.name.getText() === 'surface'),
      )
      if (prop) return hasStaticTarget(ts.isShorthandPropertyAssignment(prop) ? prop.name : prop.initializer)
    }
    const targetType = checker.getTypeAtLocation(target)
    const nonEmpty = real(targetType)
    return nonEmpty.length > 0 && nonEmpty.every((m: Type) => m.isStringLiteral())
  }
  const isDeclName = (node: any): boolean => {
    const p = node.parent
    if (!p) return false
    if (ts.isPropertyAccessExpression(p) && p.name === node) return true
    if (ts.isBindingElement(p) && (p.name === node || p.propertyName === node)) return true
    return (
      (ts.isParameter(p) ||
        ts.isVariableDeclaration(p) ||
        ts.isPropertyAssignment(p) ||
        ts.isFunctionDeclaration(p) ||
        ts.isMethodDeclaration(p)) &&
      p.name === node
    )
  }

  const analyse = (
    title: string,
    shape: Type,
    events: string[],
    asks: string[],
    def: Type,
    literal: any,
    library: any,
    file: string,
    source: any,
    callNode: any,
  ): StateGraph => {
    const atNode = (node: any): { readonly file: string; readonly line: number; readonly column: number } => {
      const target = node ?? callNode
      const sf = target.getSourceFile?.() ?? source
      const pos = sf.getLineAndCharacterOfPosition(target.getStart(sf))
      return {
        file: sf === source ? file : sf.fileName ? resolve(sf.fileName) : file,
        line: pos.line + 1,
        column: pos.character + 1,
      }
    }
    /**
     * Each handler read, in the order they are read: the state it is written in, what it is listed under, the table
     * it is an entry of where a state has two that may take the same event (`on` and `internal`), the states it
     * moves to, and whether it may move to one not known.
     */
    const handled: Array<{ path: string; on: string; table: string; to: Set<string>; unknown: boolean }> = []
    const handlerAt = (path: string, on: string, table: string): { to: Set<string>; unknown: boolean } => {
      let found = handled.find((each) => each.path === path && each.on === on && each.table === table)
      if (!found) {
        found = { path, on, table, to: new Set(), unknown: false }
        handled.push(found)
      }
      return found
    }
    const answers: string[] = []
    const answersByPath = new Map<string, string[]>()
    const takes = new Set<string>()
    const follows: string[] = []
    const loads: string[] = []
    const calls: string[] = []
    const arms: string[] = []
    const reachesSet = new Set<string>()
    const uncertain = new Map<string, any>()
    let reliedOnCallType = false
    let unreadEvents = false
    let unreadAsks = false
    const noteUncertain = (message: string, node: any): void => {
      if (!uncertain.has(message)) uncertain.set(message, node)
    }
    const hasDynamicNote = (path: string, on: string): boolean => {
      const prefix = `dynamic move target in ${where(path, on)} `
      for (const msg of uncertain.keys()) if (msg.startsWith(prefix)) return true
      return false
    }
    /** What a state's work waits for outside its scope, and where it goes on past its own cancelling. */
    const unowned: Array<{ readonly message: string; readonly node: any }> = []
    const stateNodes = new Map<string, any>()
    const timerNodes = new Map<string, any>()
    const where = (path: string, name: string): string => (path ? `${name} in ${path}` : name)
    const timerKey = (within: string, name: string): string => `${within}\n${name}`
    /** Whether `outer` is `inner` or a state around it. The state everything is in is around every state. */
    const around = (outer: string, inner: string): boolean => !outer || inner === outer || inner.startsWith(`${outer}.`)
    const hasTimerAround = (path: string): boolean => declaredTimers.some((t) => around(t.within, path))
    const hasTimerWithin = (path: string): boolean => declaredTimers.some((t) => around(path, t.within))

    const declared: string[] = []
    const startsStates: string[] = []
    const declaredTimers: Array<{ key: string; name: string; within: string }> = []
    const byTimerKey = new Map<string, { key: string; name: string; within: string }>()
    /** `around` is each shape this one is inside: a shape that holds itself is read once, and none past `DEEPEST`. */
    const survey = (of: Type, within: string, around: readonly Type[] = []): void => {
      const started = of.getProperty('starts')
      if (started)
        for (const each of typeOf(started).getProperties())
          startsStates.push(
            `${each.name}${typeOf(each).getProperty('_each') ? ' (one for each key)' : ''}${within ? ` in ${within}` : ''}`,
          )
      const armed = of.getProperty('arms')
      if (armed) {
        for (const each of typeOf(armed).getProperties()) {
          const entry = { key: timerKey(within, each.name), name: each.name, within }
          declaredTimers.push(entry)
          byTimerKey.set(entry.key, entry)
        }
      }
      const states = of.getProperty('states')
      if (!states) return
      const inside = [...around, of]
      for (const inner of typeOf(states).getProperties()) {
        const innerType = typeOf(inner)
        declared.push(join(within, inner.name))
        if (!inside.includes(innerType) && inside.length < DEEPEST) survey(innerType, join(within, inner.name), inside)
      }
    }
    survey(shape, '')

    const resolveTimer = (fromPath: string, name: string): string | undefined => {
      for (let at = fromPath; ;) {
        const key = timerKey(at, name)
        if (byTimerKey.has(key)) return key
        if (!at) return undefined
        const cut = at.lastIndexOf('.')
        at = cut >= 0 ? at.slice(0, cut) : ''
      }
    }

    // What can happen is one graph. A state that can be the case lets the handlers written in it run; a handler that
    // can run can enter the states it moves to and arm the timers it arms; a timer that can be armed lets its `expired`
    // run. A `Site` is where handlers are written that can run on the same condition, with all they can do. What
    // could not be read is what it may do, not a fact about the whole definition: `anywhere` is a move to a state
    // that is not known, `armsAround` an `arm` that is not known (it reaches the timers its own state and the states
    // around it declare), and `armsWithin` one written in a state inside this one.
    type Site = {
      /** The state it is written in. */
      readonly state: string
      /** The timer whose `expired` it is: it runs once that is armed, and not otherwise. */
      readonly timer?: string
      /** The timers one of whose `expired` it is, where which is not known: it runs once any of them is armed. */
      readonly anyOf?: readonly string[]
      /** A `failed`, which runs only where there is work to fail. */
      readonly ofWork?: true
      readonly moves: Set<string>
      readonly arms: Set<string>
      anywhere: boolean
      armsAround: boolean
      armsWithin: boolean
    }
    const sites = new Map<string, Site>()
    const siteAt = (key: string, made: Pick<Site, 'state' | 'timer' | 'anyOf' | 'ofWork'>): Site => {
      let found = sites.get(key)
      if (!found) {
        found = { ...made, moves: new Set(), arms: new Set(), anywhere: false, armsAround: false, armsWithin: false }
        sites.set(key, found)
      }
      return found
    }
    /** What a state takes, hears and does while it is the case: its tables, `run`, `listen`, and what its calls, reads and views come back to. */
    const handlersIn = (path: string): Site => siteAt(`in\n${path}`, { state: path })
    const failedIn = (path: string): Site => siteAt(`failed\n${path}`, { state: path, ofWork: true })
    const expiredOf = (key: string): Site =>
      siteAt(`expired\n${key}`, { state: key.slice(0, key.indexOf('\n')), timer: key })
    /**
     * What is written among a state's timers and is the entry of none that is known. It is the `expired` of one of
     * them, so it runs once one is armed; where the state declares none, it is held to run while the state is the case.
     */
    const someExpiredIn = (path: string): Site => {
      const anyOf = declaredTimers.filter((timer) => timer.within === path).map((timer) => timer.key)
      return anyOf.length ? siteAt(`some expired\n${path}`, { state: path, anyOf }) : handlersIn(path)
    }
    /** A part of a state that could not be read may hold anything a state holds, in it and in every state inside it. */
    const hidden = (path: string): void => {
      const all = handlersIn(path)
      all.anywhere = true
      all.armsAround = true
      all.armsWithin = true
    }
    const hideTable = (path: string): void => {
      hidden(path)
      unreadEvents = true
      unreadAsks = true
    }
    const unreadHandler = (at: Site): void => {
      at.anywhere = true
      at.armsAround = true
    }
    const siteLabel = (at: Site): string => {
      if (at.timer !== undefined) {
        const timer = byTimerKey.get(at.timer)
        return timer ? where(timer.within, `${timer.name} (expired)`) : at.state || 'this state'
      }
      if (at.ofWork) return where(at.state, '(its work fails)')
      if (at.anyOf) return where(at.state, 'arms')
      return at.state || 'this state'
    }
    const unreadArms: Array<{ readonly at: Site; readonly message: string; readonly node: any }> = []
    const noteUnreadArms = (at: Site, label: string, node: any): void => {
      at.armsAround = true
      unreadArms.push({ at, message: `could not statically read which timers ${label} arms`, node })
    }
    /** The states with work that can fail: a `run` or a `listen`. */
    const working = new Set<string>()
    /** What each state starts at: the names `initial` may be, or `'any'` where it is not names. */
    const initialOf = new Map<string, readonly string[] | 'any'>()

    /**
     * What a handler returns, by its type. One with more than one way to be called, or that may be either of two
     * functions, is read as its first, and one that is no function as nothing: none of them is a function written
     * out, so how it is written already leaves where it goes unread (`unreadBy`).
     */
    const returnedBy = (handler: Type | undefined, at: Site): Type[] | undefined => {
      if (!handler) return undefined
      const signatures = handler.getCallSignatures()
      const values = signatures.length ? unwrap(signatures[0].getReturnType()) : undefined
      if (values?.some((value: Type) => value.flags & ts.TypeFlags.Any)) at.anywhere = true
      return values
    }

    const unwrapParens = (node: any): any => {
      let cur = node
      while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression
      return cur
    }
    const unwrapAssertions = (node: any): any => {
      let cur = node
      while (cur) {
        if (
          ts.isParenthesizedExpression(cur) ||
          ts.isAsExpression(cur) ||
          ts.isTypeAssertionExpression(cur) ||
          ts.isSatisfiesExpression(cur) ||
          ts.isNonNullExpression(cur)
        )
          cur = cur.expression
        else break
      }
      return cur
    }
    const isInlineFn = (node: any): boolean => {
      const cur = unwrapParens(node)
      return Boolean(cur && (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)))
    }
    const ASSIGN_OPS = new Set([
      ts.SyntaxKind.EqualsToken,
      ts.SyntaxKind.BarBarEqualsToken,
      ts.SyntaxKind.QuestionQuestionEqualsToken,
      ts.SyntaxKind.AmpersandAmpersandEqualsToken,
    ])
    /** The nearest enclosing function-like node of a declaration, or undefined if module-scoped. */
    const enclosingFunction = (node: any): any => {
      let cur = node?.parent
      while (cur && !ts.isFunctionLike(cur)) cur = cur.parent
      return cur
    }
    const isWithin = (inner: any, outer: any): boolean => {
      for (let cur = inner; cur; cur = cur.parent) if (cur === outer) return true
      return false
    }
    const isMutableDecl = (decl: any): boolean => {
      if (ts.isParameter(decl)) return true
      if (ts.isVariableDeclaration(decl)) return !(ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const)
      if (!ts.isBindingElement(decl)) return false
      let cur = decl.parent
      while (cur && (ts.isObjectBindingPattern(cur) || ts.isArrayBindingPattern(cur) || ts.isBindingElement(cur)))
        cur = cur.parent
      return Boolean(
        cur &&
        (ts.isParameter(cur) ||
          (ts.isVariableDeclaration(cur) && !(ts.getCombinedNodeFlags(cur) & ts.NodeFlags.Const))),
      )
    }
    /** Whether a destructuring assignment target writes to `symbol` (ignoring default-value RHS and computed property keys). */
    const targetWritesSymbol = (pat: any, symbol: any): boolean => {
      const cur = unwrapParens(pat)
      if (!cur) return false
      if (ts.isIdentifier(cur)) return checker.getSymbolAtLocation(cur) === symbol
      if (ts.isShorthandPropertyAssignment(cur)) return checker.getShorthandAssignmentValueSymbol(cur) === symbol
      if (ts.isPropertyAssignment(cur)) return targetWritesSymbol(cur.initializer, symbol)
      if (ts.isBinaryExpression(cur)) return targetWritesSymbol(cur.left, symbol)
      if (ts.isSpreadAssignment(cur) || ts.isSpreadElement(cur)) return targetWritesSymbol(cur.expression, symbol)
      if (ts.isObjectLiteralExpression(cur)) return cur.properties.some((p: any) => targetWritesSymbol(p, symbol))
      if (ts.isArrayLiteralExpression(cur)) return cur.elements.some((e: any) => targetWritesSymbol(e, symbol))
      return false
    }
    const isAmbientDecl = (decl: any): boolean => {
      if (decl.getSourceFile?.().isDeclarationFile) return true
      for (let cur = decl; cur; cur = cur.parent) {
        if (
          ts.canHaveModifiers?.(cur) &&
          ts.getModifiers(cur)?.some((m: any) => m.kind === ts.SyntaxKind.DeclareKeyword)
        )
          return true
      }
      return false
    }
    const isExportedDecl = (decl: any): boolean => {
      for (let cur = decl; cur && !ts.isSourceFile(cur); cur = cur.parent) {
        if (
          ts.canHaveModifiers?.(cur) &&
          ts.getModifiers(cur)?.some((m: any) => m.kind === ts.SyntaxKind.ExportKeyword)
        )
          return true
      }
      return false
    }
    const hasCallOrAwait = (scope: any): boolean => {
      let found = false
      const walk = (node: any): void => {
        if (found || ts.isFunctionLike(node) || ts.isTypeNode(node)) return
        if (
          ts.isCallExpression(node) ||
          ts.isNewExpression(node) ||
          ts.isAwaitExpression(node) ||
          ts.isTaggedTemplateExpression(node)
        ) {
          found = true
          return
        }
        ts.forEachChild(node, walk)
      }
      if (scope?.body) ts.forEachChild(scope.body, walk)
      return found
    }
    /** Collects a local mutable binding's initializer and every assignment to it inside `scope` (descending into closures, destructuring, and `for..of`/`for..in`). */
    const localAssignments = (symbol: any, decl: any, scope: any): { values: any[]; opaque: boolean } => {
      const values: any[] = []
      let opaque = false
      if (decl.initializer) values.push(decl.initializer)
      const walk = (node: any): void => {
        if (ts.isBinaryExpression(node) && ASSIGN_OPS.has(node.operatorToken.kind)) {
          const lhs = unwrapParens(node.left)
          if (ts.isIdentifier(lhs) && checker.getSymbolAtLocation(lhs) === symbol) values.push(node.right)
          else if (
            (ts.isObjectLiteralExpression(lhs) || ts.isArrayLiteralExpression(lhs)) &&
            targetWritesSymbol(lhs, symbol)
          )
            opaque = true
        } else if (
          (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
          !ts.isVariableDeclarationList(node.initializer) &&
          targetWritesSymbol(node.initializer, symbol)
        ) {
          opaque = true
        }
        ts.forEachChild(node, walk)
      }
      const root = scope?.body ?? scope
      if (root) walk(root)
      return { values, opaque }
    }
    const propName = (nameNode: any): string | undefined => {
      if (ts.isIdentifier(nameNode) || ts.isStringLiteralLike(nameNode) || ts.isNumericLiteral(nameNode))
        return nameNode.text
      if (ts.isComputedPropertyName(nameNode)) {
        const resolvedExpr = unwrapConst(nameNode.expression)
        if (ts.isStringLiteralLike(resolvedExpr) || ts.isNumericLiteral(resolvedExpr)) return resolvedExpr.text
        const lits = literalsOf(checker.getTypeAtLocation(nameNode.expression))
        if (lits.length === 1) return lits[0]
      }
      return undefined
    }
    const staticElementKey = (arg: any): string | undefined => {
      const cur = unwrapAssertions(arg)
      if (!cur) return undefined
      if (ts.isStringLiteralLike(cur) || ts.isNumericLiteral(cur)) return cur.text
      if (!ts.isIdentifier(cur)) return undefined
      const decl = constOf(cur)
      if (!decl) return undefined
      const init = decl.initializer ? unwrapAssertions(unwrapConst(unwrapAssertions(decl.initializer))) : undefined
      if (init && (ts.isStringLiteralLike(init) || ts.isNumericLiteral(init))) return init.text
      const symbol = resolveAlias(symbolOfExpr(cur))
      if (!symbol) return undefined
      const nonEmpty = real(checker.getTypeOfSymbolAtLocation(symbol, decl))
      if (nonEmpty.length !== 1) return undefined
      if (nonEmpty[0].isStringLiteral()) return nonEmpty[0].value as string
      if (nonEmpty[0].isNumberLiteral()) return String(nonEmpty[0].value)
      return undefined
    }
    const staticPropName = (nameNode: any): string | undefined => {
      if (ts.isIdentifier(nameNode) || ts.isStringLiteralLike(nameNode) || ts.isNumericLiteral(nameNode))
        return nameNode.text
      if (ts.isComputedPropertyName(nameNode)) return staticElementKey(nameNode.expression)
      return undefined
    }
    const isStaticMember = (node: any): boolean =>
      Boolean(
        ts.canHaveModifiers?.(node) && ts.getModifiers(node)?.some((m: any) => m.kind === ts.SyntaxKind.StaticKeyword),
      )
    const thisOwner = (node: any): any => {
      let cur = node?.parent
      while (cur) {
        if (
          ts.isFunctionDeclaration(cur) ||
          ts.isFunctionExpression(cur) ||
          ts.isMethodDeclaration(cur) ||
          ts.isGetAccessorDeclaration(cur) ||
          ts.isSetAccessorDeclaration(cur) ||
          ts.isConstructorDeclaration(cur) ||
          (ts.isPropertyDeclaration(cur) && ts.isClassLike(cur.parent))
        )
          return cur
        cur = cur.parent
      }
      return undefined
    }
    const thisAnchor = (ownerFn: any): any =>
      (ts.isMethodDeclaration(ownerFn) ||
        ts.isGetAccessorDeclaration(ownerFn) ||
        ts.isSetAccessorDeclaration(ownerFn) ||
        ts.isConstructorDeclaration(ownerFn) ||
        ts.isPropertyDeclaration(ownerFn)) &&
      (ts.isObjectLiteralExpression(ownerFn.parent) || ts.isClassLike(ownerFn.parent))
        ? ownerFn.parent
        : ownerFn
    const thisRootType = (ownerFn: any, decl: any, root: any): Type => {
      const thisParam = ownerFn.parameters?.[0]
      if (thisParam && ts.isIdentifier(thisParam.name) && thisParam.name.text === 'this')
        return checker.getTypeAtLocation(thisParam)
      if (ts.isClassLike(decl)) {
        const sym = decl.name ? checker.getSymbolAtLocation(decl.name) : decl.symbol
        if (sym) {
          return isStaticMember(ownerFn)
            ? checker.getTypeOfSymbolAtLocation(sym, decl)
            : checker.getDeclaredTypeOfSymbol(sym)
        }
        return checker.getTypeAtLocation(decl)
      }
      if (ts.isObjectLiteralExpression(decl)) {
        let holder = decl.parent
        while (holder && (ts.isParenthesizedExpression(holder) || ts.isSatisfiesExpression(holder)))
          holder = holder.parent
        if (holder && (ts.isAsExpression(holder) || ts.isTypeAssertionExpression(holder)))
          return checker.getTypeAtLocation(holder)
        if (holder && ts.isVariableDeclaration(holder) && holder.type && ts.isIdentifier(holder.name)) {
          const varSym = checker.getSymbolAtLocation(holder.name)
          if (varSym) return checker.getTypeOfSymbolAtLocation(varSym, holder)
        }
        return checker.getTypeAtLocation(decl)
      }
      return checker.getTypeAtLocation(root)
    }
    const extractAccessSegments = (node: any): { root: any; segs: Array<string | undefined> } => {
      const segs: Array<string | undefined> = []
      let cur = unwrapAssertions(node)
      while (cur) {
        if (ts.isPropertyAccessExpression(cur)) {
          segs.push(cur.name.text)
          cur = unwrapAssertions(cur.expression)
        } else if (ts.isElementAccessExpression(cur)) {
          segs.push(staticElementKey(cur.argumentExpression))
          cur = unwrapAssertions(cur.expression)
        } else break
      }
      return { root: cur, segs: segs.reverse() }
    }
    const resolveAccessRoot = (
      root: any,
      segs: Array<string | undefined>,
    ): { symbol: any; decl: any; segs: Array<string | undefined>; ownerFn?: any } | undefined => {
      if (!root) return undefined
      if (root.kind === ts.SyntaxKind.ThisKeyword) {
        const ownerFn = thisOwner(root)
        if (!ownerFn) return undefined
        const anchor = thisAnchor(ownerFn)
        return { symbol: anchor, decl: anchor, segs, ownerFn }
      }
      if (!ts.isIdentifier(root)) return undefined
      let symbol = resolveAlias(symbolOfExpr(root))
      if (!symbol) return undefined
      let decl = symbol.valueDeclaration ?? symbol.declarations?.[0]
      let offset = 0
      while (
        offset < segs.length &&
        segs[offset] !== undefined &&
        (symbol.flags & ts.SymbolFlags.ValueModule || (decl && ts.isSourceFile(decl)))
      ) {
        const exported = checker.getExportsOfModule?.(symbol)?.find((e: any) => e.name === segs[offset])
        if (!exported) break
        const nextSym = resolveAlias(exported)
        const nextDecl = nextSym?.valueDeclaration ?? nextSym?.declarations?.[0]
        if (!nextSym || !nextDecl) break
        symbol = nextSym
        decl = nextDecl
        offset++
      }
      if (!decl) return undefined
      return { symbol, decl, segs: segs.slice(offset) }
    }
    const INSTANTIABLE_FLAGS =
      ts.TypeFlags.TypeParameter | ts.TypeFlags.Conditional | ts.TypeFlags.IndexedAccess | ts.TypeFlags.Substitution
    const OPAQUE_FLAGS = ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive
    const isEmptyObjectType = (member: Type): boolean =>
      Boolean(member.flags & ts.TypeFlags.Object) &&
      (member.getProperties?.().length ?? 0) === 0 &&
      !checker.getIndexTypeOfType?.(member, ts.IndexKind.String) &&
      !checker.getIndexTypeOfType?.(member, ts.IndexKind.Number) &&
      (member.getCallSignatures?.().length ?? 0) === 0 &&
      (member.getConstructSignatures?.().length ?? 0) === 0
    const isOpaquePropContainer = (member: Type): boolean =>
      Boolean(member.flags & OPAQUE_FLAGS) || isEmptyObjectType(member)
    const isOpaqueLeaf = (type: Type, seen = new Set<Type>()): boolean => {
      if (isOpaquePropContainer(type)) return true
      if (type.flags & INSTANTIABLE_FLAGS) {
        if (seen.has(type)) return true
        seen.add(type)
        const base = checker.getBaseConstraintOfType?.(type)
        return !base || real(base).some((m) => isOpaqueLeaf(m, seen))
      }
      return false
    }
    const memberPropTypes = (
      member: Type,
      prop: string | undefined,
      numeric: boolean,
      seen = new Set<Type>(),
    ): { types: Type[]; opaque: boolean } => {
      if (isOpaquePropContainer(member)) return { types: [], opaque: true }
      if (member.flags & INSTANTIABLE_FLAGS) {
        if (seen.has(member)) return { types: [], opaque: true }
        seen.add(member)
        const base = checker.getBaseConstraintOfType?.(member)
        if (!base) return { types: [], opaque: true }
        const out: Type[] = []
        let opaque = false
        for (const sub of real(base)) {
          const res = memberPropTypes(sub, prop, numeric, seen)
          out.push(...res.types)
          if (res.opaque) opaque = true
        }
        return { types: out, opaque }
      }
      if (prop !== undefined) {
        const propSym = member.getProperty?.(prop)
        if (propSym) return { types: [typeOf(propSym)], opaque: false }
      }
      const out: Type[] = []
      const strIdx = checker.getIndexTypeOfType?.(member, ts.IndexKind.String)
      if (strIdx) out.push(strIdx)
      if (numeric || prop === undefined) {
        const numIdx = checker.getIndexTypeOfType?.(member, ts.IndexKind.Number)
        if (numIdx) out.push(numIdx)
      }
      if (prop === undefined && !strIdx) {
        for (const p of member.getProperties?.() ?? []) out.push(typeOf(p))
      }
      return { types: out, opaque: false }
    }
    const declaredPropTypes = (
      rootType: Type,
      props: readonly (string | undefined)[],
    ): { types: Type[]; opaque: boolean } => {
      let current: Type[] = [rootType]
      let opaque = false
      for (const prop of props) {
        const numeric = prop !== undefined && /^\d+$/.test(prop)
        const next: Type[] = []
        for (const m of current.flatMap(real)) {
          const res = memberPropTypes(m, prop, numeric)
          next.push(...res.types)
          if (res.opaque) opaque = true
        }
        current = next
        if (!current.length) return { types: [], opaque }
      }
      return { types: current, opaque }
    }
    const stepLiteralProp = (expr: any, prop: string): any[] => {
      const cur = unwrapAssertions(unwrapConst(expr))
      if (!cur) return []
      if (ts.isConditionalExpression(cur))
        return [...stepLiteralProp(cur.whenTrue, prop), ...stepLiteralProp(cur.whenFalse, prop)]
      if (ts.isObjectLiteralExpression(cur)) {
        let found: any
        for (const p of cur.properties) {
          if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && propName(p.name) === prop)
            found = ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer
        }
        return found ? [found] : []
      }
      if (ts.isArrayLiteralExpression(cur) && /^\d+$/.test(prop)) {
        const idx = Number(prop)
        if (cur.elements.slice(0, idx + 1).some((e: any) => ts.isSpreadElement(e))) return []
        const elem = cur.elements[idx]
        return elem && !ts.isOmittedExpression(elem) ? [elem] : []
      }
      return []
    }
    const literalPropsAt = (expr: any, props: readonly string[]): any[] => {
      let current: any[] = [expr]
      for (const prop of props) {
        current = current.flatMap((item) => stepLiteralProp(item, prop))
        if (!current.length) return []
      }
      return current
    }
    const PRIMITIVE_FLAGS =
      ts.TypeFlags.StringLike |
      ts.TypeFlags.NumberLike |
      ts.TypeFlags.BooleanLike |
      ts.TypeFlags.BigIntLike |
      ts.TypeFlags.ESSymbolLike |
      ts.TypeFlags.Null |
      ts.TypeFlags.Undefined |
      ts.TypeFlags.Void |
      ts.TypeFlags.Never
    const isPrimitiveOnlyType = (type: Type): boolean => members(type).every((m) => Boolean(m.flags & PRIMITIVE_FLAGS))
    const isFreshPrimitive = (node: any): boolean =>
      ts.isStringLiteralLike(node) ||
      ts.isNumericLiteral(node) ||
      node.kind === ts.SyntaxKind.TrueKeyword ||
      node.kind === ts.SyntaxKind.FalseKeyword ||
      node.kind === ts.SyntaxKind.NullKeyword ||
      (ts.isIdentifier(node) && node.text === 'undefined' && !symbolOfExpr(node)?.valueDeclaration)
    const isPlainFreshObject = (node: any): boolean =>
      node.properties.every((p: any) => {
        if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) return false
        const name = staticPropName(p.name)
        return name !== undefined && name !== '__proto__'
      })
    const lastNamedProp = (obj: any, target: string): any => {
      let match: any
      for (const p of obj.properties) {
        if (staticPropName(p.name) === target) match = p
      }
      return match
    }
    /** Whether `expr` freshly allocates every container and leaf along `remainingProps` (no alias, spread, accessor, method, or `__proto__`). */
    const isFreshContainer = (expr: any, remainingProps: readonly (string | undefined)[]): boolean => {
      const cur = unwrapAssertions(expr)
      if (!cur) return false
      if (ts.isConditionalExpression(cur))
        return isFreshContainer(cur.whenTrue, remainingProps) && isFreshContainer(cur.whenFalse, remainingProps)
      if (!remainingProps.length) {
        if (isFreshPrimitive(cur)) return true
        if (ts.isArrayLiteralExpression(cur)) return !cur.elements.some((e: any) => ts.isSpreadElement(e))
        if (!ts.isObjectLiteralExpression(cur) || !isPlainFreshObject(cur)) return false
        const nextProp = lastNamedProp(cur, 'next')
        if (!nextProp) return true
        const nextVal = ts.isShorthandPropertyAssignment(nextProp) ? nextProp.name : nextProp.initializer
        return isFreshContainer(nextVal, [])
      }
      const head = remainingProps[0]
      if (head === undefined) return false
      if (ts.isObjectLiteralExpression(cur)) {
        if (!isPlainFreshObject(cur)) return false
        const match = lastNamedProp(cur, head)
        if (!match) return false
        const val = ts.isShorthandPropertyAssignment(match) ? match.name : match.initializer
        return isFreshContainer(val, remainingProps.slice(1))
      }
      if (ts.isArrayLiteralExpression(cur)) {
        if (!/^\d+$/.test(head)) return false
        const idx = Number(head)
        if (cur.elements.some((e: any) => ts.isSpreadElement(e))) return false
        const elem = cur.elements[idx]
        return Boolean(elem && !ts.isOmittedExpression(elem) && isFreshContainer(elem, remainingProps.slice(1)))
      }
      return false
    }
    /** Whether `node` is directly written to (assignment, unary update, `delete`, `for..of`/`for..in`, or destructuring LHS). */
    const isWriteTarget = (node: any): boolean => {
      let cur = node
      while (cur?.parent) {
        const p = cur.parent
        if (
          ts.isBinaryExpression(p) &&
          p.left === cur &&
          p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          p.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        )
          return true
        if (
          (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) &&
          (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)
        )
          return true
        if (ts.isDeleteExpression(p)) return true
        if ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === cur) return true
        if (
          ts.isParenthesizedExpression(p) ||
          ts.isNonNullExpression(p) ||
          (ts.isPropertyAssignment(p) && p.initializer === cur) ||
          ((ts.isSpreadAssignment(p) || ts.isSpreadElement(p)) && p.expression === cur) ||
          ts.isObjectLiteralExpression(p) ||
          ts.isArrayLiteralExpression(p)
        ) {
          cur = p
          continue
        }
        return false
      }
      return false
    }
    const SAFE_COMPARE_OPS = new Set([
      ts.SyntaxKind.EqualsEqualsToken,
      ts.SyntaxKind.EqualsEqualsEqualsToken,
      ts.SyntaxKind.ExclamationEqualsToken,
      ts.SyntaxKind.ExclamationEqualsEqualsToken,
      ts.SyntaxKind.InKeyword,
      ts.SyntaxKind.InstanceOfKeyword,
    ])
    const LOGICAL_OPS = new Set([
      ts.SyntaxKind.BarBarToken,
      ts.SyntaxKind.AmpersandAmpersandToken,
      ts.SyntaxKind.QuestionQuestionToken,
    ])
    const isNonEscapingLeafUse = (start: any): boolean => {
      let cur = start
      while (cur?.parent) {
        const p = cur.parent
        if (
          ts.isParenthesizedExpression(p) ||
          ts.isAsExpression(p) ||
          ts.isTypeAssertionExpression(p) ||
          ts.isSatisfiesExpression(p) ||
          ts.isNonNullExpression(p)
        ) {
          cur = p
          continue
        }
        if (ts.isConditionalExpression(p)) {
          if (p.condition === cur) return true
          cur = p
          continue
        }
        if (ts.isBinaryExpression(p)) {
          const op = p.operatorToken.kind
          if (SAFE_COMPARE_OPS.has(op)) return true
          if (op === ts.SyntaxKind.CommaToken) {
            if (p.left === cur) return true
            cur = p
            continue
          }
          if (LOGICAL_OPS.has(op)) {
            cur = p
            continue
          }
          return false
        }
        return Boolean(
          (ts.isReturnStatement(p) && p.expression === cur) ||
          (ts.isArrowFunction(p) && p.body === cur) ||
          (ts.isIfStatement(p) && p.expression === cur) ||
          (ts.isWhileStatement(p) && p.expression === cur) ||
          (ts.isDoStatement(p) && p.expression === cur) ||
          (ts.isForStatement(p) && p.condition === cur) ||
          (ts.isSwitchStatement(p) && p.expression === cur) ||
          (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) ||
          ts.isTypeOfExpression(p) ||
          ts.isVoidExpression(p) ||
          ts.isExpressionStatement(p),
        )
      }
      return false
    }
    const isSafeLocalRef = (ref: any, owner: any, props: readonly (string | undefined)[]): boolean => {
      if (owner && enclosingFunction(ref) !== owner) return false
      let cur = ref
      let depth = 0
      let matchedPrefix = true
      while (cur?.parent) {
        const p = cur.parent
        if (
          ts.isParenthesizedExpression(p) ||
          ts.isNonNullExpression(p) ||
          ts.isAsExpression(p) ||
          ts.isTypeAssertionExpression(p) ||
          ts.isSatisfiesExpression(p)
        ) {
          cur = p
          continue
        }
        if (ts.isPropertyAccessExpression(p) && p.expression === cur) {
          if (depth < props.length && props[depth] !== undefined && p.name.text !== props[depth]) matchedPrefix = false
          depth++
          cur = p
          continue
        }
        if (ts.isElementAccessExpression(p) && p.expression === cur) {
          const seg = staticElementKey(p.argumentExpression)
          if (depth < props.length && props[depth] !== undefined && seg !== undefined && seg !== props[depth])
            matchedPrefix = false
          depth++
          cur = p
          continue
        }
        break
      }
      if (depth === 0 && props.length > 0) return false
      if (matchedPrefix && depth < props.length) return false
      if (isWriteTarget(cur)) return false
      const p = cur.parent
      if (
        p &&
        ((ts.isCallExpression(p) && p.expression === cur) ||
          (ts.isNewExpression(p) && p.expression === cur) ||
          (ts.isTaggedTemplateExpression(p) && p.tag === cur))
      )
        return false
      if (matchedPrefix && depth === props.length) return isNonEscapingLeafUse(cur)
      if (matchedPrefix && depth > props.length)
        return isPrimitiveOnlyType(checker.getTypeAtLocation(cur)) || isNonEscapingLeafUse(cur)
      return true
    }
    const isBindingEscaped = (symbol: any, scope: any, requireSameFn?: any): boolean => {
      const root = scope?.body ?? scope
      if (!root) return true
      let escaped = false
      const walk = (node: any): void => {
        if (escaped || ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
        if (ts.isIdentifier(node) && !isDeclName(node) && resolveAlias(symbolOfExpr(node)) === symbol) {
          if (!isSafeLocalRef(node, requireSameFn, [])) escaped = true
          return
        }
        ts.forEachChild(node, walk)
      }
      walk(root)
      return escaped
    }
    /**
     * Whether `symbol` is a freshly allocated local `const` inside `owner` whose containers and leaf along `props` are
     * never written, aliased, passed to a call, invoked as a method receiver, captured by a nested function, or escaped.
     */
    const isUnescapedLocalObject = (
      symbol: any,
      decl: any,
      owner: any,
      props: readonly (string | undefined)[],
    ): boolean => {
      if (!owner?.body || !ts.isVariableDeclaration(decl) || !(ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const))
        return false
      if (!decl.initializer || !isFreshContainer(decl.initializer, props)) return false
      let safe = true
      const walk = (node: any): void => {
        if (!safe || ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
        if (ts.isIdentifier(node) && !isDeclName(node) && resolveAlias(symbolOfExpr(node)) === symbol) {
          if (!isSafeLocalRef(node, owner, props)) safe = false
          return
        }
        ts.forEachChild(node, walk)
      }
      walk(owner.body)
      return safe
    }
    const bindingStepProp = (elem: any): string | undefined => {
      if (elem.dotDotDotToken) return undefined
      const pat = elem.parent
      if (ts.isObjectBindingPattern(pat)) {
        if (elem.propertyName) return staticPropName(elem.propertyName)
        return ts.isIdentifier(elem.name) ? elem.name.text : undefined
      }
      if (ts.isArrayBindingPattern(pat)) {
        const idx = pat.elements.indexOf(elem)
        return idx >= 0 ? String(idx) : undefined
      }
      return undefined
    }
    const bindingRootAndPath = (
      decl: any,
    ): { rootDecl: any; props: Array<string | undefined>; defaults: any[]; isRest: boolean } | undefined => {
      if (!ts.isBindingElement(decl)) return undefined
      const props: Array<string | undefined> = []
      const defaults: any[] = []
      let isRest = false
      let cur = decl
      while (cur && ts.isBindingElement(cur)) {
        if (cur.dotDotDotToken) isRest = true
        if (cur.initializer) defaults.push(cur.initializer)
        const pat = cur.parent
        if (!ts.isObjectBindingPattern(pat) && !ts.isArrayBindingPattern(pat)) return undefined
        props.push(bindingStepProp(cur))
        cur = pat.parent
      }
      if (!cur || !ts.isVariableDeclaration(cur)) return undefined
      return { rootDecl: cur, props: props.reverse(), defaults, isRest }
    }
    /** Collects direct RHS writes to `symbol`'s property chain `props` (or ancestor literal writes) inside `scope` to recover excess-property `at` values. */
    const directPropWrites = (symbol: any, props: readonly string[], scope: any): any[] => {
      const values: any[] = []
      const recordWrite = (node: any): void => {
        const { root, segs } = extractAccessSegments(node.left)
        const resolved = resolveAccessRoot(root, segs)
        if (!resolved || resolved.symbol !== symbol || resolved.segs.length > props.length) return
        if (!resolved.segs.every((s, i) => s === props[i])) return
        const rest = props.slice(resolved.segs.length)
        values.push(...(rest.length ? literalPropsAt(node.right, rest) : [node.right]))
      }
      const walk = (node: any): void => {
        if (ts.isBinaryExpression(node) && ASSIGN_OPS.has(node.operatorToken.kind)) recordWrite(node)
        ts.forEachChild(node, walk)
      }
      const root = scope?.body ?? scope
      if (root) walk(root)
      return values
    }
    const shown = (node: any): string => {
      const text = node.getText().replace(/\s+/g, ' ')
      return text.length > 60 ? `${text.slice(0, 59)}…` : text
    }
    const isObjectFreeze = (expr: any): boolean => {
      if (!ts.isCallExpression(expr) || !expr.arguments[0] || ts.isSpreadElement(expr.arguments[0])) return false
      const callee = unwrapParens(expr.expression)
      if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'freeze') return false
      const receiver = checker.getSymbolAtLocation(unwrapParens(callee.expression))
      const receiverDecl = receiver?.valueDeclaration
      if (!receiverDecl || !program.isSourceFileDefaultLibrary(receiverDecl.getSourceFile())) return false
      const decl = checker.getResolvedSignature(expr)?.declaration
      return Boolean(decl && program.isSourceFileDefaultLibrary(decl.getSourceFile()))
    }
    const unwrapCallBase = (node: any): { base: any; awaited: boolean } => {
      let base = unwrapAssertions(node)
      let awaited = false
      while (base) {
        if (ts.isAwaitExpression(base)) {
          awaited = true
          base = unwrapAssertions(base.expression)
        } else if (isObjectFreeze(base)) {
          base = unwrapAssertions(base.arguments[0])
        } else break
      }
      return { base, awaited }
    }
    const resolvedClassOf = (expr: any): any => {
      const cur = unwrapAssertions(expr)
      if (!cur) return undefined
      if (ts.isClassExpression(cur)) return cur
      if (!ts.isIdentifier(cur) && !ts.isPropertyAccessExpression(cur)) return undefined
      const decl = resolveAlias(checker.getSymbolAtLocation(cur))?.valueDeclaration
      if (!decl) return undefined
      if (ts.isClassLike(decl)) return decl
      if (ts.isVariableDeclaration(decl) && ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const && decl.initializer)
        return resolvedClassOf(decl.initializer)
      return undefined
    }
    const isPrivateMethod = (node: any): boolean =>
      ts.isPrivateIdentifier(node.name) ||
      Boolean(
        ts.canHaveModifiers?.(node) && ts.getModifiers(node)?.some((m: any) => m.kind === ts.SyntaxKind.PrivateKeyword),
      )
    const isSafeReceiverObjRef = (ref: any, prefixLen: number): boolean => {
      let node = ref
      let depth = 0
      while (node?.parent) {
        const p = node.parent
        if (
          ts.isParenthesizedExpression(p) ||
          ts.isNonNullExpression(p) ||
          ts.isAsExpression(p) ||
          ts.isTypeAssertionExpression(p) ||
          ts.isSatisfiesExpression(p)
        ) {
          node = p
          continue
        }
        if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === node) {
          depth++
          node = p
          continue
        }
        break
      }
      if (isWriteTarget(node)) return false
      if (depth > prefixLen) return true
      const p = node.parent
      return Boolean(
        p &&
        (ts.isVoidExpression(p) ||
          ts.isTypeOfExpression(p) ||
          (ts.isBinaryExpression(p) && SAFE_COMPARE_OPS.has(p.operatorToken.kind))),
      )
    }
    /** Whether a property on `receiverExpr` could have been overwritten or mutated via aliasing/Object.assign/reassignment. */
    const isReceiverPropMutated = (receiverExpr: any): boolean => {
      const cur = unwrapAssertions(receiverExpr)
      if (!cur) return true
      if (ts.isObjectLiteralExpression(cur) || ts.isNewExpression(cur) || cur.kind === ts.SyntaxKind.SuperKeyword)
        return false
      const { root, segs } = extractAccessSegments(cur)
      const resolved = resolveAccessRoot(root, segs)
      if (!resolved) return true
      const { symbol, decl } = resolved
      if (symbol.flags & ts.SymbolFlags.ValueModule || ts.isSourceFile(decl)) return false
      if (isMutableDecl(decl) || isAmbientDecl(decl) || isExportedDecl(decl)) return true
      if (resolved.segs.some((s) => s === undefined)) return true
      const scope = enclosingFunction(decl) ?? decl.getSourceFile?.()
      if (!scope) return true
      let mutated = false
      const walk = (node: any): void => {
        if (mutated || ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
        if (ts.isIdentifier(node) && !isDeclName(node) && resolveAlias(symbolOfExpr(node)) === symbol) {
          if (!isSafeReceiverObjRef(node, resolved.segs.length)) mutated = true
          return
        }
        ts.forEachChild(node, walk)
      }
      walk(scope.body ?? scope)
      return mutated
    }
    const canFollowClassMethod = (impl: any, callee: any): boolean => {
      if (!callee || !ts.isPropertyAccessExpression(callee)) return false
      const receiver = unwrapAssertions(callee.expression)
      if (!receiver) return false
      if (ts.isPrivateIdentifier(impl.name)) return true
      if (isStaticMember(impl)) return resolvedClassOf(receiver) === impl.parent && !isReceiverPropMutated(receiver)
      if (isPrivateMethod(impl)) return !isReceiverPropMutated(receiver)
      if (receiver.kind === ts.SyntaxKind.SuperKeyword) return true
      const concrete = unwrapAssertions(unwrapConst(receiver))
      return Boolean(
        concrete &&
        ts.isNewExpression(concrete) &&
        resolvedClassOf(concrete.expression) === impl.parent &&
        !isReceiverPropMutated(receiver),
      )
    }
    /** Resolves a symbol to its concrete function body when written in source (functions, overloads, const arrows, unmutated object methods, concrete class methods, default exports). */
    const calledSymbol = (symbol: any, seen = new Set<any>(), callee?: any): any => {
      const named = resolveAlias(symbol)
      if (!named) return undefined
      const impl = named.declarations?.find(
        (d: any) => (ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d)) && d.body,
      )
      if (impl) {
        if (ts.isMethodDeclaration(impl) && ts.isClassLike(impl.parent))
          return canFollowClassMethod(impl, callee) ? impl : undefined
        if (
          ts.isMethodDeclaration(impl) &&
          ts.isObjectLiteralExpression(impl.parent) &&
          callee &&
          ts.isPropertyAccessExpression(callee) &&
          isReceiverPropMutated(callee.expression)
        )
          return undefined
        return impl
      }
      const decl = named.valueDeclaration ?? named.declarations?.[0]
      if (!decl || seen.has(decl)) return undefined
      seen.add(decl)
      if (ts.isPropertyAssignment(decl) || ts.isShorthandPropertyAssignment(decl)) {
        if (
          ts.isObjectLiteralExpression(decl.parent) &&
          callee &&
          ts.isPropertyAccessExpression(callee) &&
          isReceiverPropMutated(callee.expression)
        )
          return undefined
        return ts.isPropertyAssignment(decl)
          ? calledFunction(decl.initializer, seen)
          : calledSymbol(checker.getShorthandAssignmentValueSymbol(decl), seen)
      }
      if (ts.isExportAssignment(decl)) return calledFunction(decl.expression, seen)
      if (!ts.isVariableDeclaration(decl) || !(ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) || !decl.initializer)
        return undefined
      return calledFunction(decl.initializer, seen)
    }
    /** Resolves a called expression to its concrete function body when written in source (including IIFEs and asserted const arrows). */
    const calledFunction = (expr: any, seen = new Set<any>()): any => {
      const cur = unwrapAssertions(expr)
      if (!cur) return undefined
      if (isInlineFn(cur)) return cur
      if (!ts.isIdentifier(cur) && !ts.isPropertyAccessExpression(cur)) return undefined
      return calledSymbol(checker.getSymbolAtLocation(cur), seen, cur)
    }
    const returnedExprsOf = (targetFn: any, seen = new Set<any>()): any[] => {
      if (!targetFn || seen.has(targetFn)) return []
      seen.add(targetFn)
      const out: any[] = []
      const collect = (expr: any): void => {
        const { base } = unwrapCallBase(expr)
        if (!base) return
        if (ts.isConditionalExpression(base)) {
          collect(base.whenTrue)
          collect(base.whenFalse)
          return
        }
        if (ts.isBinaryExpression(base)) {
          const op = base.operatorToken.kind
          if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
            collect(base.left)
            collect(base.right)
            return
          }
          if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.CommaToken) {
            collect(base.right)
            return
          }
        }
        if (ts.isCallExpression(base)) {
          const inner = calledFunction(base.expression)
          if (inner) {
            out.push(...returnedExprsOf(inner, seen))
            return
          }
        }
        out.push(base)
      }
      const walkBody = (node: any): void => {
        if (ts.isReturnStatement(node)) {
          if (node.expression) collect(node.expression)
          return
        }
        if (ts.isFunctionLike(node)) return
        ts.forEachChild(node, walkBody)
      }
      if (ts.isBlock(targetFn.body)) ts.forEachChild(targetFn.body, walkBody)
      else collect(targetFn.body)
      return out
    }
    const stringableMembers = (type: Type, seen = new Set<Type>()): Type[] =>
      real(type).filter((m) => {
        if (m.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.StringLike) || isEmptyObjectType(m))
          return true
        if (m.flags & INSTANTIABLE_FLAGS) {
          if (seen.has(m)) return true
          seen.add(m)
          const base = checker.getBaseConstraintOfType?.(m)
          return !base || stringableMembers(base, seen).length > 0
        }
        return false
      })
    const mayCarryAnswered = (made: Type, seen = new Set<Type>()): boolean => {
      if (made.flags & OPAQUE_FLAGS) return true
      if (made.isUnion()) return made.types.some((member: Type) => mayCarryAnswered(member, seen))
      if (made.isIntersection()) return made.types.every((member: Type) => mayCarryAnswered(member, seen))
      if (made.flags & INSTANTIABLE_FLAGS) {
        if (seen.has(made)) return true
        seen.add(made)
        const base = checker.getBaseConstraintOfType?.(made)
        return !base || mayCarryAnswered(base, seen)
      }
      const strIdx = checker.getIndexTypeOfType?.(made, ts.IndexKind.String)
      if (strIdx && Boolean(strIdx.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))) return true
      return isEmptyObjectType(made)
    }
    /**
     * Where a handler goes by what its function returns. The type of what it returns may say less than the values
     * do, whether it is given or worked out from them (of two values, one with a move and one that is the same
     * without it, the type worked out is the one without), and a move it leaves out is still made. Each value
     * returned is read for itself: each one a return may be, under a type it is said to be, what a `const` it names
     * was given (in this file or another), what a local mutable variable is assigned (including inside closures), and
     * what a helper function written in source returns. A `const` whose value is not written where it can be read (one
     * only declared) may be more than its type says: it goes where its type says, and anywhere where its type does not
     * say. What a function inside it returns is not what it returns. What one of `answers` returns is its answer, and
     * goes somewhere only as an answer that comes with a change: the change `answered` is given is read as a value
     * returned is.
     */
    const readWritten = (fn: any, at: Site, path: string, on: string, table: string): void => {
      const answering = table === 'answers'
      const listed = (): { to: Set<string>; unknown: boolean } => handlerAt(path, on, table)
      const anywhere = (reason: string, node: any): void => {
        at.anywhere = true
        listed().unknown = true
        if (reason.startsWith('dynamic move target in ') && hasDynamicNote(path, on)) return
        noteUncertain(reason, node)
      }
      const returned = new Set<any>()
      /** Of what is returned, each that is the change an answer comes with, each `const` kept where it is not read, and each unfollowed call/constructor (mapped to the call/new AST node for display). */
      const changes = new Set<any>()
      const keptElsewhere = new Set<any>()
      const unfollowedCalls = new Map<any, any>()
      const declaredTypes = new Map<any, Type[]>()
      const seenFns: [Set<any>, Set<any>] = [new Set<any>([fn]), new Set<any>()]
      const seenVars: [Set<any>, Set<any>] = [new Set<any>(), new Set<any>()]
      const seenConsts: [Set<any>, Set<any>] = [new Set<any>(), new Set<any>()]
      const seenProps: [Map<any, Set<string>>, Map<any, Set<string>>] = [new Map(), new Map()]
      /** Maps each followed generic helper's own type parameters to the concrete call-site type arguments (TS 5.9+); unmapped params fall back to `anywhere()`. */
      const substitutedParams = new Map<Type, Type[]>()
      const unmappedParams = new Set<Type>()
      const hasAnswerChange = (exprType: Type): boolean =>
        unwrap(exprType).some((made) => Boolean(made.getProperty?.('next') && made.getProperty?.('answer')))
      const recordTypeArgs = (callExpr: any, helper: any, isChange: boolean): void => {
        const helperSig = checker.getSignatureFromDeclaration(helper)
        const ownParams = helperSig?.getTypeParameters()
        if (!ownParams?.length) return
        if (
          answering &&
          !isChange &&
          !hasAnswerChange(checker.getTypeAtLocation(callExpr)) &&
          !hasAnswerChange(checker.getReturnTypeOfSignature(helperSig))
        )
          return
        const resolvedSig = checker.getResolvedSignature(callExpr)
        const getArgs = (checker as any).getTypeArgumentsForResolvedSignature as
          | ((sig: any) => readonly Type[] | undefined)
          | undefined
        const typeArgs = resolvedSig && getArgs?.call(checker, resolvedSig)
        if (resolvedSig?.declaration !== helper || !typeArgs || typeArgs.length !== ownParams.length) {
          for (const tp of ownParams) unmappedParams.add(tp)
          return
        }
        for (let i = 0; i < ownParams.length; i++) {
          const tp = ownParams[i]!
          const list = substitutedParams.get(tp) ?? []
          list.push(typeArgs[i]!)
          substitutedParams.set(tp, list)
        }
      }
      const isLocalScope = (owner: any, scopeFn: any): boolean =>
        Boolean(owner && (owner === scopeFn || isWithin(owner, fn) || seenFns[0].has(owner) || seenFns[1].has(owner)))
      const markPropSeen = (anchor: any, props: readonly (string | undefined)[], change: boolean): boolean => {
        const bucket = seenProps[change ? 1 : 0]
        const key = JSON.stringify(props)
        let seenForAnchor = bucket.get(anchor)
        if (seenForAnchor?.has(key)) return false
        if (!seenForAnchor) {
          seenForAnchor = new Set()
          bucket.set(anchor, seenForAnchor)
        }
        seenForAnchor.add(key)
        return true
      }
      const hasAnyType = (list: readonly Type[]): boolean =>
        list.flatMap(unwrap).some((m) => Boolean(m.flags & ts.TypeFlags.Any))
      const gatherFrom = (targetFn: any, change: boolean): void => {
        const gather = (node: any): void => {
          if (ts.isReturnStatement(node)) {
            if (node.expression) value(node.expression, change, targetFn)
            return
          }
          if (ts.isFunctionLike(node)) return
          ts.forEachChild(node, gather)
        }
        if (ts.isBlock(targetFn.body)) ts.forEachChild(targetFn.body, gather)
        else value(targetFn.body, change, targetFn)
      }
      const value = (expression: any, change: boolean, scopeFn: any): void => {
        if (returned.has(expression) && (!change || changes.has(expression))) return
        if (ts.isParenthesizedExpression(expression) || ts.isAwaitExpression(expression))
          value(expression.expression, change, scopeFn)
        else if (isObjectFreeze(expression)) value(expression.arguments[0], change, scopeFn)
        else if (ts.isConditionalExpression(expression)) {
          value(expression.whenTrue, change, scopeFn)
          value(expression.whenFalse, change, scopeFn)
        } else if (
          ts.isBinaryExpression(expression) &&
          [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(expression.operatorToken.kind)
        ) {
          value(expression.left, change, scopeFn)
          value(expression.right, change, scopeFn)
        }
        // What is left of `&&` is given back only when it is nothing, and what is left of a comma never.
        else if (
          ts.isBinaryExpression(expression) &&
          [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.CommaToken].includes(expression.operatorToken.kind)
        )
          value(expression.right, change, scopeFn)
        else {
          returned.add(expression)
          if (change) changes.add(expression)
          if (
            ts.isAsExpression(expression) ||
            ts.isTypeAssertionExpression(expression) ||
            ts.isSatisfiesExpression(expression) ||
            ts.isNonNullExpression(expression)
          )
            value(expression.expression, change, scopeFn)
          else if (ts.isCallExpression(expression)) followCall(expression, change, scopeFn)
          else if (ts.isNewExpression(expression)) unfollowedCalls.set(expression, expression)
          else {
            const kept = constOf(expression)
            if (kept?.initializer) followConst(expression, kept, change, scopeFn)
            // Ambient `declare const` has no initializer in a VariableStatement; a `for (const x of ...)` loop binding is read by its declared symbol type.
            else if (kept && ts.isVariableStatement(kept.parent.parent)) keptElsewhere.add(expression)
            else if (kept) {
              const sym = resolveAlias(symbolOfExpr(expression))
              if (sym) declaredTypes.set(expression, [checker.getTypeOfSymbolAtLocation(sym, kept)])
            } else if (ts.isIdentifier(expression)) followVar(expression, change, scopeFn)
            else if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression))
              followMutableProp(expression, change, scopeFn)
          }
        }
      }
      const followConst = (expression: any, kept: any, change: boolean, scopeFn: any): void => {
        const sym = resolveAlias(
          ts.isIdentifier(expression) ? symbolOfExpr(expression) : checker.getSymbolAtLocation(expression),
        )
        const owner = enclosingFunction(kept)
        const local = isLocalScope(owner, scopeFn)
        const initBase = unwrapAssertions(kept.initializer)
        const immutablePrimitive = Boolean(initBase && isFreshPrimitive(initBase))
        if (sym && !immutablePrimitive && !(local && isUnescapedLocalObject(sym, kept, owner, [])))
          declaredTypes.set(expression, [checker.getTypeOfSymbolAtLocation(sym, kept)])
        const bucket = seenConsts[change ? 1 : 0]
        if (bucket.has(kept)) return
        bucket.add(kept)
        value(kept.initializer, change, owner ?? scopeFn)
      }
      const followCall = (expression: any, change: boolean, scopeFn: any): void => {
        if (isAnswered(expression.expression)) {
          if (expression.arguments[1]) value(expression.arguments[1], true, scopeFn)
          return
        }
        const helper = calledFunction(expression.expression)
        if (!helper) {
          unfollowedCalls.set(expression, expression)
          return
        }
        recordTypeArgs(expression, helper, change)
        const bucket = seenFns[change ? 1 : 0]
        if (bucket.has(helper)) return
        bucket.add(helper)
        gatherFrom(helper, change)
      }
      const followOuterVar = (expression: any, symbol: any, decl: any, owner?: any): void => {
        const declared = checker.getTypeOfSymbolAtLocation(symbol, decl)
        const outerScope = owner ?? decl.getSourceFile?.()
        if (isAmbientDecl(decl) || isExportedDecl(decl) || !outerScope) {
          declaredTypes.set(expression, [declared])
          return
        }
        const { values, opaque } = localAssignments(symbol, decl, outerScope)
        const freshInit = Boolean(decl.initializer && isFreshContainer(decl.initializer, []))
        const mutated =
          opaque ||
          values.length > (decl.initializer ? 1 : 0) ||
          (!isPrimitiveOnlyType(declared) && (!freshInit || isBindingEscaped(symbol, outerScope)))
        if (mutated) declaredTypes.set(expression, [declared])
      }
      const followHelperReturnProps = (
        expression: any,
        helper: any,
        props: readonly (string | undefined)[],
        staticProps: readonly string[] | undefined,
        change: boolean,
      ): void => {
        if (!markPropSeen(helper, props, change)) return
        for (const ret of returnedExprsOf(helper)) {
          const lit = staticProps ? literalPropsAt(ret, staticProps) : []
          for (const p of lit) value(p, change, helper)
          const { base: retBase } = unwrapCallBase(ret)
          if (!retBase) continue
          if (!lit.length && (ts.isCallExpression(retBase) || ts.isNewExpression(retBase))) {
            unfollowedCalls.set(expression, retBase)
            continue
          }
          const retSegs = extractAccessSegments(retBase)
          const retResolved = resolveAccessRoot(retSegs.root, retSegs.segs)
          if (!retResolved || retResolved.segs.length) continue
          if (staticProps) {
            for (const w of directPropWrites(retResolved.symbol, staticProps, helper)) value(w, change, helper)
          }
          if (lit.length) continue
          if (isAmbientDecl(retResolved.decl)) keptElsewhere.add(expression)
          else if (retResolved.decl.initializer) {
            const { base: initBase } = unwrapCallBase(retResolved.decl.initializer)
            if (
              initBase &&
              ((ts.isCallExpression(initBase) && !calledFunction(initBase.expression)) || ts.isNewExpression(initBase))
            )
              unfollowedCalls.set(expression, initBase)
          }
        }
      }
      const followContainerProps = (
        expression: any,
        containerExpr: any,
        props: readonly (string | undefined)[],
        staticProps: readonly string[] | undefined,
        change: boolean,
        scopeFn: any,
        allowLit: boolean,
        seenContainers = new Set<any>(),
      ): void => {
        const { base } = unwrapCallBase(containerExpr)
        if (!base || seenContainers.has(base)) return
        seenContainers.add(base)
        if (ts.isCallExpression(base)) {
          const helper = calledFunction(base.expression)
          if (!helper) {
            unfollowedCalls.set(expression, base)
            return
          }
          recordTypeArgs(base, helper, change)
          followHelperReturnProps(expression, helper, props, staticProps, change)
          return
        }
        if (ts.isNewExpression(base)) {
          unfollowedCalls.set(expression, base)
          return
        }
        if (allowLit && staticProps) {
          const lits = literalPropsAt(base, staticProps)
          if (lits.length) {
            for (const p of lits) value(p, change, scopeFn)
            return
          }
        }
        const baseSegs = extractAccessSegments(base)
        const baseResolved = resolveAccessRoot(baseSegs.root, baseSegs.segs)
        if (!baseResolved) return
        if (isAmbientDecl(baseResolved.decl)) {
          keptElsewhere.add(expression)
          return
        }
        if (baseResolved.segs.length) return
        if (baseResolved.decl.initializer)
          followContainerProps(
            expression,
            baseResolved.decl.initializer,
            props,
            staticProps,
            change,
            enclosingFunction(baseResolved.decl) ?? scopeFn,
            allowLit,
            seenContainers,
          )
        if (staticProps) {
          for (const w of directPropWrites(baseResolved.symbol, staticProps, scopeFn))
            value(w, change, enclosingFunction(w) ?? scopeFn)
        }
      }
      const followConstBinding = (expression: any, symbol: any, decl: any, change: boolean, scopeFn: any): void => {
        const info = bindingRootAndPath(decl)
        if (!info) return
        const { rootDecl, props, defaults, isRest } = info
        const owner = enclosingFunction(rootDecl)
        const local = isLocalScope(owner, scopeFn)
        const declared = checker.getTypeOfSymbolAtLocation(symbol, decl)
        const staticProps = !isRest && props.every((s): s is string => s !== undefined) ? props : undefined
        const freshAndSafe = Boolean(
          local &&
          !isRest &&
          !defaults.length &&
          rootDecl.initializer &&
          isFreshContainer(rootDecl.initializer, props) &&
          !isBindingEscaped(symbol, owner, owner),
        )
        if (!freshAndSafe && !isPrimitiveOnlyType(declared)) declaredTypes.set(expression, [declared])
        const rootInit = rootDecl.initializer
        if (rootInit) {
          const { base } = unwrapCallBase(rootInit)
          if (base && ((ts.isCallExpression(base) && !calledFunction(base.expression)) || ts.isNewExpression(base)))
            unfollowedCalls.set(expression, base)
          else if (base) {
            const baseSegs = extractAccessSegments(base)
            const baseResolved = resolveAccessRoot(baseSegs.root, baseSegs.segs)
            if (baseResolved && isAmbientDecl(baseResolved.decl)) keptElsewhere.add(expression)
          }
        }
        const bucket = seenConsts[change ? 1 : 0]
        if (bucket.has(decl)) return
        bucket.add(decl)
        for (const defExpr of defaults) value(defExpr, change, owner ?? scopeFn)
        if (rootInit && !isRest)
          followContainerProps(
            expression,
            rootInit,
            props,
            staticProps,
            change,
            owner ?? scopeFn,
            mayHideMove(declared),
          )
      }
      const followMutableVar = (expression: any, symbol: any, decl: any, change: boolean, scopeFn: any): void => {
        const owner = enclosingFunction(decl)
        if (!isLocalScope(owner, scopeFn)) {
          followOuterVar(expression, symbol, decl, owner)
          return
        }
        const declared = checker.getTypeOfSymbolAtLocation(symbol, decl)
        const { values, opaque } = localAssignments(symbol, decl, owner)
        const freshInit = Boolean(
          ts.isVariableDeclaration(decl) && decl.initializer && isFreshContainer(decl.initializer, []),
        )
        const escapedInPlace = ts.isParameter(decl)
          ? !isPrimitiveOnlyType(declared) && (isBindingEscaped(symbol, owner, owner) || hasCallOrAwait(owner))
          : !isPrimitiveOnlyType(declared) && (!freshInit || isBindingEscaped(symbol, owner, owner))
        if (opaque || escapedInPlace) declaredTypes.set(expression, [declared])
        const bucket = seenVars[change ? 1 : 0]
        if (bucket.has(decl)) return
        bucket.add(decl)
        for (const assigned of values) value(assigned, change, owner)
        if (ts.isBindingElement(decl)) {
          const info = bindingRootAndPath(decl)
          if (info?.rootDecl.initializer && !info.isRest) {
            const staticProps = info.props.every((s): s is string => s !== undefined) ? info.props : undefined
            followContainerProps(
              expression,
              info.rootDecl.initializer,
              info.props,
              staticProps,
              change,
              owner,
              mayHideMove(declared),
            )
          }
        }
      }
      const followVar = (expression: any, change: boolean, scopeFn: any): void => {
        const symbol = resolveAlias(symbolOfExpr(expression))
        const decl = symbol?.valueDeclaration
        if (!decl) return
        if (ts.isBindingElement(decl) && !isMutableDecl(decl))
          followConstBinding(expression, symbol, decl, change, scopeFn)
        else if (isMutableDecl(decl)) followMutableVar(expression, symbol, decl, change, scopeFn)
      }
      const mayHideMove = (exprType: Type): boolean =>
        unwrap(exprType).some((made) => {
          const withChange = made.getProperty?.('next') && made.getProperty?.('answer')
          if (withChange) return real(typeOf(made.getProperty('next'))).some((n) => !n.getProperty?.('at'))
          return !(made.flags & ts.TypeFlags.Primitive) && !made.getProperty?.('at')
        })
      const followNonIdentifierProp = (
        expression: any,
        root: any,
        segs: readonly (string | undefined)[],
        change: boolean,
        scopeFn: any,
      ): void => {
        const { base, awaited } = unwrapCallBase(root)
        if (!base) return
        const staticSegs = segs.every((s): s is string => s !== undefined) ? segs : undefined
        const rootTypes = awaited ? unwrap(checker.getTypeAtLocation(base)) : [checker.getTypeAtLocation(base)]
        const types: Type[] = []
        let opaque = false
        for (const rt of rootTypes) {
          const res = declaredPropTypes(rt, segs)
          types.push(...res.types)
          if (res.opaque) opaque = true
        }
        followContainerProps(expression, root, segs, staticSegs, change, scopeFn, true)
        if (types.length) declaredTypes.set(expression, types)
        const alreadyAny = types.length ? hasAnyType(types) : hasAnyType([checker.getTypeAtLocation(expression)])
        if (alreadyAny) return
        if (opaque || !types.length) {
          anywhere(
            `could not statically read moves of ${where(path, on)} (property type could not be resolved)`,
            expression,
          )
        }
      }
      const followMutableProp = (expression: any, change: boolean, scopeFn: any): void => {
        const { root, segs } = extractAccessSegments(expression)
        const resolved = resolveAccessRoot(root, segs)
        if (!resolved) {
          followNonIdentifierProp(expression, root, segs, change, scopeFn)
          return
        }
        if (!resolved.segs.length) {
          if (isMutableDecl(resolved.decl)) followOuterVar(expression, resolved.symbol, resolved.decl)
          return
        }
        const props = resolved.segs
        const staticProps = props.every((s): s is string => s !== undefined) ? props : undefined
        const { symbol, decl, ownerFn } = resolved
        const owner = ownerFn ?? enclosingFunction(decl)
        const local = isLocalScope(owner, scopeFn)
        const initSource = ts.isObjectLiteralExpression(decl) ? decl : decl.initializer
        const initValues = staticProps && initSource ? literalPropsAt(initSource, staticProps) : []
        const rootType = ownerFn ? thisRootType(ownerFn, decl, root) : checker.getTypeOfSymbolAtLocation(symbol, decl)
        const { types, opaque } = declaredPropTypes(rootType, props)
        const canHideMove = opaque || !types.length || types.some(mayHideMove)
        if (isAmbientDecl(decl)) keptElsewhere.add(expression)
        if (!initValues.length && initSource) {
          const { base: initBase } = unwrapCallBase(initSource)
          if (
            initBase &&
            ((ts.isCallExpression(initBase) && !calledFunction(initBase.expression)) || ts.isNewExpression(initBase))
          )
            unfollowedCalls.set(expression, initBase)
        }
        if (local && isUnescapedLocalObject(symbol, decl, owner, props)) {
          if (initValues.length && canHideMove && markPropSeen(decl, props, change)) {
            for (const initExpr of initValues) value(initExpr, change, owner)
          }
          return
        }
        if (types.length) declaredTypes.set(expression, types)
        const alreadyAny = types.length ? hasAnyType(types) : hasAnyType([checker.getTypeAtLocation(expression)])
        if (alreadyAny) return
        if (opaque || !types.length) {
          anywhere(
            `could not statically read moves of ${where(path, on)} (property type could not be resolved)`,
            expression,
          )
        }
        if (!initValues.length && initSource && canHideMove)
          followContainerProps(expression, initSource, props, staticProps, change, owner ?? scopeFn, false)
        if (!staticProps || !markPropSeen(decl, props, change)) return
        if (local) {
          const scanScope = ownerFn && (ts.isObjectLiteralExpression(decl) || ts.isClassLike(decl)) ? decl : owner
          const writes = directPropWrites(symbol, staticProps, scanScope)
          for (const assigned of [...initValues, ...writes])
            value(assigned, change, enclosingFunction(assigned) ?? owner)
          return
        }
        if (!canHideMove) return
        const writes = directPropWrites(symbol, staticProps, scopeFn)
        if (fn !== scopeFn) writes.push(...directPropWrites(symbol, staticProps, fn))
        const outerScope = owner ?? decl.getSourceFile?.()
        if (outerScope && !isWithin(scopeFn, outerScope))
          writes.push(...directPropWrites(symbol, staticProps, outerScope))
        for (const assigned of [...initValues, ...writes])
          value(assigned, change, enclosingFunction(assigned) ?? scopeFn)
      }
      gatherFrom(fn, false)
      const recordAtType = (type: Type, expr: any, seen = new Set<Type>()): void => {
        for (const member of real(type)) {
          if (member.isStringLiteral()) {
            at.moves.add(member.value as string)
            listed().to.add(member.value as string)
          } else if (
            member.flags & ts.TypeFlags.TypeParameter &&
            !unmappedParams.has(member) &&
            substitutedParams.has(member)
          ) {
            if (seen.has(member)) continue
            seen.add(member)
            for (const arg of substitutedParams.get(member)!) recordAtType(arg, expr, seen)
          } else {
            anywhere(`dynamic move target in ${where(path, on)} (at is ${checker.typeToString(member)})`, expr)
          }
        }
      }
      const unfollowedReason = (expr: any): string => {
        const target = unfollowedCalls.get(expr) ?? expr
        return `could not statically read moves of ${where(path, on)} (unfollowed call ${
          ts.isNewExpression(target) ? `new ${shown(target.expression)}` : shown(target.expression)
        })`
      }
      const recordChangeMoves = (
        each: Type,
        mayBeMore: (type: Type) => boolean,
        expr: any,
        seen = new Set<Type>(),
      ): void => {
        if (each.flags & ts.TypeFlags.Any) {
          anywhere(`could not statically read moves of ${where(path, on)} (returns any)`, expr)
          return
        }
        if (each.flags & ts.TypeFlags.TypeParameter && !unmappedParams.has(each) && substitutedParams.has(each)) {
          if (seen.has(each)) return
          seen.add(each)
          for (const arg of substitutedParams.get(each)!) {
            for (const sub of unwrap(arg)) recordChangeMoves(sub, mayBeMore, expr, seen)
          }
          return
        }
        const next = each.getProperty?.('at')
        if (next) {
          recordAtType(typeOf(next), expr)
          return
        }
        const strIdx = checker.getIndexTypeOfType?.(each, ts.IndexKind.String)
        const strMembers = strIdx ? stringableMembers(strIdx) : []
        if (strMembers.length) {
          for (const sm of strMembers) recordAtType(sm, expr)
          return
        }
        if (declaredTypes.has(expr) && isOpaqueLeaf(each)) {
          anywhere(
            `could not statically read moves of ${where(path, on)} (type ${checker.typeToString(each)} could not be statically read)`,
            expr,
          )
          return
        }
        if (mayBeMore(each))
          anywhere(`could not statically read moves of ${where(path, on)} (value is declared elsewhere)`, expr)
        else if (unfollowedCalls.has(expr) && !(each.flags & ts.TypeFlags.Primitive)) {
          reliedOnCallType = true
          if (options?.strict) anywhere(unfollowedReason(expr), expr)
        }
      }
      for (const expression of returned) {
        // What a type that is no object says is all there is; any other may be said of a value that is more.
        const mayBeMore = (type: Type): boolean =>
          keptElsewhere.has(expression) && !(type.flags & ts.TypeFlags.Primitive)
        const exprTypes = declaredTypes.get(expression) ?? [checker.getTypeAtLocation(expression)]
        for (const made of exprTypes.flatMap(unwrap)) {
          if (made.flags & ts.TypeFlags.Any) {
            anywhere(`could not statically read moves of ${where(path, on)} (returns any)`, expression)
            continue
          }
          // An answer that comes with a change goes where the change does.
          const withChange = made.getProperty?.('next') && made.getProperty?.('answer')
          const change = changes.has(expression)
            ? [made]
            : withChange
              ? real(typeOf(made.getProperty('next')))
              : answering
                ? []
                : [made]
          if (!change.length && !withChange && mayBeMore(made))
            anywhere(`could not statically read moves of ${where(path, on)} (value is declared elsewhere)`, expression)
          else if (!change.length && !withChange && unfollowedCalls.has(expression) && mayCarryAnswered(made)) {
            reliedOnCallType = true
            if (options?.strict) anywhere(unfollowedReason(expression), expression)
          } else if (!change.length && !withChange && declaredTypes.has(expression) && mayCarryAnswered(made)) {
            anywhere(
              `could not statically read moves of ${where(path, on)} (type ${checker.typeToString(made)} could not be statically read)`,
              expression,
            )
          }
          for (const each of change) recordChangeMoves(each, mayBeMore, expression)
        }
      }
    }

    const recordArmedTargets = (target: any, resolvedTarget: any, at: Site): void => {
      const names: string[] = []
      if (ts.isStringLiteralLike(resolvedTarget)) {
        names.push(resolvedTarget.text)
      } else {
        for (const m of real(checker.getTypeAtLocation(target))) {
          if (m.isStringLiteral()) names.push(m.value as string)
        }
      }
      for (const armedName of names) {
        const targetKey = resolveTimer(at.state, armedName)
        if (targetKey) at.arms.add(targetKey)
      }
    }

    const scan = (inner: any, at: Site): void => {
      if (ts.isTypeNode(inner)) return
      if (!isDeclName(inner)) {
        const p = inner.parent
        if (verbOf(inner) === 'arm' && !(p && ts.isCallExpression(p) && p.expression === inner)) {
          noteUnreadArms(at, siteLabel(at), inner)
        } else if (
          ts.isBindingElement(inner) &&
          inner.dotDotDotToken &&
          ts.isObjectBindingPattern(p) &&
          isScopeReceiver(p)
        ) {
          // The rest of a scope taken apart holds whatever of it was not named, `arm` among it.
          noteUnreadArms(at, siteLabel(at), inner)
        } else if (
          ts.isIdentifier(inner) &&
          isScopeReceiver(inner) &&
          !(p && ts.isPropertyAccessExpression(p) && p.expression === inner) &&
          !(p && ts.isVariableDeclaration(p) && p.initializer === inner && ts.isObjectBindingPattern(p.name))
        ) {
          noteUnreadArms(at, siteLabel(at), inner)
        }
      }
      if (ts.isCallExpression(inner) && inner.arguments[0]) {
        const verb = verbOf(inner.expression)
        if (verb) {
          const target = inner.arguments[0]
          const resolvedTarget = unwrapConst(target)
          reachesSet.add(
            `${verb} ${isChildCall(resolvedTarget) ? `its ${resolvedTarget.arguments[0].getText()}` : target.getText()}`,
          )
          if (!hasStaticTarget(target)) {
            noteUncertain(`dynamic target in ${verb} ${target.getText()}`, inner)
            if (verb === 'arm') at.armsAround = true
          } else if (verb === 'arm') {
            recordArmedTargets(target, resolvedTarget, at)
          }
        }
      }
      ts.forEachChild(inner, (child: any) => scan(child, at))
    }

    const read = (returned: Type[], path: string, on: string, at: Site, table = '', node?: any): void => {
      const to = new Set<string>()
      let dynamicAt: string | undefined
      const entry = handlerAt(path, on, table)
      for (const value of returned) {
        if (value.flags & ts.TypeFlags.Any) {
          noteUncertain(`could not statically read moves of ${where(path, on)} (returns any)`, node)
          entry.unknown = true
        }
        const next = value.getProperty?.('at')
        if (!next) continue
        const atType = typeOf(next)
        for (const member of real(atType)) {
          if (member.isStringLiteral()) to.add(member.value as string)
          else dynamicAt = checker.typeToString(atType)
        }
      }
      if (dynamicAt !== undefined) {
        if (!hasDynamicNote(path, on))
          noteUncertain(`dynamic move target in ${where(path, on)} (at is ${dynamicAt})`, node)
        at.anywhere = true
        entry.unknown = true
      }
      for (const target of to) {
        at.moves.add(target)
        entry.to.add(target)
      }
    }

    const walk = (level: Type, path: string, depth = 1): void => {
      const here = handlersIn(path)
      for (const property of level.getProperties()) {
        const kinds = real(typeOf(property))
        const type = kinds[0]
        if (!type) continue
        if (property.name === 'on' || property.name === 'internal') {
          for (const handler of type.getProperties()) {
            takes.add(handler.name)
            const returned = returnedBy(real(typeOf(handler))[0], here)
            if (returned) read(returned, path, handler.name, here, property.name, handler.valueDeclaration)
          }
        } else if (property.name === 'answers') {
          const askNames: string[] = []
          for (const handler of type.getProperties()) {
            askNames.push(handler.name)
            takes.add(handler.name)
            answers.push(where(path, handler.name))
            const returned = returnedBy(real(typeOf(handler))[0], here) ?? []
            const label = `${handler.name} (answering)`
            if (returned.some((value: Type) => value.flags & ts.TypeFlags.Any)) {
              here.anywhere = true
              handlerAt(path, label, 'answers').unknown = true
              noteUncertain(
                `could not statically read moves of ${where(path, label)} (returns any)`,
                handler.valueDeclaration,
              )
            }
            const changes = returned.filter(
              (value: Type) => value.getProperty?.('next') && value.getProperty?.('answer'),
            )
            const nexts = changes.flatMap((value: Type) => real(typeOf(value.getProperty('next'))))
            if (nexts.some((next: Type) => next.flags & ts.TypeFlags.Any)) here.anywhere = true
            if (changes.length) read(nexts, path, label, here, 'answers', handler.valueDeclaration)
          }
          if (askNames.length) answersByPath.set(path, askNames)
        } else if (property.name === 'run') {
          working.add(path)
          const returned = returnedBy(type, here) ?? []
          if (returned.length) read(returned, path, WORK, here, '', property.valueDeclaration)
        } else if (property.name === 'failed') {
          const failed = failedIn(path)
          const returned = returnedBy(type, failed)
          if (returned) read(returned, path, '(its work fails)', failed, '', property.valueDeclaration)
        } else if (property.name === 'listen') {
          working.add(path)
        } else if (property.name === 'initial') {
          const staticInitial = kinds.every((kind: Type) => kind.isStringLiteral())
          if (!staticInitial)
            noteUncertain(`could not statically read ${where(path, 'initial')}`, property.valueDeclaration)
          initialOf.set(path, staticInitial ? kinds.map((kind: Type) => kind.value as string) : 'any')
        } else if (property.name === 'states') {
          for (const inner of type.getProperties()) {
            const innerType = real(typeOf(inner))[0]
            if (innerType && depth < DEEPEST) walk(innerType, join(path, inner.name), depth + 1)
          }
        }
      }
    }
    walk(def, '')

    const text = (node: any): string => (ts.isStringLiteralLike(node) ? node.text : node.getText())
    /** Whether what is called is the `answered` of this package, by whatever name it was imported under. */
    const isAnswered = (callee: any): boolean => {
      const decl = resolveAlias(checker.getSymbolAtLocation(unwrapParens(callee)))?.valueDeclaration
      return Boolean(
        decl && ts.isFunctionDeclaration(decl) && decl.name?.text === 'answered' && decl.getSourceFile() === library,
      )
    }
    /** Whether what is written there is `undefined`, however it is written. */
    const isUndefined = (node: any): boolean => Boolean(checker.getTypeAtLocation(node).flags & ts.TypeFlags.Undefined)
    /**
     * The one function a name is, where that is read off its own code: a function declared with its body, or a
     * `const` given no type that is a function written out, or the name of one. A type written beside a name may
     * say less than its function returns, and so may the type of one chosen between two.
     */
    const namedFunction = (symbol: any, seen = new Set<any>()): any => {
      const named = resolveAlias(symbol)
      const decl = named?.valueDeclaration
      if (!decl || seen.has(decl)) return undefined
      seen.add(decl)
      if (ts.isFunctionDeclaration(decl)) return decl.body ? decl : undefined
      if (
        !ts.isVariableDeclaration(decl) ||
        !(ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) ||
        decl.type ||
        !decl.initializer
      )
        return undefined
      const made = unwrapParens(decl.initializer)
      return isInlineFn(made)
        ? made
        : ts.isIdentifier(made)
          ? namedFunction(checker.getSymbolAtLocation(made), seen)
          : undefined
    }
    /**
     * What a handler leaves unread by how it is written, and the function it is where that is known. One written out
     * here leaves nothing. The name of a function leaves what it arms, since its code is elsewhere. Anything else
     * (either of two, what a call gives back), and a name whose type may say less than its function returns, leaves
     * where it goes as well: it is `UNREAD`. So does a method with no body yet. `undefined` written where a handler
     * goes is no handler, and leaves nothing.
     */
    const unreadBy = (written: any, at: Site, moves = true, armLabel?: string): any => {
      const value = ts.isMethodDeclaration(written)
        ? undefined
        : ts.isShorthandPropertyAssignment(written)
          ? written.name
          : unwrapParens(ts.isPropertyAssignment(written) ? written.initializer : written)
      if (!value) {
        if (written.body) return written
      } else if (isInlineFn(value)) return value
      else if (isUndefined(value)) return undefined
      at.armsAround = true
      const symbol = !value
        ? undefined
        : ts.isShorthandPropertyAssignment(written)
          ? checker.getShorthandAssignmentValueSymbol(written)
          : ts.isIdentifier(value)
            ? checker.getSymbolAtLocation(value)
            : undefined
      const fn = namedFunction(symbol)
      if (fn || !moves) {
        if (armLabel !== undefined) noteUnreadArms(at, armLabel, written)
        return fn
      }
      at.anywhere = true
      return UNREAD
    }
    /**
     * A handler, where the definition names it: what it leaves unread, and where it goes by what it returns. `on` is
     * what it is listed under in the state at `path`, and `table` the table it is an entry of, where it is of one.
     */
    const handler = (written: any, at: Site, path: string, on: string, table = ''): void => {
      const fn = unreadBy(written, at, true, where(path, on))
      if (fn === UNREAD) {
        handlerAt(path, on, table).unknown = true
        noteUncertain(`could not statically read ${where(path, on)}`, written)
      } else if (fn) {
        readWritten(fn, at, path, on, table)
        // An ask's handler is not read for this: its state is still the case when whoever asked has gone, and what
        // it goes on to do then is its own to do.
        if (on === WORK) waitsOf(fn, path ? `work in ${path}` : 'work')
      }
    }
    /** An expression with what is written around it and changes nothing taken off: brackets, and what it is said to be. */
    const bare = (node: any): any => {
      let cur = node
      while (
        cur &&
        (ts.isParenthesizedExpression(cur) ||
          ts.isAsExpression(cur) ||
          ts.isNonNullExpression(cur) ||
          ts.isSatisfiesExpression(cur))
      )
        cur = cur.expression
      return cur
    }
    const mayBeThenable = (expr: any): boolean =>
      members(checker.getTypeAtLocation(expr)).some(
        (given: Type) => Boolean(given.flags & ts.TypeFlags.Any) || Boolean(given.getProperty?.('then')),
      )
    const isPromiseReject = (written: any): boolean => {
      if (!written) return false
      const expr = bare(written)
      if (!ts.isCallExpression(expr)) return false
      const called = bare(expr.expression)
      return (
        ts.isPropertyAccessExpression(called) &&
        ts.isIdentifier(bare(called.expression)) &&
        bare(called.expression).text === 'Promise' &&
        called.name.text === 'reject'
      )
    }
    const resolveFn = (written: any): any => {
      const expr = bare(written)
      return isInlineFn(expr)
        ? expr
        : ts.isIdentifier(expr)
          ? namedFunction(checker.getSymbolAtLocation(expr))
          : undefined
    }
    const isAsyncFn = (fn: any): boolean =>
      Boolean(fn.modifiers?.some((m: any) => m.kind === ts.SyntaxKind.AsyncKeyword))
    /**
     * Whether what follows a wait waits for nothing itself: nothing, or a function whose every way of being called gives
     * no promise, written out or named. One typed `any`, or that may give a promise, may wait for anything.
     */
    const atOnce = (written: any): boolean => {
      if (isUndefined(bare(written))) return true
      const signatures = members(checker.getTypeAtLocation(written)).flatMap((each: Type) => each.getCallSignatures())
      return (
        signatures.length > 0 &&
        signatures.every((signature: any) =>
          members(checker.getReturnTypeOfSignature(signature)).every(
            (given: Type) => !(given.flags & ts.TypeFlags.Any) && !given.getProperty?.('then'),
          ),
        )
      )
    }
    /** Whether a name is the scope's own member, or one taken off it: what it does for a state that was left is nothing. */
    const ofScope = (callee: any): boolean => {
      const named = bare(callee)
      if (ts.isPropertyAccessExpression(named)) return isScopeReceiver(named.expression)
      return ts.isIdentifier(named) && isScopeBinding(checker.getSymbolAtLocation(named)?.valueDeclaration)
    }
    const isNullishLiteral = (expr: any): boolean => isUndefined(expr) || expr.kind === ts.SyntaxKind.NullKeyword
    /** Whether a block is left by every way through it: it ends in a `throw` or a `return`, or in an `if` both of whose sides do. */
    const leaves = (statement: any): boolean => {
      if (!statement) return false
      if (ts.isThrowStatement(statement) || ts.isReturnStatement(statement)) return true
      if (ts.isBlock(statement)) return leaves(statement.statements.at(-1))
      return ts.isIfStatement(statement) && leaves(statement.thenStatement) && leaves(statement.elseStatement)
    }
    /**
     * Whether what is handed this says what it says through the scope: the scope itself, or one of its kernel-guarded
     * action/wait members (excluding read-only members like `signal`, `data`, `now`, `snapshot`, `read`, `child`).
     */
    const speaksThrough = (given: any): boolean =>
      isScopeReceiver(given) || Boolean(memberOf(bare(given), SCOPE_ACTIONS))
    const isSignalExpr = (expr: any): boolean => {
      const e = bare(expr)
      return memberOf(e, SIGNAL_ONLY) === 'signal' || checker.getTypeAtLocation(e)?.symbol?.name === 'AbortSignal'
    }
    const isSignalAborted = (expr: any): boolean => {
      const e = bare(expr)
      return ts.isPropertyAccessExpression(e) && e.name.text === 'aborted' && isSignalExpr(e.expression)
    }
    const isThrowIfAborted = (expr: any): boolean => {
      const e = bare(expr)
      return (
        ts.isCallExpression(e) &&
        ts.isPropertyAccessExpression(bare(e.expression)) &&
        bare(e.expression).name.text === 'throwIfAborted' &&
        isSignalExpr(bare(e.expression).expression)
      )
    }
    const isCancelledClass = (expr: any): boolean =>
      resolveAlias(checker.getSymbolAtLocation(bare(expr)))?.name === 'Cancelled'
    const cancelledLeaf =
      (errSym: any) =>
      (node: any): boolean =>
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword &&
        isCancelledClass(node.right) &&
        (!errSym || checker.getSymbolAtLocation(bare(node.left)) === errSym)
    type Polarity = 'positive' | 'negative' | 'mixed' | undefined
    const polarityOf = (expr: any, leaf: (node: any) => boolean): Polarity => {
      const e = bare(expr)
      if (leaf(e)) return 'positive'
      if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) {
        const inner = polarityOf(e.operand, leaf)
        return inner === 'positive' ? 'negative' : inner === 'negative' ? 'positive' : inner
      }
      if (ts.isBinaryExpression(e)) {
        if (e.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
          const l = polarityOf(e.left, leaf),
            r = polarityOf(e.right, leaf)
          if ((l === 'positive' || r === 'positive') && l !== 'negative' && r !== 'negative') return 'positive'
          if (l === 'negative' && r === 'negative') return 'negative'
          return l || r ? 'mixed' : undefined
        }
        if (e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
          const l = polarityOf(e.left, leaf),
            r = polarityOf(e.right, leaf)
          if ((l === 'negative' || r === 'negative') && l !== 'positive' && r !== 'positive') return 'negative'
          if (l === 'positive' && r === 'positive') return 'positive'
          return l || r ? 'mixed' : undefined
        }
      }
      return undefined
    }
    /**
     * 3-valued control-flow outcome for a statement inside a rejection callback when cancellation arrives:
     * - `'throws'`: always exits by throwing (or returning `Promise.reject(...)`).
     * - `'returns'`: a reachable path can return normally, swallowing cancellation.
     * - `'falls'`: may fall through to the next statement without throwing or returning.
     */
    type CancelOutcome = 'throws' | 'returns' | 'falls'
    const cancelOutcome = (stmt: any, errSym: any, acceptCancelled: boolean): CancelOutcome => {
      if (!stmt) return 'falls'
      if (ts.isThrowStatement(stmt)) return 'throws'
      if (ts.isReturnStatement(stmt)) return isPromiseReject(stmt.expression) ? 'throws' : 'returns'
      if (ts.isExpressionStatement(stmt)) return isThrowIfAborted(stmt.expression) ? 'throws' : 'falls'
      if (ts.isBlock(stmt)) {
        for (const s of stmt.statements) {
          const out = cancelOutcome(s, errSym, acceptCancelled)
          if (out !== 'falls') return out
        }
        return 'falls'
      }
      if (ts.isIfStatement(stmt)) {
        const aborted = polarityOf(stmt.expression, isSignalAborted)
        if (aborted === 'positive') return cancelOutcome(stmt.thenStatement, errSym, acceptCancelled)
        if (aborted === 'negative')
          return stmt.elseStatement ? cancelOutcome(stmt.elseStatement, errSym, acceptCancelled) : 'falls'
        if (acceptCancelled && errSym !== undefined) {
          const cancelled = polarityOf(stmt.expression, cancelledLeaf(errSym))
          if (cancelled === 'positive') return cancelOutcome(stmt.thenStatement, errSym, acceptCancelled)
          if (cancelled === 'negative')
            return stmt.elseStatement ? cancelOutcome(stmt.elseStatement, errSym, acceptCancelled) : 'falls'
        }
        const thenOut = cancelOutcome(stmt.thenStatement, errSym, acceptCancelled)
        const elseOut = stmt.elseStatement ? cancelOutcome(stmt.elseStatement, errSym, acceptCancelled) : 'falls'
        if (thenOut === 'throws' && elseOut === 'throws') return 'throws'
        if (thenOut === 'returns' || elseOut === 'returns') return 'returns'
        return 'falls'
      }
      if (ts.isSwitchStatement(stmt)) {
        let hasDefault = false
        let allThrow = true
        for (const clause of stmt.caseBlock.clauses) {
          if (ts.isDefaultClause(clause)) hasDefault = true
          let clauseOut: CancelOutcome = 'falls'
          for (const s of clause.statements) {
            const out = cancelOutcome(s, errSym, acceptCancelled)
            if (out !== 'falls') {
              clauseOut = out
              break
            }
          }
          if (clauseOut === 'returns') return 'returns'
          if (clause.statements.length > 0 && clauseOut !== 'throws') allThrow = false
        }
        return hasDefault && allThrow ? 'throws' : 'falls'
      }
      if (ts.isTryStatement(stmt)) {
        if (stmt.finallyBlock) {
          const fin = cancelOutcome(stmt.finallyBlock, errSym, acceptCancelled)
          if (fin !== 'falls') return fin
        }
        const tried = cancelOutcome(stmt.tryBlock, errSym, acceptCancelled)
        if (!stmt.catchClause) return tried
        const caught = cancelOutcome(stmt.catchClause.block, errSym, acceptCancelled)
        if (tried === 'throws') return caught
        if (tried === 'returns' || caught === 'returns') return 'returns'
        return 'falls'
      }
      if (ts.isIterationStatement(stmt, false)) {
        const body = cancelOutcome(stmt.statement, errSym, acceptCancelled)
        if (body === 'returns') return 'returns'
        return ts.isDoStatement(stmt) && body === 'throws' ? 'throws' : 'falls'
      }
      return 'falls'
    }
    /**
     * Whether a `.catch(handler)` / `.then(ok, handler)` rejection callback always rethrows (or returns
     * `Promise.reject(...)`) on every path reachable when the state has exited.
     */
    const rethrowsOnCancel = (written: any, acceptCancelled: boolean): boolean => {
      const handlerFn = resolveFn(written)
      if (!handlerFn?.body || isAsyncFn(handlerFn)) return false
      if (!ts.isBlock(handlerFn.body)) return isPromiseReject(handlerFn.body)
      const param = handlerFn.parameters?.[0]?.name
      const errSym = param && ts.isIdentifier(param) ? checker.getSymbolAtLocation(param) : undefined
      return cancelOutcome(handlerFn.body, errSym, acceptCancelled) === 'throws'
    }
    /**
     * 4-state algebraic classification of an awaited expression:
     * - `'owned'`: bound to the work's scope and rejects with `Cancelled` when the state leaves.
     * - `'any'`: `Promise.any` over owned waits — rejects with `AggregateError` (not `Cancelled`) when the state leaves.
     * - `'swallowed'`: bound to the work's scope, but a combinator (`Promise.allSettled`) or rejection handler (`.catch` /
     *   2-arg `.then`) can swallow cancellation and resolve normally.
     * - `'external'`: waits on something outside the scope (or empty combinator / unowned continuation).
     */
    type WaitKind = 'owned' | 'any' | 'swallowed' | 'external'
    const combineKinds = (kinds: readonly WaitKind[]): WaitKind =>
      kinds.includes('external')
        ? 'external'
        : kinds.includes('swallowed')
          ? 'swallowed'
          : kinds.includes('any')
            ? 'any'
            : 'owned'
    const callbackWaitKind = (written: any, seen: Set<any>): WaitKind => {
      if (!written || isNullishLiteral(bare(written)) || atOnce(written)) return 'owned'
      const handlerFn = resolveFn(written)
      if (!handlerFn?.body || isAsyncFn(handlerFn) || seen.has(handlerFn)) return 'external'
      const next = new Set(seen)
      next.add(handlerFn)
      const returns: any[] = []
      if (!ts.isBlock(handlerFn.body)) {
        returns.push(handlerFn.body)
      } else {
        const collect = (node: any): void => {
          if (ts.isFunctionLike(node)) return
          if (ts.isReturnStatement(node)) {
            returns.push(node.expression)
            return
          }
          ts.forEachChild(node, collect)
        }
        collect(handlerFn.body)
      }
      if (returns.length === 0) return 'owned'
      const kinds: WaitKind[] = []
      for (const ret of returns) {
        if (!ret || isPromiseReject(ret) || !mayBeThenable(ret)) kinds.push('owned')
        else kinds.push(classifyWait(ret, next))
      }
      return combineKinds(kinds)
    }
    const classifyWait = (written: any, seen = new Set<any>()): WaitKind => {
      const expr = bare(written)
      if (ts.isConditionalExpression(expr))
        return combineKinds([classifyWait(expr.whenTrue, seen), classifyWait(expr.whenFalse, seen)])
      if (ts.isIdentifier(expr)) {
        const decl = constOf(expr)
        if (!decl?.initializer || seen.has(decl)) return 'external'
        const next = new Set(seen)
        next.add(decl)
        return classifyWait(decl.initializer, next)
      }
      if (!ts.isCallExpression(expr)) return 'external'
      if (memberOf(bare(expr.expression), WAITS)) return 'owned'
      // What is handed the scope, or one of its waits, waits through it: what it does with them is not read here.
      if (expr.arguments.some((given: any) => isScopeReceiver(given) || memberOf(bare(given), WAITS))) return 'owned'
      const called = bare(expr.expression)
      if (!ts.isPropertyAccessExpression(called)) return 'external'
      const of = bare(called.expression)
      if (ts.isIdentifier(of) && of.text === 'Promise' && COMBINATORS.has(called.name.text)) {
        const list = expr.arguments[0] && bare(expr.arguments[0])
        if (!list || !ts.isArrayLiteralExpression(list) || list.elements.length === 0) return 'external'
        const kinds: WaitKind[] = []
        for (const one of list.elements) {
          if (ts.isSpreadElement(one)) return 'external'
          kinds.push(classifyWait(one, seen))
        }
        if (kinds.includes('external')) return 'external'
        if (called.name.text === 'allSettled') return 'swallowed'
        if (kinds.includes('swallowed')) return 'swallowed'
        if (called.name.text === 'any') return 'any'
        return kinds.includes('any') ? 'any' : 'owned'
      }
      if (called.name.text === 'finally') {
        const base = classifyWait(of, seen)
        if (base === 'external') return 'external'
        return combineKinds([base, callbackWaitKind(expr.arguments[0], seen)])
      }
      if (called.name.text === 'then' || called.name.text === 'catch') {
        const base = classifyWait(of, seen)
        if (base === 'external') return 'external'
        const ok = called.name.text === 'then' ? expr.arguments[0] : undefined
        const rej =
          called.name.text === 'catch' ? expr.arguments[0] : expr.arguments.length > 1 ? expr.arguments[1] : undefined
        const kinds: WaitKind[] = [base]
        if (ok && !isNullishLiteral(bare(ok))) kinds.push(callbackWaitKind(ok, seen))
        if (rej && !isNullishLiteral(bare(rej))) {
          if (base === 'swallowed' || !rethrowsOnCancel(rej, base === 'owned')) kinds.push('swallowed')
          kinds.push(callbackWaitKind(rej, seen))
        }
        return combineKinds(kinds)
      }
      return 'external'
    }
    const endsWithScope = (kind: WaitKind): boolean => kind === 'owned' || kind === 'any'
    /** After this nothing of the work is done for a state that was left: it is left itself, or waits through its scope. */
    const SAFE = Symbol('safe')
    /** Leaves the immediately enclosing loop or switch without wrapping around (`break`). */
    const BREAK = Symbol('break')
    /** Stops scanning dead statements in the current block while still wrapping around the enclosing loop (`continue`). */
    const CONTINUE = Symbol('continue')
    /**
     * What a state's work, written out, does that the kernel cannot take back after a wait that is not its scope's to
     * end. An `await` of anything but a wait of its scope goes on when what it waited for ends, whether or not the
     * state was left, and what the work says through its scope then does nothing. What it does for its effect is
     * done: a call whose value is dropped, or something outside it written to. That is said, with the first such thing,
     * unless the work first waits through its scope, is left by an `if` that asks whether it was `aborted` or by
     * `throwIfAborted()`, or ends. What is done inside an `if` that asks is done knowing, and is not said; nor is
     * what is handed something of the scope's, which does what it does through it.
     * What it does in a `finally` is what it does as it ends and is not said, and a function inside it has its own.
     */
    const waitsOf = (fn: any, who: string): void => {
      const inside = (node: any): boolean =>
        node.getSourceFile() === fn.getSourceFile() && node.pos >= fn.pos && node.end <= fn.end
      /** Whether a wait of the scope's own may be awaited somewhere in this, and whether any is a `Promise.any` (rejecting with `AggregateError`, not `Cancelled`). */
      const mayWaitKind = (node: any): 'any' | 'owned' | undefined => {
        if (ts.isFunctionLike(node)) return undefined
        let found: 'any' | 'owned' | undefined
        if (ts.isAwaitExpression(node)) {
          const kind = classifyWait(node.expression)
          if (kind === 'any') return 'any'
          if (kind === 'owned') found = 'owned'
        }
        ts.forEachChild(node, (child: any) => {
          const inner = mayWaitKind(child)
          if (inner === 'any') found = 'any'
          else if (inner === 'owned' && found === undefined) found = 'owned'
        })
        return found
      }
      /** Whether this unconditionally awaits a wait of the scope's own (does not treat short-circuited branches as unconditional). */
      const mustWaitOwn = (node: any): boolean => {
        if (ts.isFunctionLike(node)) return false
        if (ts.isAwaitExpression(node))
          return endsWithScope(classifyWait(node.expression)) || mustWaitOwn(node.expression)
        if (ts.isConditionalExpression(node))
          return mustWaitOwn(node.condition) || (mustWaitOwn(node.whenTrue) && mustWaitOwn(node.whenFalse))
        if (
          ts.isBinaryExpression(node) &&
          (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
            node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
            node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
            node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
            node.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken ||
            node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken)
        )
          return mustWaitOwn(node.left)
        if (ts.isIfStatement(node))
          return (
            mustWaitOwn(node.expression) ||
            (mustWaitOwn(node.thenStatement) && Boolean(node.elseStatement && mustWaitOwn(node.elseStatement)))
          )
        if (ts.isIterationStatement(node, false))
          return ts.isDoStatement(node)
            ? mustWaitOwn(node.statement)
            : Boolean(node.expression && mustWaitOwn(node.expression))
        if (ts.isSwitchStatement(node)) return mustWaitOwn(node.expression)
        return Boolean(ts.forEachChild(node, (child: any) => mustWaitOwn(child) || undefined))
      }
      const isLocalTarget = (target: any): boolean => {
        let root = bare(target)
        while (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)) root = bare(root.expression)
        const declared = ts.isIdentifier(root) ? (checker.getSymbolAtLocation(root)?.declarations ?? []) : []
        return Boolean(declared.length && declared.every(inside))
      }
      /** What an expression written as a statement is done for, where that is something the kernel cannot take back. */
      const doneFor = (written: any): any => {
        let expr = bare(written)
        while (ts.isVoidExpression(expr) || ts.isAwaitExpression(expr)) expr = bare(expr.expression)
        // What is handed something of the scope's does what it does through the scope.
        if (ts.isCallExpression(expr) || ts.isNewExpression(expr))
          return ofScope(expr.expression) || expr.arguments?.some(speaksThrough) ? undefined : expr
        if (
          ts.isBinaryExpression(expr) &&
          expr.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          expr.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        ) {
          return isLocalTarget(expr.left) ? undefined : expr
        }
        if (ts.isDeleteExpression(expr)) return isLocalTarget(expr.expression) ? undefined : expr
        if (
          (ts.isPrefixUnaryExpression(expr) || ts.isPostfixUnaryExpression(expr)) &&
          (expr.operator === ts.SyntaxKind.PlusPlusToken || expr.operator === ts.SyntaxKind.MinusMinusToken)
        ) {
          return isLocalTarget(expr.operand) ? undefined : expr
        }
        return undefined
      }
      const isControl = (value: any): boolean => value === SAFE || value === BREAK || value === CONTINUE
      /** The first thing these statements do that cannot be taken back, `SAFE` where nothing after them can be, or neither. */
      const first = (statements: readonly any[], catchSym?: any): any => {
        for (const statement of statements) {
          const found = within(statement, catchSym)
          if (found === BREAK) return BREAK
          if (found === CONTINUE) return undefined
          if (found !== undefined) return found
        }
        return undefined
      }
      const within = (statement: any, catchSym?: any): any => {
        if (ts.isBlock(statement)) return first(statement.statements, catchSym)
        if (ts.isBreakStatement(statement)) return BREAK
        if (ts.isContinueStatement(statement)) return CONTINUE
        if (ts.isIfStatement(statement)) {
          if (mustWaitOwn(statement.expression)) return SAFE
          const aborted = polarityOf(statement.expression, isSignalAborted)
          if (aborted === 'positive') return leaves(statement.thenStatement) ? SAFE : undefined
          if (aborted === 'negative')
            return statement.elseStatement && leaves(statement.elseStatement) ? SAFE : undefined
          if (aborted === 'mixed') return undefined
          if (catchSym !== undefined) {
            const cancelled = polarityOf(statement.expression, cancelledLeaf(catchSym))
            if (cancelled === 'positive') return leaves(statement.thenStatement) ? SAFE : undefined
            if (cancelled === 'negative')
              return statement.elseStatement && leaves(statement.elseStatement) ? SAFE : undefined
          }
          const then = within(statement.thenStatement, catchSym)
          const otherwise = statement.elseStatement ? within(statement.elseStatement, catchSym) : undefined
          if (then !== undefined && !isControl(then)) return then
          if (otherwise !== undefined && !isControl(otherwise)) return otherwise
          return then === SAFE && otherwise === SAFE ? SAFE : undefined
        }
        if (ts.isSwitchStatement(statement)) {
          if (mustWaitOwn(statement.expression)) return SAFE
          let hasDefault = false
          let allSafe = true
          for (const clause of statement.caseBlock.clauses) {
            if (ts.isDefaultClause(clause)) hasDefault = true
            const found = first(clause.statements, catchSym)
            if (found !== undefined && !isControl(found)) return found
            if (clause.statements.length > 0 && found !== SAFE) allSafe = false
          }
          return hasDefault && allSafe ? SAFE : undefined
        }
        if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) return SAFE
        if (ts.isTryStatement(statement)) {
          const tried = within(statement.tryBlock, catchSym)
          if (tried !== undefined && !isControl(tried)) return tried
          const caught = statement.catchClause ? within(statement.catchClause.block, catchSym) : undefined
          if (caught !== undefined && !isControl(caught)) return caught
          return tried === SAFE && (!statement.catchClause || caught === SAFE) ? SAFE : undefined
        }
        if (ts.isIterationStatement(statement, false)) {
          if (mustWaitOwn(statement)) return SAFE
          const done = within(statement.statement, catchSym)
          return isControl(done) ? undefined : done
        }
        if (ts.isVariableStatement(statement)) {
          if (mustWaitOwn(statement)) return SAFE
          for (const decl of statement.declarationList.declarations) {
            if (!decl.initializer) continue
            const mut = doneFor(decl.initializer)
            if (mut && !ts.isCallExpression(mut) && !ts.isNewExpression(mut)) return mut
          }
          return undefined
        }
        if (mustWaitOwn(statement)) return SAFE
        if (!ts.isExpressionStatement(statement)) return undefined
        // `signal.throwIfAborted()` leaves the work, as an `if` that asks does.
        return isThrowIfAborted(statement.expression) ? SAFE : doneFor(statement.expression)
      }
      /** What the work goes on to do after a place in it, that cannot be taken back. */
      const goesOnTo = (from: any): any => {
        const awaitedExpr = ts.isAwaitExpression(from) ? bare(from.expression) : bare(from)
        let broke = false
        for (let node = from; node !== fn && node.parent; node = node.parent) {
          const parent = node.parent
          // Concise arrow body: `async () => note(await client.find('x'))`.
          if (parent === fn && !ts.isBlock(fn.body) && node !== from) {
            const done = doneFor(fn.body)
            if (done && done !== awaitedExpr) return done
          }
          // What the wait is handed to is done after it.
          if (ts.isExpressionStatement(parent) && node !== from) {
            const done = doneFor(parent.expression)
            if (done && done !== awaitedExpr) return done
          }
          if (ts.isIfStatement(parent) && node === parent.expression) {
            const then = within(parent.thenStatement)
            if (then !== undefined && !isControl(then)) return then
            const otherwise = parent.elseStatement ? within(parent.elseStatement) : undefined
            if (otherwise !== undefined && !isControl(otherwise)) return otherwise
            if (then === SAFE && otherwise === SAFE) return undefined
          }
          if (ts.isSwitchStatement(parent) && node === parent.expression) {
            const found = within(parent)
            if (found === SAFE) return undefined
            if (found !== undefined && !isControl(found)) return found
          }
          if (ts.isTryStatement(parent) && node === parent.tryBlock && parent.catchClause) {
            const caught = within(parent.catchClause.block)
            if (caught !== undefined && !isControl(caught)) return caught
          }
          const list: readonly any[] | undefined =
            ts.isBlock(parent) || ts.isCaseClause(parent) || ts.isDefaultClause(parent) ? parent.statements : undefined
          if (list && !broke) {
            const found = first(list.slice(list.indexOf(node) + 1))
            if (found === SAFE) return undefined
            if (found === BREAK) broke = true
            else if (found !== undefined) return found
          }
          if (ts.isSwitchStatement(parent) && broke) {
            broke = false
            continue
          }
          // A loop body runs after its controlling expression, and comes round again to what is written before the wait unless broken out of.
          if (ts.isIterationStatement(parent, false)) {
            if (broke) {
              broke = false
              continue
            }
            const found = within(parent.statement)
            if (found !== undefined && !isControl(found)) return found
          }
          // What a `finally` does is done as the work ends.
          if (ts.isTryStatement(parent) && node === parent.finallyBlock) return undefined
        }
        return undefined
      }
      const visit = (node: any, ending: boolean): void => {
        if (ts.isFunctionLike(node)) return
        if (ts.isTryStatement(node)) {
          visit(node.tryBlock, ending)
          if (node.catchClause) {
            visit(node.catchClause, ending)
            // One that does not rethrow on cancellation and is not left by every way through it goes on past its own cancelling.
            const waited = mayWaitKind(node.tryBlock)
            if (waited && !leaves(node.catchClause.block)) {
              // `Promise.any` rejects with `AggregateError`, not `Cancelled`, so `instanceof Cancelled` does not guard it.
              const catchSym =
                waited === 'owned' &&
                node.catchClause.variableDeclaration &&
                ts.isIdentifier(node.catchClause.variableDeclaration.name)
                  ? checker.getSymbolAtLocation(node.catchClause.variableDeclaration.name)
                  : undefined
              const caught = within(node.catchClause.block, catchSym)
              const done = caught === SAFE ? SAFE : caught !== undefined && !isControl(caught) ? caught : goesOnTo(node)
              if (done !== undefined && !isControl(done)) {
                unowned.push({
                  message:
                    waited === 'any'
                      ? `${who} catches what Promise.any over its scope ends with (AggregateError, not Cancelled), and goes on to ${shown(done)}: check signal.aborted or rethrow`
                      : `${who} catches what a wait of its scope ends with, Cancelled among it, and goes on to ${shown(done)}: rethrow a Cancelled`,
                  node: node.catchClause,
                })
              }
            }
          }
          if (node.finallyBlock) visit(node.finallyBlock, true)
          return
        }
        if (ts.isForOfStatement(node) && node.awaitModifier && !ending) {
          const bodyDone = within(node.statement)
          const done = bodyDone !== undefined && !isControl(bodyDone) ? bodyDone : goesOnTo(node)
          if (done !== undefined && !isControl(done)) {
            unowned.push({
              message: `${who} awaits ${shown(node.expression)} outside its scope, and goes on to ${shown(done)}: wait for it with outside((signal) => ...)`,
              node,
            })
          }
        }
        if (ts.isAwaitExpression(node) && !ending) {
          const kind = classifyWait(node.expression)
          if (!endsWithScope(kind)) {
            const done = goesOnTo(node)
            if (done !== undefined) {
              unowned.push({
                message:
                  kind === 'swallowed'
                    ? `${who} catches what a wait of its scope ends with, Cancelled among it, and goes on to ${shown(done)}: rethrow a Cancelled`
                    : `${who} awaits ${shown(node.expression)} outside its scope, and goes on to ${shown(done)}: wait for it with outside((signal) => ...)`,
                node,
              })
            }
          }
        }
        ts.forEachChild(node, (child: any) => {
          visit(child, ending)
        })
      }
      if (fn.body) visit(fn.body, false)
    }
    /** Which of what a table is handed made an entry: the name it has there, whatever it is called by. */
    const helperOf = (callee: any): string | undefined => {
      const named = unwrapParens(callee)
      if (ts.isPropertyAccessExpression(named)) return named.name.text
      const decl = checker.getSymbolAtLocation(named)?.valueDeclaration
      return decl && ts.isBindingElement(decl) && decl.propertyName ? propName(decl.propertyName) : named.getText()
    }
    /**
     * Whether an entry of a table of declarations is made by what the table is handed: `single(...)` or `helpers.single(...)`
     * of the table's own parameter. One made by anything else holds what that made of it, which is not read.
     */
    const madeByHelper = (callee: any, table: any): boolean => {
      const named = unwrapParens(callee)
      const from = ts.isPropertyAccessExpression(named) ? unwrapParens(named.expression) : named
      if (!ts.isIdentifier(from)) return false
      let decl = checker.getSymbolAtLocation(from)?.valueDeclaration
      if (
        decl &&
        ts.isBindingElement(decl) &&
        !decl.dotDotDotToken &&
        ts.isObjectBindingPattern(decl.parent) &&
        !ts.isPropertyAccessExpression(named)
      )
        decl = decl.parent.parent
      return Boolean(decl && ts.isParameter(decl) && decl.parent === table)
    }
    const unreadPropNote = (prop: any, container: string): string =>
      ts.isSpreadAssignment(prop)
        ? `spread in ${container} could not be statically read`
        : `computed property ${shown(prop.name)} in ${container} could not be statically read`
    const markUnreadTable = (name: string): void => {
      if (name === 'on') unreadEvents = true
      else if (name === 'answers') unreadAsks = true
    }
    const markUnreadAnswers = (path: string, known?: ReadonlySet<string>): void => {
      for (const askName of answersByPath.get(path) ?? []) {
        const label = `${askName} (answering)`
        if (!known?.has(label)) handlerAt(path, label, 'answers').unknown = true
      }
    }
    const readHandlerTable = (made: any, here: Site, path: string, name: string, property?: any): void => {
      // Handlers that are not each written out under a name of their own are not all read.
      if (!made || !ts.isObjectLiteralExpression(made)) {
        noteUncertain(`could not statically read ${where(path, name)}`, made ?? property)
        unreadHandler(here)
        markUnreadTable(name)
        for (const entry of handled) if (entry.path === path && entry.table === name) entry.unknown = true
        if (name === 'answers') markUnreadAnswers(path)
        return
      }
      const known = new Set<string>()
      let hasUnread = false
      for (const entry of made.properties) {
        const taken = entry.name ? propName(entry.name) : undefined
        if (taken === undefined) {
          hasUnread = true
          known.clear()
          markUnreadTable(name)
          noteUncertain(unreadPropNote(entry, where(path, name)), entry)
          unreadBy(entry, here)
          here.anywhere = true
        } else {
          const label = name === 'answers' ? `${taken} (answering)` : taken
          known.add(label)
          handler(entry, here, path, label, name)
        }
      }
      if (hasUnread) {
        for (const entry of handled) {
          if (entry.path === path && entry.table === name && !known.has(entry.on)) entry.unknown = true
        }
        if (name === 'answers') markUnreadAnswers(path, known)
      }
    }
    const readArmEntry = (entry: any, entryName: string, path: string): void => {
      const expired = expiredOf(timerKey(path, entryName))
      scan(entry.initializer, expired)
      const given = unwrapParens(entry.initializer.arguments[0])
      // No options, written as `undefined`, are no options written at all.
      const options = given && isUndefined(given) ? undefined : given
      const helper = helperOf(entry.initializer.expression)
      let msLabel = 'ms at arm'
      let ignoredWhileArmed = false
      if (options && ts.isObjectLiteralExpression(options)) {
        const unreadOption = options.properties.find(
          (p: any) => ts.isSpreadAssignment(p) || (p.name && propName(p.name) === undefined),
        )
        if (unreadOption) {
          noteUncertain(unreadPropNote(unreadOption, where(path, `arms.${entryName}`)), unreadOption)
          unreadHandler(expired)
        }
        const named = (key: string): any =>
          options.properties.find((each: any) => each.name && propName(each.name) === key)
        const afterProp = named('after')
        const after = afterProp && (ts.isPropertyAssignment(afterProp) ? afterProp.initializer : afterProp.name)
        if (after && !isUndefined(after)) msLabel = ts.isNumericLiteral(after) ? `${after.text}ms` : text(after)
        const whenArmedProp = named('whenArmed')
        const whenArmed =
          whenArmedProp && (ts.isPropertyAssignment(whenArmedProp) ? whenArmedProp.initializer : whenArmedProp.name)
        const whenArmedType = whenArmed && checker.getTypeAtLocation(whenArmed)
        if (whenArmedType?.isStringLiteral() && whenArmedType.value === 'ignore') ignoredWhileArmed = true
        const expiredProp = named('expired')
        if (expiredProp) handler(expiredProp, expired, path, `${entryName} (expired)`)
        // An `expired` that may be `undefined`, or one of two functions, moves as each function it may be does.
        const returned = expiredProp
          ? real(checker.getTypeAtLocation(expiredProp.initializer ?? expiredProp)).flatMap(
              (each: Type) => returnedBy(each, expired) ?? [],
            )
          : []
        if (returned.length) read(returned, path, `${entryName} (expired)`, expired, '', expiredProp)
      } else if (options) {
        // Options written elsewhere: what is read of them is what their type says, for the moves listed.
        unreadHandler(expired)
        noteUncertain(`could not statically read ${where(path, `arms.${entryName}`)}`, options)
        const optionsType = checker.getTypeAtLocation(options)
        if (optionsType.getProperty?.('after')) msLabel = `${text(options)}.after`
        const expiredProp = optionsType.getProperty?.('expired')
        const returned = returnedBy(expiredProp && real(typeOf(expiredProp))[0], expired)
        if (returned) read(returned, path, `${entryName} (expired)`, expired, '', options)
        if (expiredProp) handlerAt(path, `${entryName} (expired)`, '').unknown = true
      }
      arms.push(
        `${entryName}${path ? ` in ${path}` : ''}: ${msLabel}, ${helper === 'each' ? 'for each key it is told' : 'one at a time'}${ignoredWhileArmed ? ', ignored while armed' : ''}`,
      )
    }
    const readSubstateEntry = (inner: any, path: string, here: Site): void => {
      if (ts.isSpreadAssignment(inner)) {
        noteUncertain(`spread in ${where(path, 'states')} could not be statically read`, inner)
        hideTable(path)
        scan(inner, here)
        return
      }
      if (ts.isPropertyAssignment(inner)) {
        const subName = propName(inner.name)
        const subInit = unwrapParens(inner.initializer)
        if (subName === undefined) {
          noteUncertain(`could not statically read ${where(path, inner.name.getText())}`, inner.name)
          hideTable(path)
          scan(inner, here)
        } else if (ts.isObjectLiteralExpression(subInit)) {
          stateNodes.set(join(path, subName), inner.name)
          declarations(subInit, join(path, subName))
        } else {
          stateNodes.set(join(path, subName), inner.name)
          noteUncertain(`could not statically read ${join(path, subName)}`, inner)
          hideTable(join(path, subName))
          scan(inner, handlersIn(join(path, subName)))
        }
        return
      }
      if (ts.isShorthandPropertyAssignment(inner)) {
        stateNodes.set(join(path, inner.name.text), inner.name)
        noteUncertain(`could not statically read ${join(path, inner.name.text)}`, inner)
        hideTable(join(path, inner.name.text))
        scan(inner, handlersIn(join(path, inner.name.text)))
        return
      }
      const subName = inner.name ? propName(inner.name) : undefined
      const subLabel =
        subName !== undefined ? join(path, subName) : where(path, inner.name ? shown(inner.name) : 'states')
      noteUncertain(`could not statically read state ${subLabel}`, inner)
      hideTable(path)
      scan(inner, here)
    }
    const declarations = (object: any, path: string): void => {
      const here = handlersIn(path)
      for (const property of object.properties) {
        if (ts.isSpreadAssignment(property)) {
          noteUncertain(`spread in ${path || 'definition'} could not be statically read`, property)
          hideTable(path)
          scan(property.expression, here)
          continue
        }
        if (
          !ts.isPropertyAssignment(property) &&
          !ts.isShorthandPropertyAssignment(property) &&
          !ts.isMethodDeclaration(property)
        ) {
          const propLabel = property.name ? (propName(property.name) ?? shown(property.name)) : 'property'
          noteUncertain(`could not statically read ${where(path, propLabel)}`, property)
          hideTable(path)
          scan(property, here)
          continue
        }
        const name = propName(property.name)
        if (name === undefined) {
          noteUncertain(
            `computed property ${property.name.getText()} in ${path || 'definition'} could not be statically read`,
            property.name,
          )
          hideTable(path)
          scan(property, here)
          continue
        }
        const made = ts.isPropertyAssignment(property) ? unwrapParens(property.initializer) : undefined
        // `undefined` written under a name is nothing written there.
        if (made && isUndefined(made)) continue
        if (name === 'on' || name === 'internal' || name === 'answers') {
          readHandlerTable(made, here, path, name, property)
          scan(property, here)
          continue
        }
        if (name === 'listen' || name === 'run' || name === 'failed') {
          // What a `listen` returns is how it stops hearing, not where the state goes.
          if (name === 'listen') unreadBy(property, here, false, where(path, 'listen'))
          else if (name === 'run') handler(property, here, path, WORK)
          else handler(property, failedIn(path), path, '(its work fails)')
          scan(property, name === 'failed' ? failedIn(path) : here)
          continue
        }
        if (name === 'states') {
          if (!made || !ts.isObjectLiteralExpression(made)) {
            noteUncertain(`could not statically read ${where(path, 'states')}`, property)
            hideTable(path)
            scan(property, here)
            continue
          }
          for (const inner of made.properties) readSubstateEntry(inner, path, here)
          continue
        }
        if (name !== 'follows' && name !== 'loads' && name !== 'calls' && name !== 'arms') {
          scan(property, here)
          continue
        }
        // What a table of declarations hears with, where it is not read: the `expired` of each timer the state declares,
        // which runs once that timer is armed, and for the rest what the state hears while it is the case.
        const unreadEntries = (): void => {
          if (name !== 'arms') unreadHandler(here)
          else for (const timer of declaredTimers) if (timer.within === path) unreadHandler(expiredOf(timer.key))
        }
        // Where what is written in the table is not the entry of one name: among timers, the `expired` of one of them.
        const unplaced = name === 'arms' ? someExpiredIn(path) : here
        if (!made || !ts.isArrowFunction(made)) {
          noteUncertain(`could not statically read ${where(path, name)}`, property)
          unreadEntries()
          scan(property, unplaced)
          continue
        }
        const body = unwrapParens(made.body)
        if (!ts.isObjectLiteralExpression(body)) {
          noteUncertain(`could not statically read ${where(path, name)}`, body)
          unreadEntries()
          scan(property, unplaced)
          continue
        }
        for (const entry of body.properties) {
          if (ts.isSpreadAssignment(entry)) {
            noteUncertain(`spread in ${where(path, name)} could not be statically read`, entry)
            unreadEntries()
            scan(entry, unplaced)
            continue
          }
          const entryName = entry.name ? propName(entry.name) : undefined
          if (name === 'arms' && entryName !== undefined) timerNodes.set(timerKey(path, entryName), entry.name)
          if (
            !ts.isPropertyAssignment(entry) ||
            !ts.isCallExpression(entry.initializer) ||
            entryName === undefined ||
            !madeByHelper(entry.initializer.expression, made)
          ) {
            noteUncertain(
              `could not statically read ${where(path, `${name}.${entryName ?? (entry.name ? entry.name.getText() : '?')}`)}`,
              entry,
            )
            // What is written in a timer's entry is its `expired`, which runs once that timer is armed.
            const expired =
              name === 'arms' && entryName !== undefined && byTimerKey.has(timerKey(path, entryName))
                ? expiredOf(timerKey(path, entryName))
                : undefined
            if (expired) unreadHandler(expired)
            else unreadEntries()
            scan(entry, expired ?? (entryName === undefined ? unplaced : here))
            continue
          }
          if (name === 'arms') {
            readArmEntry(entry, entryName, path)
            continue
          }
          scan(entry.initializer, here)
          const given = entry.initializer.arguments
          // A read or a write of the state's own is given as a single options object holding `work`.
          const own = name !== 'follows' && given.length === 1 && ts.isObjectLiteralExpression(unwrapParens(given[0]))
          const [first, second, opts] = own ? [undefined, undefined, unwrapParens(given[0])] : given
          if ((!own && (!first || !second)) || !opts || !ts.isObjectLiteralExpression(opts)) {
            noteUncertain(`could not statically read ${where(path, `${name}.${entryName}`)}`, entry)
            unreadHandler(here)
            continue
          }
          // What is spread into its options, or put there under a name worked out, may be what it hears with.
          const unreadOpt = opts.properties.find(
            (each: any) => ts.isSpreadAssignment(each) || (each.name && propName(each.name) === undefined),
          )
          if (unreadOpt) {
            noteUncertain(unreadPropNote(unreadOpt, where(path, `${name}.${entryName}`)), unreadOpt)
            unreadHandler(here)
          }
          const option = (key: string): any =>
            opts.properties.find((each: any) => each.name && propName(each.name) === key)
          const valueOf = (prop: any): any => prop && (prop.initializer ?? prop.name)
          const each = valueOf(option('each'))
          const from = valueOf(option('from'))
          const helper = helperOf(entry.initializer.expression)
          // The fields it is asked from, where it names any: `from []` names none, which is as good as leaving it out.
          const named =
            from &&
            (!ts.isArrayLiteralExpression(from)
              ? `from what ${text(from)} names`
              : from.elements.length
                ? `from ${from.elements.map(text).join(', ')}`
                : undefined)
          const depends =
            name === 'calls'
              ? helper === 'each'
                ? 'for each key it is told'
                : helper === 'many'
                  ? 'many at once'
                  : 'one at a time'
              : each
                ? `one for each key of ${text(each)}${named ? `, each ${named}` : ''}`
                : (named ?? 'from nothing: once')
          ;(name === 'follows' ? follows : name === 'loads' ? loads : calls).push(
            `${entryName}${path ? ` in ${path}` : ''}: ${own ? 'its own work' : `${text(first)} ${text(second)}`}, ${depends}`,
          )
          for (const hears of name === 'follows' ? ['updated'] : ['done', 'progress']) {
            const heard = option(hears)
            if (heard) handler(heard, here, path, `${entryName} (${hears})`)
            // One that may be `undefined`, or one of two functions, moves as each function it may be does.
            const returned = heard
              ? real(checker.getTypeAtLocation(heard.initializer ?? heard)).flatMap((each: Type) => {
                  const by = returnedBy(each, here)
                  return by ? [by] : []
                })
              : []
            if (returned.length) read(returned.flat(), path, `${entryName} (${hears})`, here, '', heard)
          }
        }
      }
    }
    if (literal && ts.isObjectLiteralExpression(literal)) {
      declarations(literal, '')
    } else {
      noteUncertain(
        'definition is not an inline object literal; reaches, follows, loads, calls, and arms could not be scanned',
        literal ?? callNode,
      )
      hidden('')
    }
    for (const entry of unreadArms) {
      if (hasTimerAround(entry.at.state)) noteUncertain(entry.message, entry.node)
    }

    // The least set closed under what can happen, from the state everything is in and what it starts at. A state is
    // live when it can be the case, and a timer when it can be armed.
    const liveStates = new Set<string>()
    const liveTimers = new Set<string>()
    /** The states entered themselves, whose `initial` has been followed. One live only as a state around another is not among them. */
    const begun = new Set<string>()
    /**
     * Entering a state is entering each state around it, and then what it starts at, and what that starts at. A state
     * around the one entered is not entered at what it starts at.
     */
    const enter = (target: string): void => {
      for (let cut = target.indexOf('.'); cut > 0; cut = target.indexOf('.', cut + 1))
        liveStates.add(target.slice(0, cut))
      const next = [target]
      while (next.length) {
        const at = next.pop()!
        liveStates.add(at)
        if (begun.has(at)) continue
        begun.add(at)
        const initial = initialOf.get(at)
        if (initial === 'any')
          next.push(
            ...declared.filter(
              (name) => name.startsWith(at ? `${at}.` : '') && !name.slice(at ? at.length + 1 : 0).includes('.'),
            ),
          )
        else for (const name of initial ?? []) next.push(join(at, name))
      }
    }
    const canRun = (at: Site): boolean =>
      at.timer !== undefined
        ? liveTimers.has(at.timer)
        : at.anyOf
          ? at.anyOf.some((key) => liveTimers.has(key))
          : liveStates.has(at.state) && (!at.ofWork || working.has(at.state))
    const ran = new Set<Site>()
    enter('')
    for (let more = true; more;) {
      more = false
      for (const at of sites.values()) {
        if (ran.has(at) || !canRun(at)) continue
        ran.add(at)
        more = true
        for (const target of at.anywhere ? declared : at.moves) enter(target)
        for (const key of at.arms) liveTimers.add(key)
        for (const timer of declaredTimers) {
          if ((at.armsAround && around(timer.within, at.state)) || (at.armsWithin && around(at.state, timer.within)))
            liveTimers.add(timer.key)
        }
      }
    }

    // What is dead is said by its cause. One dead thing leads to another where it is read to: a state to the states
    // inside it and the timers it declares, a handler's state to what the handler enters and arms, a timer to what its
    // `expired` does. What may be, unread, leads nowhere here: it is not known to. A cause is a dead thing nothing dead
    // leads to but what it leads to itself, and the first of those declared speaks for them.
    const stateId = (path: string): string => `state\n${path}`
    const timerId = (key: string): string => `timer\n${key}`
    const dead = [
      ...declared.filter((name) => !liveStates.has(name)).map(stateId),
      ...declaredTimers.filter((timer) => !liveTimers.has(timer.key)).map((timer) => timerId(timer.key)),
    ]
    const order = new Map(dead.map((id, index) => [id, index]))
    const leadsTo = new Map<string, Set<string>>(dead.map((id) => [id, new Set()]))
    const ledBy = new Map<string, Set<string>>(dead.map((id) => [id, new Set()]))
    const lead = (from: string, to: string): void => {
      if (!order.has(from) || !order.has(to)) return
      leadsTo.get(from)!.add(to)
      ledBy.get(to)!.add(from)
    }
    for (const name of declared) lead(stateId(name.slice(0, Math.max(0, name.lastIndexOf('.')))), stateId(name))
    for (const timer of declaredTimers) lead(stateId(timer.within), timerId(timer.key))
    for (const at of sites.values()) {
      const from = at.timer !== undefined ? timerId(at.timer) : stateId(at.state)
      for (const key of at.arms) lead(from, timerId(key))
      // A move enters the states around its target that the handler is not already in.
      for (const target of at.moves) {
        for (const name of declared) if (around(name, target) && !around(name, at.state)) lead(from, stateId(name))
      }
    }
    const reached = new Map<string, Set<string>>()
    for (const id of dead) {
      const seen = new Set<string>()
      const next = [...leadsTo.get(id)!]
      while (next.length) {
        const to = next.pop()!
        if (seen.has(to)) continue
        seen.add(to)
        next.push(...leadsTo.get(to)!)
      }
      reached.set(id, seen)
    }
    const causes = dead.filter((id) =>
      dead.every(
        (other) =>
          other === id ||
          !reached.get(other)!.has(id) ||
          (reached.get(id)!.has(other) && order.get(other)! > order.get(id)!),
      ),
    )
    const said = (id: string): string => {
      const name = id.slice(id.indexOf('\n') + 1)
      if (id.startsWith('state\n')) return name
      const timer = byTimerKey.get(name)!
      return where(timer.within, timer.name)
    }
    const isState = (id: string): boolean => id.startsWith('state\n')
    const spoken = new Set<string>(causes)
    const caused: Array<{ readonly message: string; readonly node: any }> = []
    for (const cause of causes) {
      const by = [...ledBy.get(cause)!]
      const fromTimers = by.filter((id) => !isState(id) && id !== cause).map(said)
      const except: string[] = []
      let subject: string
      if (isState(cause)) {
        const fromStates = by.filter(isState).map(said)
        if (fromStates.length) except.push(`from ${fromStates.join(', ')}`)
        if (fromTimers.length) except.push(`by the expiry of ${fromTimers.join(', ')}`)
        subject = `${said(cause)} is never entered`
      } else {
        if (by.includes(cause)) except.push('its own expiry')
        if (fromTimers.length) except.push(`the expiry of ${fromTimers.join(', ')}`)
        subject = `nothing arms ${said(cause)}`
      }
      const after = dead.filter((id) => !spoken.has(id) && reached.get(cause)!.has(id))
      for (const id of after) spoken.add(id)
      // A timer declared in a state never entered is said by that state: nothing in it happens at all.
      const unarmed = after
        .filter((id) => !isState(id) && liveStates.has(byTimerKey.get(id.slice(id.indexOf('\n') + 1))!.within))
        .map(said)
      const unentered = after.filter(isState).map(said)
      const so = [
        unarmed.length ? `nothing arms ${unarmed.join(', ')}` : '',
        unentered.length ? `nothing enters ${unentered.join(', ')}` : '',
      ].filter(Boolean)
      const name = cause.slice(cause.indexOf('\n') + 1)
      const node = isState(cause) ? stateNodes.get(name) : timerNodes.get(name)
      caused.push({
        message: `${subject}${except.length ? ` except ${except.join(' and ')}` : ''}${so.length ? `, so ${so.join('; ')}` : ''}`,
        node,
      })
    }

    const moves = handled
      .filter((each) => each.to.size)
      .map((each) => ({ from: each.path || 'anywhere', on: each.on, to: [...each.to] }))
    const stays = handled.filter((each) => !each.to.size && !each.unknown).map((each) => where(each.path, each.on))
    const unknownSeen = new Set<string>()
    const unknown: Array<{ readonly from: string; readonly on: string }> = []
    for (const each of handled) {
      if (!each.unknown) continue
      const from = each.path || 'anywhere'
      const key = `${from}\0${each.on}`
      if (unknownSeen.has(key)) continue
      unknownSeen.add(key)
      unknown.push({ from, on: each.on })
    }
    const initials: Record<string, readonly string[] | 'any'> = Object.fromEntries(initialOf)
    const reaches = [...reachesSet]
    const findings: GraphFinding[] = []
    const addFinding = (kind: 'defect' | 'uncertain', message: string, node?: any): void => {
      findings.push({ kind, ...atNode(node), message })
    }
    if (!unreadEvents) {
      for (const taken of events) if (!takes.has(taken)) addFinding('defect', `nothing takes ${taken}`, callNode)
    }
    if (!unreadAsks) {
      for (const taken of asks) if (!takes.has(taken)) addFinding('defect', `nothing takes ${taken}`, callNode)
    }
    for (const entry of caused) addFinding('defect', entry.message, entry.node)
    for (const entry of unowned) addFinding('defect', entry.message, entry.node)
    for (const [note, node] of uncertain) addFinding('uncertain', note, node)

    const hasUnreadSite = [...sites.values()].some(
      (at) => at.anywhere || (at.armsAround && hasTimerAround(at.state)) || (at.armsWithin && hasTimerWithin(at.state)),
    )
    const hasDynamicInitial = [...initialOf.values()].some((init) => init === 'any')
    const complete =
      uncertain.size === 0 && !hasUnreadSite && !unknown.length && !hasDynamicInitial && !reliedOnCallType

    const lines: string[] = [title]
    if (declared.length) lines.push(`  states: ${declared.join(', ')}`)
    for (const each of handled) {
      if (!each.to.size && !each.unknown) continue
      const from = each.path || 'anywhere'
      const targets = [...each.to, ...(each.unknown ? ['?'] : [])]
      lines.push(`    ${from.padEnd(16)} ${each.on.padEnd(18)} → ${targets.join(' | ')}`)
    }
    if (stays.length) lines.push(`  changes data only: ${stays.join(', ')}`)
    if (answers.length) lines.push(`  answers: ${answers.join(', ')}`)
    if (startsStates.length) lines.push(`  starts: ${startsStates.join(', ')}`)
    for (const followed of follows) lines.push(`  follows ${followed}`)
    for (const loaded of loads) lines.push(`  loads   ${loaded}`)
    for (const called of calls) lines.push(`  calls   ${called}`)
    for (const armed of arms) lines.push(`  arms    ${armed}`)
    if (reaches.length) lines.push(`  reaches: ${reaches.join(', ')}`)
    lines.push(`  findings: ${findings.length ? findings.map((entry) => entry.message).join('; ') : 'none'}`)

    return {
      title,
      states: declared,
      initials,
      moves,
      stays,
      unknown,
      answers,
      starts: startsStates,
      follows,
      loads,
      calls,
      arms,
      reaches,
      findings,
      complete,
      text: lines.join('\n').replaceAll('\r\n', '\n'),
    }
  }

  const LINE_EXPECT_ERROR = /^\/\/\/?\s*(@ts-(?:expect-error|ignore))/
  const BLOCK_LAST_LINE_EXPECT_ERROR = /^\s*(?:\/|\*)*\s*(@ts-(?:expect-error|ignore))/
  const TABLE_BUILDERS = new Set(['starts', 'follows', 'loads', 'calls', 'arms'])
  const lineDirective = (source: any, line: number): string | undefined => {
    const start = source.getPositionOfLineAndCharacter(line, 0)
    const end = source.getPositionOfLineAndCharacter(line + 1, 0)
    const scanner = ts.createScanner(
      source.languageVersion,
      false,
      source.languageVariant,
      source.text.slice(start, end),
    )
    for (let tok = scanner.scan(); tok !== ts.SyntaxKind.EndOfFileToken; tok = scanner.scan()) {
      if (tok === ts.SyntaxKind.SingleLineCommentTrivia) {
        const match = LINE_EXPECT_ERROR.exec(scanner.getTokenText())
        if (match) return match[1]
      }
      if (tok === ts.SyntaxKind.MultiLineCommentTrivia) {
        const text = scanner.getTokenText()
        const match = BLOCK_LAST_LINE_EXPECT_ERROR.exec(text.slice(0, -2))
        if (match) return match[1]
      }
    }
    return undefined
  }
  /** The `@ts-expect-error` or `@ts-ignore` directive applying to `node`, its enclosing declaration/return/property, or any field/table-builder entry of its definition outside handler bodies (matching `tsc`), if any. */
  const leadingSuppressDirective = (source: any, node: any): string | undefined => {
    const checkTarget = (target: any): string | undefined => {
      const targetLine = source.getLineAndCharacterOfPosition(target.getStart(source)).line
      const ranges = [
        ...(ts.getTrailingCommentRanges(source.text, target.pos) ?? []),
        ...(ts.getLeadingCommentRanges(source.text, target.pos) ?? []),
      ]
      const blockEndDirectives = new Map<number, string>()
      for (const range of ranges) {
        if (range.kind === ts.SyntaxKind.MultiLineCommentTrivia) {
          const last =
            source.text
              .slice(range.pos, range.end - 2)
              .split(/\r?\n/)
              .at(-1) ?? ''
          const match = BLOCK_LAST_LINE_EXPECT_ERROR.exec(last)
          if (match) blockEndDirectives.set(source.getLineAndCharacterOfPosition(range.end).line, match[1]!)
        }
      }
      for (let line = targetLine - 1; line >= 0; line--) {
        const dir = blockEndDirectives.get(line) ?? lineDirective(source, line)
        if (dir) return dir
        const lineText = source.text.slice(
          source.getPositionOfLineAndCharacter(line, 0),
          source.getPositionOfLineAndCharacter(line + 1, 0),
        )
        if (lineText.trim() !== '' && !/^\s*\/\//.test(lineText)) return undefined
      }
      return undefined
    }
    const tableBuilderBody = (child: any): any => {
      if (!ts.isPropertyAssignment(child) && !ts.isMethodDeclaration(child)) return undefined
      const name = child.name
      const key = ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : undefined
      if (!key || !TABLE_BUILDERS.has(key)) return undefined
      if (ts.isMethodDeclaration(child)) return child.body
      let init = child.initializer
      while (init && ts.isParenthesizedExpression(init)) init = init.expression
      return init && ts.isFunctionLike(init) ? init.body : undefined
    }
    const fieldDirective = (expr: any): string | undefined => {
      if (!expr) return undefined
      const direct = checkTarget(expr)
      if (direct) return direct
      let found: string | undefined
      const walkBody = (body: any): void => {
        if (!ts.isBlock(body)) {
          walk(body)
          return
        }
        for (const stmt of body.statements) {
          if (ts.isReturnStatement(stmt) && stmt.expression) walk(stmt.expression)
        }
      }
      const walk = (child: any): void => {
        if (found) return
        const isField =
          ts.isPropertyAssignment(child) ||
          ts.isShorthandPropertyAssignment(child) ||
          ts.isSpreadAssignment(child) ||
          ts.isMethodDeclaration(child) ||
          (child.parent && (ts.isArrayLiteralExpression(child.parent) || ts.isCallExpression(child.parent)))
        if (isField) {
          const dir = checkTarget(child)
          if (dir) {
            found = dir
            return
          }
        }
        const builderBody = tableBuilderBody(child)
        if (builderBody) {
          walkBody(builderBody)
          return
        }
        if (ts.isFunctionLike(child)) return
        ts.forEachChild(child, walk)
      }
      walk(expr)
      return found
    }
    const direct = checkTarget(node) ?? fieldDirective(node.arguments?.[0])
    if (direct) return direct
    let cur = node
    while (cur.parent && ts.isParenthesizedExpression(cur.parent)) {
      cur = cur.parent
      const dir = checkTarget(cur)
      if (dir) return dir
    }
    const parent = cur.parent
    if (!parent) return undefined
    if (
      ts.isExportAssignment(parent) ||
      ts.isReturnStatement(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isExpressionStatement(parent)
    )
      return checkTarget(parent)
    if (ts.isVariableDeclaration(parent) && parent.initializer === cur) {
      const declDir = checkTarget(parent)
      if (declDir) return declDir
      const stmt = parent.parent?.parent
      if (
        stmt &&
        ts.isVariableStatement(stmt) &&
        (parent.parent.declarations?.[0] === parent ||
          source.getLineAndCharacterOfPosition(parent.getStart(source)).line ===
            source.getLineAndCharacterOfPosition(stmt.getStart(source)).line)
      )
        return checkTarget(stmt)
    }
    return undefined
  }
  /** Whether a 1-arg call returning `State` is calling a builder from `state()` / `forNet()` (including compiled `.d.ts` facades whose `FunctionTypeNode` was inlined by `tsc --declaration`), not a user factory like `makeCounter(1)`. */
  const isStateBuilderCall = (node: any, stateFile: any): boolean => {
    if (!stateFile) return ts.isCallExpression(node.expression)
    const sig = checker.getResolvedSignature(node)
    const sigFile = sig?.declaration?.getSourceFile()
    if (!sig || !sigFile) return false
    if (sigFile === stateFile) return true
    if (!sigFile.isDeclarationFile) return false
    const refsDef = (t: Type | undefined): boolean => {
      if (!t) return false
      if (t.aliasSymbol?.name === 'Def' && t.aliasSymbol.declarations?.[0]?.getSourceFile() === stateFile) return true
      if (t.isIntersection?.()) return t.types.some((part: Type) => refsDef(part))
      const base = checker.getBaseConstraintOfType(t)
      return Boolean(base && base !== t && refsDef(base))
    }
    const tpConstraint = sig.declaration?.typeParameters?.[0]?.constraint
    if (tpConstraint && refsDef(checker.getTypeFromTypeNode(tpConstraint))) return true
    const param = sig.parameters?.[0]
    return Boolean(param && refsDef(checker.getTypeOfSymbolAtLocation(param, sig.declaration)))
  }
  const results = new Map<string, readonly StateGraph[]>()
  for (const file of resolved) {
    const graphs: StateGraph[] = []
    const source = program.getSourceFile(file)
    const visitCall = (node: any): boolean => {
      const returned = checker.getTypeAtLocation(node)
      const stateFile = returned.symbol?.declarations?.[0]?.getSourceFile()
      if (
        returned.symbol?.name !== 'State' ||
        !returned.getProperty('def') ||
        !returned.getProperty('_') ||
        !isStateBuilderCall(node, stateFile)
      )
        return false
      const directive = leadingSuppressDirective(source, node)
      if (directive) {
        const pos = source.getLineAndCharacterOfPosition(node.getStart(source))
        options?.onSkipped?.({
          kind: 'uncertain',
          file,
          line: pos.line + 1,
          column: pos.character + 1,
          message: `suppressed by ${directive} directive`,
        })
        return true
      }
      const [shapeType, eventType, askType] = checker.getTypeArguments(returned)
      if (!shapeType) return false
      const builder = unwrapConst(node.expression)
      const firstTypeArg = ts.isCallExpression(builder) ? builder.typeArguments?.[0] : undefined
      const titleNode =
        firstTypeArg && checker.getTypeFromTypeNode(firstTypeArg) === shapeType ? firstTypeArg : undefined
      const title = titleNode ? titleNode.getText() : checker.typeToString(shapeType)
      const events = eventType
        ? members(eventType).flatMap((m: Type) => {
            const t = m.getProperty?.('type')
            return t ? literalsOf(typeOf(t)) : []
          })
        : []
      const asks = askType ? askType.getProperties().map((p: any) => p.name as string) : []
      const arg = node.arguments[0]
      graphs.push(
        analyse(title, shapeType, events, asks, checker.getTypeAtLocation(arg), arg, stateFile, file, source, node),
      )
      return false
    }
    const visit = (node: any): void => {
      if (ts.isCallExpression(node) && node.arguments.length === 1 && visitCall(node)) return
      ts.forEachChild(node, visit)
    }
    if (source) visit(source)
    results.set(file, graphs)
  }
  return results
}

/** Runs the `apack-state-graph` CLI (`[--tsconfig <path>] [--check] [--strict] <file...>`), returning the exit code. */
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
    } else if (arg.startsWith('--')) {
      err(`Unknown option: ${arg}\n`)
      return 1
    } else {
      files.push(arg)
    }
  }
  if (!files.length) {
    err('Name a file to print its graphs, or give [--tsconfig <path>] [--check] [--strict] <file...>.\n')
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
    for (const [file, graphs] of all) {
      const skipped = skippedByFile.get(file) ?? []
      for (const entry of skipped) err(`Skipped ${entry.file}:${entry.line}:${entry.column}: ${entry.message}\n`)
      if (!graphs.length && !skipped.length) err(`No state definitions found in ${file}\n`)
      if (strict && (skipped.length || !graphs.length)) failed = true
      for (const graph of graphs) {
        if (check && graph.findings.some((finding) => finding.kind === 'defect')) failed = true
        if (strict && (graph.findings.length || !graph.complete)) failed = true
        if (strict && !graph.complete && !graph.findings.length) err(`Incomplete graph: ${graph.title} in ${file}\n`)
      }
      out(formatGraphs(graphs))
    }
    return failed ? 1 : 0
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}
