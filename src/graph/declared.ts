// What a handler, an `initial` and an `arm` can name, read off TypeScript's declared types, for `@apackdev/state/graph`.
//
// A value is taken to be what its static type says. Each `return` of a function is read for itself, through `?:`,
// `||`, `??`, `&&`, `,`, brackets, `satisfies` and `as const`; a name by the type it was declared with, not the one it
// is narrowed to where it is read; anything else by the type TypeScript gives it there. Where a value is written out
// (a literal, a `const` given one that nothing can write, a helper written in source) it is read as written, which
// says no more than its type and often less. Where a type says less than which state a value names, it is not read
// as saying more: `void`, which a function that returns anything may be given; an `at` a type leaves optional, or
// declares only by an index signature, which a value of a type that leaves `at` out may carry with any name; an
// answer of any object type, which may be `answered(...)` with any move; and a merge (`Object.assign`, or a spread of
// type parameters TypeScript types as their intersection), whose later source may replace an `at` with one its type
// does not declare.
//
// A value whose static type is wrong at run time is outside what is read here, whether a lie made it so (a cast that
// lies, `any`, `eval`, a Proxy, a write through a wider name) or one of TypeScript's own holes (a narrowing kept past
// a call that undoes it, a spread typed as if what it spreads had nothing more): it is caught where it runs
// (`createInspector({ graphs })`). Under `strict`, a value computed from one declared without a value TypeScript
// checked (`declare`, a declaration file outside the default library and this package) is not read by its type,
// whatever it is computed through (`flowOf`).
import type * as TS from 'typescript'
import {
  findFlattenedOption,
  flattenObjectLiteral,
  isReadOnlyConst,
  literalOf,
  type SpreadCache,
} from './literal.ts'
import {
  constOf,
  isAnswered,
  isInlineFn,
  isNonComputedProtoProp,
  isObjectFreeze,
  members,
  namedFunction,
  propName,
  resolveAlias,
  shown,
  symbolOfExpr,
  unwrapAssertions,
  unwrapParens,
  where,
  writtenKey,
  type GraphEnv,
} from './types.ts'

export interface ReadWrittenHost {
  readonly env: GraphEnv
  readonly library: TS.SourceFile | undefined
  /** What the state being read knows of the literals it reads: the kernel's `state` is the one its library declares. */
  readonly cache: SpreadCache
  readonly strict: boolean
  readonly path: string
  readonly on: string
  readonly table: string
  addMove(target: string): void
  markAnywhere(reason: string, node: TS.Node): void
}

export interface ReadInitialHost {
  readonly env: GraphEnv
  readonly strict: boolean
  /** What the state being read knows of the literals it reads: the kernel's `state` is the one its library declares. */
  readonly cache: SpreadCache
  readonly path: string
  /** The file the package's `State` is declared in, where it is known: what it declares is the kernel's, not unchecked. */
  readonly library?: TS.SourceFile | undefined
  /** What is read, in a finding: `initial` where nothing else is said. */
  readonly what?: string
  addInitial(target: string, node?: TS.Node): void
  markAny(reason: string, node: TS.Node): void
}

/** How many names, calls and spreads deep a value is followed. */
const DEEPEST = 32

/** What a value may be, where only some of it is returned: the truthy side of `||`, the falsy of `&&`, and so on. */
const TRUTHY = 1
const FALSY = 2
const PRESENT = 4
/** What a value is once awaited: a promise is read as what it gives. */
const AWAITED = 8

/** A value that could not be read: why, said so that it can be fixed, and where. */
interface Unread {
  readonly why: string
  readonly node: TS.Node
  /** Computed from a value declared without one TypeScript checked, under `strict`: no type is read in its place. */
  readonly strict?: true
}
type Names = ReadonlySet<string> | Unread
const isUnread = (names: Names): names is Unread => !(names instanceof Set)
const NONE: ReadonlySet<string> = new Set()

interface Reading {
  readonly env: GraphEnv
  readonly strict: boolean
  readonly library: TS.SourceFile | undefined
  readonly cache: SpreadCache
  /** What each value read in the program was read as, where that does not depend on how deep it was reached. */
  readonly memo: Map<TS.Node, Map<string, Names>>
  /** What each value read from this one place was read as, where a reading was cut short by depth. */
  readonly local: Map<TS.Node, Map<string, Names>>
  /** How many readings from this place were cut short, by depth or by reaching what is being read: one cut short is not remembered for the program. */
  readonly cuts: { count: number }
  readonly depth: number
  /** What the names read stand for, in a finding: `state names` or `timer names`. */
  readonly things: string
}

const memos = new WeakMap<SpreadCache, Map<string, Reading['memo']>>()
/**
 * What values read under a cache were read as, for a reading of one kind: what is said of one depends on its kind, and
 * on what the cache knows of the kernel (a `state` of another file is not the kernel's).
 */
const memoOf = (cache: SpreadCache, kind: string): Reading['memo'] => {
  let byKind = memos.get(cache)
  if (!byKind) {
    byKind = new Map()
    memos.set(cache, byKind)
  }
  let memo = byKind.get(kind)
  if (!memo) {
    memo = new Map()
    byKind.set(kind, memo)
  }
  return memo
}

const truthiness = (env: GraphEnv, m: TS.Type): 'truthy' | 'falsy' | 'either' => {
  const { ts, checker } = env
  if (m.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) return 'falsy'
  if (m.isStringLiteral()) return m.value === '' ? 'falsy' : 'truthy'
  if (m.isNumberLiteral()) return m.value === 0 || Number.isNaN(m.value) ? 'falsy' : 'truthy'
  if (m.flags & ts.TypeFlags.BooleanLiteral) return checker.typeToString(m) === 'true' ? 'truthy' : 'falsy'
  if (m.flags & ts.TypeFlags.Object) return 'truthy'
  return 'either'
}

/** A type, or the types a value may be, each of them one that may be read off it. */
type Typed = TS.Type | readonly TS.Type[]
const each = (type: Typed): readonly TS.Type[] => ('flags' in type ? members(type) : type.flatMap(members))
/** How a type, or the types a value may be, is said. */
const said = (env: GraphEnv, type: Typed): string =>
  [...new Set(each(type).map((m) => env.checker.typeToString(m)))].join(' | ')
/** What each value of a type comes to once it is awaited: a type parameter's is said as itself. */
const awaitedOf = (env: GraphEnv, type: Typed): TS.Type[] =>
  each(type).flatMap((m) => (m.flags & env.flags.instantiable ? [m] : members(env.checker.getAwaitedType(m) ?? m)))

/**
 * The members of a type a value of it may be where `mask` holds. `void` is kept whatever the mask: it says only that
 * what is there is not to be used, and a function that returns anything may be given it.
 */
const kept = (env: GraphEnv, type: Typed, mask: number): TS.Type[] =>
  (mask & AWAITED ? awaitedOf(env, type) : each(type)).filter((m) => {
    if (m.flags & env.ts.TypeFlags.Never) return false
    const is = truthiness(env, m)
    if (mask & TRUTHY && is === 'falsy') return false
    if (mask & FALSY && is === 'truthy') return false
    if (mask & PRESENT && m.flags & (env.ts.TypeFlags.Null | env.ts.TypeFlags.Undefined)) return false
    return true
  })

/** Each value an expression may be, through `?:`, `||`, `??`, `&&`, `,`, brackets, `satisfies` and `as const`. */
const leavesOf = (
  ts: GraphEnv['ts'],
  expr: TS.Expression,
  mask: number,
  out: Array<{ readonly expr: TS.Expression; readonly mask: number }>,
): void => {
  // A value that is the result only where it is both truthy and falsy is never the result.
  if (mask & TRUTHY && mask & FALSY) return
  if (ts.isParenthesizedExpression(expr) || ts.isSatisfiesExpression(expr))
    return leavesOf(ts, expr.expression, mask, out)
  if (ts.isAsExpression(expr) && ts.isTypeReferenceNode(expr.type) && expr.type.typeName.getText() === 'const')
    return leavesOf(ts, expr.expression, mask, out)
  if (ts.isConditionalExpression(expr)) {
    leavesOf(ts, expr.whenTrue, mask, out)
    return leavesOf(ts, expr.whenFalse, mask, out)
  }
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      leavesOf(ts, expr.left, mask | (op === ts.SyntaxKind.BarBarToken ? TRUTHY : PRESENT), out)
      return leavesOf(ts, expr.right, mask, out)
    }
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      leavesOf(ts, expr.left, mask | FALSY, out)
      return leavesOf(ts, expr.right, mask, out)
    }
    if (op === ts.SyntaxKind.CommaToken) return leavesOf(ts, expr.right, mask, out)
  }
  out.push({ expr, mask })
}

/** What a function returns: each `return`'s value, or its body where that is one, and nothing a function in it returns. */
export const returnsOf = (ts: GraphEnv['ts'], fn: TS.FunctionLikeDeclaration): TS.Expression[] => {
  const out: TS.Expression[] = []
  if (!fn.body) return out
  if (!ts.isBlock(fn.body)) return [fn.body]
  const visit = (node: TS.Node): void => {
    if (ts.isReturnStatement(node)) {
      if (node.expression) out.push(node.expression)
      return
    }
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(fn.body, visit)
  return out
}

/** Whether a declaration was given its type without a value TypeScript checked it against. */
const isAmbient = (env: GraphEnv, decl: TS.Node | undefined): boolean => {
  const { ts, program } = env
  if (!decl) return false
  const file = decl.getSourceFile()
  if (program.isSourceFileDefaultLibrary(file)) return false
  if (file.isDeclarationFile) return true
  for (let cur: TS.Node | undefined = decl; cur; cur = cur.parent as TS.Node | undefined)
    if (ts.canHaveModifiers(cur) && ts.getModifiers(cur)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword))
      return true
  return false
}

// ── Under `strict`: what a value is computed from ──────────────────────────────────────────────────────────────────
//
// One rule: a value is unchecked where anything it is computed from is declared without a value TypeScript checked,
// or is itself unchecked. What a value is computed from is read off the program's own code, once, as a graph of where
// values go: a name from each value it is given (where it is declared, by assignment, as a default, by `for ... of`,
// destructured); a parameter from each argument a call of its function passes, or that a call through the function
// type it was written against passes; what a function returns from each value it returns; and a property, by its
// name, from each value written under that name anywhere (an object written out, an assignment, a class field), since
// a value read off an object may be one written into any object of any type and handed on, by the kernel among
// others. A value read off what is unchecked is unchecked. What the package itself declares is the kernel's.

/** Where a value is taken from: a name, a function's returns or a parameter's arguments (by node), or a property's name. */
type Source = TS.Symbol | TS.Node | string
/** A property written under a name worked out, which any name read may be. */
const ANY_NAME = '.*'
const nameOf = (name: string): string => `.${name}`

interface Flow {
  /** What each value an expression is is taken from. */
  readonly deps: (expr: TS.Node) => ReadonlySet<Source>
  /** The unchecked value something read is computed from, where it is: `undefined` where it is checked. */
  readonly origin: (sources: Iterable<Source>) => TS.Node | undefined
}

/** The file the package's `State` is declared in: `library`, or the one that declares `answered` and `forNet`. */
const libraries = new WeakMap<TS.Program, TS.SourceFile | null>()
const libraryOf = (env: GraphEnv, given: TS.SourceFile | undefined): TS.SourceFile | undefined => {
  if (given) return given
  let found = libraries.get(env.program)
  if (found === undefined) {
    const { ts } = env
    const declares = (file: TS.SourceFile, name: string): boolean =>
      file.statements.some((s) => ts.isFunctionDeclaration(s) && s.name?.text === name)
    found =
      env.program
        .getSourceFiles()
        .find(
          (file) =>
            !env.program.isSourceFileDefaultLibrary(file) && declares(file, 'answered') && declares(file, 'forNet'),
        ) ?? null
    libraries.set(env.program, found)
  }
  return found ?? undefined
}
/** The directory of the package's own files, whose declarations are the kernel's and are not read for what is unchecked. */
const packageDirOf = (file: TS.SourceFile | undefined): string | undefined => {
  if (!file) return undefined
  const cut = file.fileName.lastIndexOf('/')
  return cut >= 0 ? file.fileName.slice(0, cut + 1) : undefined
}

const flows = new WeakMap<TS.Program, Map<string, Flow>>()
const flowOf = (env: GraphEnv, library: TS.SourceFile | undefined): Flow => {
  const dir = packageDirOf(libraryOf(env, library)) ?? ''
  let byDir = flows.get(env.program)
  if (!byDir) {
    byDir = new Map()
    flows.set(env.program, byDir)
  }
  let flow = byDir.get(dir)
  if (!flow) {
    flow = buildFlow(env, dir)
    byDir.set(dir, flow)
  }
  return flow
}

const buildFlow = (env: GraphEnv, dir: string): Flow => {
  const { ts, checker, program } = env
  const isPackage = (node: TS.Node): boolean => Boolean(dir) && node.getSourceFile().fileName.startsWith(dir)
  /** Each place values go, and what it is given from. */
  const into = new Map<Source, Set<Source>>()
  /** The references to what is declared without a value: each is unchecked. */
  const declared = new Set<TS.Node>()
  const give = (to: Source, from: Iterable<Source>): void => {
    let set = into.get(to)
    if (!set) {
      set = new Set()
      into.set(to, set)
    }
    for (const each of from) set.add(each)
  }
  /** Calls through a value of a function type: what each passes, by the declaration of that type. */
  const throughType = (decl: TS.Node): string => `call ${decl.getSourceFile().fileName}:${decl.pos}`

  const isFunctionBody = (node: TS.Node): node is TS.FunctionLikeDeclaration =>
    ts.isFunctionLike(node) && 'body' in node && Boolean((node as TS.FunctionLikeDeclaration).body)

  const memo = new Map<TS.Node, ReadonlySet<Source>>()
  const deps = (expr: TS.Node): ReadonlySet<Source> => {
    const known = memo.get(expr)
    if (known) return known
    const out = new Set<Source>()
    memo.set(expr, out)
    const add = (node: TS.Node | undefined): void => {
      if (node) for (const each of deps(node)) out.add(each)
    }
    /** A name read, by what it is declared as. */
    const named = (node: TS.Node, symbol: TS.Symbol | undefined): void => {
      const target = resolveAlias(env, symbol)
      const decl = target?.valueDeclaration ?? target?.declarations?.[0]
      if (!target || !decl || program.isSourceFileDefaultLibrary(decl.getSourceFile()) || isPackage(decl)) return
      if (isAmbient(env, decl)) {
        declared.add(node)
        out.add(node)
      } else out.add(target)
    }
    if (ts.isIdentifier(expr)) named(expr, symbolOfExpr(env, expr))
    else if (isFunctionBody(expr) || ts.isClassLike(expr)) out.add(expr)
    else if (ts.isObjectLiteralExpression(expr)) {
      // An object written out is what is written in it: what is read off it is read by name.
    } else if (ts.isPropertyAccessExpression(expr)) {
      add(expr.expression)
      out.add(nameOf(expr.name.text))
      out.add(ANY_NAME)
    } else if (ts.isElementAccessExpression(expr)) {
      add(expr.expression)
      const key = writtenKey(env, expr.argumentExpression)
      out.add(key === undefined ? ANY_NAME : nameOf(key))
      out.add(ANY_NAME)
    } else if (ts.isCallExpression(expr) || ts.isNewExpression(expr) || ts.isTaggedTemplateExpression(expr)) {
      const callee = ts.isTaggedTemplateExpression(expr) ? expr.tag : expr.expression
      add(callee)
      const decl = checker.getResolvedSignature(expr)?.declaration
      if (decl && isAmbient(env, decl) && !isPackage(decl)) {
        declared.add(expr)
        out.add(expr)
      }
      if (decl && isFunctionBody(decl) && !decl.getSourceFile().isDeclarationFile) out.add(decl)
      else if (decl && isPackage(decl)) {
        // What the kernel gives back is the kernel's.
      } else if (ts.isTaggedTemplateExpression(expr)) add(expr.template)
      else for (const arg of expr.arguments ?? []) add(arg)
    } else if (ts.isConditionalExpression(expr)) {
      add(expr.whenTrue)
      add(expr.whenFalse)
    } else if (ts.isBinaryExpression(expr)) {
      const op = expr.operatorToken.kind
      if (
        op === ts.SyntaxKind.CommaToken ||
        (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment)
      )
        add(expr.right)
      else {
        add(expr.left)
        add(expr.right)
      }
    } else if (ts.isTemplateExpression(expr)) for (const span of expr.templateSpans) add(span.expression)
    else if (ts.isArrayLiteralExpression(expr)) for (const element of expr.elements) add(element)
    else if (
      ts.isParenthesizedExpression(expr) ||
      ts.isAsExpression(expr) ||
      ts.isTypeAssertionExpression(expr) ||
      ts.isSatisfiesExpression(expr) ||
      ts.isNonNullExpression(expr) ||
      ts.isAwaitExpression(expr) ||
      ts.isSpreadElement(expr) ||
      ts.isTypeOfExpression(expr) ||
      ts.isVoidExpression(expr) ||
      ts.isDeleteExpression(expr)
    )
      add(expr.expression)
    else if (ts.isPrefixUnaryExpression(expr) || ts.isPostfixUnaryExpression(expr)) add(expr.operand)
    return out
  }

  /** A name, or each name in a pattern, given what `from` is; one taken out of an object is also what its name is. */
  const bind = (name: TS.BindingName, from: ReadonlySet<Source>): void => {
    if (ts.isIdentifier(name)) {
      const symbol = checker.getSymbolAtLocation(name)
      if (symbol) give(symbol, from)
      return
    }
    for (const element of name.elements) {
      if (ts.isOmittedExpression(element)) continue
      const given = new Set(from)
      if (ts.isObjectBindingPattern(name)) {
        const key = element.dotDotDotToken
          ? undefined
          : element.propertyName
            ? propName(env, element.propertyName)
            : ts.isIdentifier(element.name)
              ? element.name.text
              : undefined
        given.add(key === undefined ? ANY_NAME : nameOf(key))
      }
      if (element.initializer) for (const each of deps(element.initializer)) given.add(each)
      bind(element.name, given)
    }
  }
  /** What is written to by an assignment, given what `from` is. */
  const assign = (target: TS.Node, from: ReadonlySet<Source>): void => {
    const cur = unwrapAssertions(ts, target) ?? target
    if (ts.isIdentifier(cur)) {
      const symbol = resolveAlias(env, symbolOfExpr(env, cur))
      if (symbol) give(symbol, from)
    } else if (ts.isPropertyAccessExpression(cur)) give(nameOf(cur.name.text), from)
    else if (ts.isElementAccessExpression(cur)) {
      const key = writtenKey(env, cur.argumentExpression)
      give(key === undefined ? ANY_NAME : nameOf(key), from)
    } else if (ts.isObjectLiteralExpression(cur)) {
      for (const prop of cur.properties) {
        const key = 'name' in prop && prop.name ? propName(env, prop.name) : undefined
        const given = new Set([...from, key === undefined ? ANY_NAME : nameOf(key)])
        if (ts.isPropertyAssignment(prop)) assign(prop.initializer, given)
        else if (ts.isShorthandPropertyAssignment(prop)) assign(prop.name, given)
        else if (ts.isSpreadAssignment(prop)) assign(prop.expression, given)
      }
    } else if (ts.isArrayLiteralExpression(cur)) for (const element of cur.elements) assign(element, from)
    else if (ts.isSpreadElement(cur)) assign(cur.expression, from)
  }
  /** What a function's parameters are given by a call that does not reach its code: `from`. */
  const parametersGiven = (fn: TS.SignatureDeclaration, from: Iterable<Source>): void => {
    const given = [...from]
    for (const param of fn.parameters) give(param, given)
  }

  const visit = (node: TS.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer) bind(node.name, deps(node.initializer))
    else if (ts.isParameter(node)) {
      const given = new Set<Source>([node])
      if (node.initializer) for (const each of deps(node.initializer)) given.add(each)
      bind(node.name, given)
    } else if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && node.initializer) {
      const from = deps(node.expression)
      if (ts.isVariableDeclarationList(node.initializer))
        for (const decl of node.initializer.declarations) bind(decl.name, from)
      else assign(node.initializer, from)
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    )
      assign(node.left, deps(node.right))
    else if (ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) {
      const key = propName(env, node.name)
      if (node.initializer) give(key === undefined ? ANY_NAME : nameOf(key), deps(node.initializer))
    } else if (ts.isShorthandPropertyAssignment(node)) give(nameOf(node.name.text), deps(node.name))
    else if (ts.isSpreadAssignment(node)) {
      // What a spread copies is what its type says it holds of its own: not a method it inherits, nor what the
      // default library says every array or string has.
      const from = deps(node.expression)
      for (const prop of checker.getTypeAtLocation(node.expression).getProperties()) {
        const decl = prop.valueDeclaration
        if (decl && (ts.isMethodSignature(decl) || ts.isMethodDeclaration(decl))) continue
        if (decl && program.isSourceFileDefaultLibrary(decl.getSourceFile())) continue
        give(nameOf(prop.name), from)
      }
    }
    if (isFunctionBody(node)) {
      for (const returned of returnsOf(ts, node)) give(node, deps(returned))
      const name = node.name && propName(env, node.name)
      if (ts.isFunctionDeclaration(node) && node.name) {
        const symbol = checker.getSymbolAtLocation(node.name)
        if (symbol) give(symbol, [node])
      } else if ((ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node)) && name !== undefined)
        give(nameOf(name), [node])
      // A function written against a function type is given what each call through that type passes.
      const contextual =
        ts.isArrowFunction(node) || ts.isFunctionExpression(node)
          ? checker.getContextualType(node)
          : ts.isMethodDeclaration(node) && ts.isObjectLiteralExpression(node.parent) && name !== undefined
            ? checker.getContextualType(node.parent)?.getProperty(name)
              ? checker.getTypeOfSymbol(checker.getContextualType(node.parent)!.getProperty(name)!)
              : undefined
            : undefined
      for (const signature of contextual ? members(contextual).flatMap((m) => m.getCallSignatures()) : [])
        if (signature.declaration && !isPackage(signature.declaration))
          parametersGiven(node, [throughType(signature.declaration)])
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const decl = checker.getResolvedSignature(node)?.declaration
      const args = node.arguments ?? []
      if (decl && isFunctionBody(decl) && !decl.getSourceFile().isDeclarationFile) {
        decl.parameters.forEach((param, i) => {
          for (const arg of param.dotDotDotToken ? args.slice(i) : args.slice(i, i + 1)) give(param, deps(arg))
        })
      } else if (decl && !isPackage(decl)) {
        const from = new Set<Source>(deps(node.expression))
        for (const arg of args) for (const each of deps(arg)) from.add(each)
        // Through a function type, to what is written against it; to what the program does not hold the code of
        // (the default library, or what is only declared), each function handed it is called with what it is given.
        give(throughType(decl), from)
        for (const arg of args) {
          const fn = unwrapParens(ts, arg)
          if (fn && isFunctionBody(fn)) parametersGiven(fn, from)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  for (const file of program.getSourceFiles())
    if (!file.isDeclarationFile && !program.isSourceFileDefaultLibrary(file) && !isPackage(file)) visit(file)

  // What is unchecked: each place values go that is given, at any remove, what a reference to one declared without a
  // value is. What every name read may be is unchecked where any is written under a name worked out.
  const origin = new Map<Source, TS.Node>()
  const readers = new Map<Source, Source[]>()
  for (const [to, froms] of into)
    for (const from of froms) {
      let list = readers.get(from)
      if (!list) {
        list = []
        readers.set(from, list)
      }
      list.push(to)
    }
  const queue: Source[] = []
  for (const ref of declared) {
    origin.set(ref, ref)
    queue.push(ref)
  }
  while (queue.length) {
    const from = queue.pop()!
    for (const to of readers.get(from) ?? [])
      if (!origin.has(to)) {
        origin.set(to, origin.get(from)!)
        queue.push(to)
      }
  }
  return {
    deps,
    origin: (sources) => {
      for (const each of sources) {
        const found = origin.get(each)
        if (found) return found
      }
      return undefined
    },
  }
}

/**
 * Under `strict`, what reading `expr` by its type would rely on and TypeScript never checked: the value it is computed
 * from that is declared without one, and how to fix it. `reads` names what is read off it (`at`, an answer's `next`).
 */
const unchecked = (r: Reading, expr: TS.Node, type: Typed, reads: readonly string[] = []): Unread | undefined => {
  if (!r.strict) return undefined
  const flow = flowOf(r.env, r.library)
  // A value made where it is read (`undefined`, a literal) is computed from nothing, and holds nothing under a name.
  const deps = flow.deps(expr)
  const from = deps.size ? flow.origin([...deps, ...reads.map(nameOf)]) : undefined
  if (!from) return undefined
  return {
    why: `${shown(expr)} is read off a type declared without a value: it is ${said(r.env, type)}, computed from ${shown(from)}; give that a value TypeScript checks, or leave --strict off`,
    node: expr,
    strict: true,
  }
}

/** What to do about a value read as `type`, by the form it is written in. */
const fixFor = (r: Reading, expr: TS.Node, type: Typed): string => {
  const { ts } = r.env
  if (each(type).some((m) => m.flags & ts.TypeFlags.Any)) return `give it a type that names the ${r.things}`
  const bare = unwrapParens(ts, expr) ?? expr
  if (ts.isIdentifier(bare)) return `annotate ${bare.text} with the ${r.things}, or add as const where it is given one`
  if (ts.isCallExpression(bare) || ts.isNewExpression(bare) || ts.isTaggedTemplateExpression(bare))
    return `annotate the return of ${shown(ts.isTaggedTemplateExpression(bare) ? bare.tag : bare.expression)} with the ${r.things}`
  if (ts.isPropertyAccessExpression(bare) || ts.isElementAccessExpression(bare))
    return `annotate the type of ${shown(bare.expression)} with the ${r.things}, or add as const where it is written`
  return `write it with the ${r.things}, or add as const`
}

/** The names a value of `type` may be: each member a string literal, or what it is, said with how to fix it. */
const namesOfType = (r: Reading, type: Typed, mask: number, expr: TS.Node, what = ''): Names => {
  const names = new Set<string>()
  for (const m of kept(r.env, type, mask)) {
    if (!m.isStringLiteral()) {
      const typeText = said(r.env, type)
      const any = m.flags & r.env.ts.TypeFlags.Void ? ', which may be any value' : ''
      return { why: `${what}${shown(expr)} is ${typeText}${any}; ${fixFor(r, expr, type)}`, node: expr }
    }
    names.add(m.value)
  }
  return names
}
/** The names `expr`, read off `type`, may be, unless under `strict` the value is unchecked. */
const namesOfChecked = (r: Reading, type: Typed, mask: number, expr: TS.Node): Names =>
  unchecked(r, expr, type) ?? namesOfType(r, type, mask, expr)

/**
 * The types a value may be, each as declared rather than as narrowed where it is read: a name's, the one it was declared
 * with; a property's, the one each thing it is read off declares for it, or its index signature; anything else's, and a
 * property one of them declares neither way, the one TypeScript gives it there.
 */
const declaredTypesOf = (r: Reading, expr: TS.Node): readonly TS.Type[] => {
  const { ts, checker } = r.env
  const bare = unwrapParens(ts, expr) ?? expr
  if (ts.isIdentifier(bare)) {
    const symbol = resolveAlias(r.env, symbolOfExpr(r.env, bare))
    if (symbol?.valueDeclaration) return members(checker.getTypeOfSymbolAtLocation(symbol, symbol.valueDeclaration))
  }
  if (ts.isPropertyAccessExpression(bare) || ts.isElementAccessExpression(bare)) {
    const written = ts.isPropertyAccessExpression(bare) ? bare.name.text : writtenKey(r.env, bare.argumentExpression)
    const keyTypes =
      written === undefined && ts.isElementAccessExpression(bare) ? declaredTypesOf(r, bare.argumentExpression) : []
    const keys =
      written !== undefined
        ? [written]
        : keyTypes.length && keyTypes.every((k) => k.isStringLiteral() || k.isNumberLiteral())
          ? [...new Set(keyTypes.map((k) => String((k as TS.LiteralType).value)))]
          : undefined
    if (keys) {
      // Each type once: a key that may be either of two, read off what is read so, is read off each type once.
      const parts = new Set<TS.Type>()
      for (const held of declaredTypesOf(r, bare.expression)) {
        if (held.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return members(checker.getTypeAtLocation(bare))
        if (held.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void | ts.TypeFlags.Never)) continue
        const apparent = checker.getApparentType(held)
        for (const key of keys) {
          const prop = apparent.getProperty(key)
          const type = prop
            ? checker.getTypeOfSymbol(prop)
            : ((/^\d+$/.test(key) ? checker.getIndexTypeOfType(apparent, ts.IndexKind.Number) : undefined) ??
              checker.getIndexTypeOfType(apparent, ts.IndexKind.String))
          // What one of them does not declare may still be there, under structural typing: it is what TypeScript
          // says is read there (unknown, read through `in`; an index signature of a template literal's).
          members(type ?? checker.getTypeAtLocation(bare)).forEach((m) => parts.add(m))
        }
      }
      if (parts.size) return [...parts]
    }
  }
  return members(checker.getTypeAtLocation(bare))
}

const union = (a: Names, b: Names): Names => {
  if (isUnread(a)) return a
  if (isUnread(b)) return b
  return a.size ? (b.size ? new Set([...a, ...b]) : a) : b
}
/**
 * Of two readings of one value, by its type and by its code, what either says: one that could not be read leaves the
 * other, and where both are, the code may show what a type that leaves `at` out hides. Under `strict`, what a helper's
 * code is computed from is what its call is (`flowOf`), so one is unchecked where the other is.
 */
const either = (a: Names, b: Names): Names => (isUnread(a) ? b : isUnread(b) ? a : union(a, b))

const deeper = (r: Reading): Reading => ({ ...r, depth: r.depth + 1 })
/** A value reached too deep: it is not read, and nothing read through it is remembered past this reading. */
const tooDeep = (r: Reading, e: TS.Expression): Unread => {
  r.cuts.count++
  return {
    why: `${shown(e)} is ${said(r.env, r.env.checker.getTypeAtLocation(e))}, read through too many names; write it out, or annotate it with the ${r.things}`,
    node: e,
  }
}

/** What a value being read is recorded as while it is read. */
const READING: Unread = { why: '', node: undefined as unknown as TS.Node }
/**
 * What `read` makes of `node` read as `key`, made once however many ways lead to it: for the program, or, where a
 * reading through it was cut short, by depth or by reaching itself, for this reading alone.
 */
const once = (r: Reading, node: TS.Node, key: string, read: () => Names): Names => {
  const known = r.memo.get(node)?.get(key) ?? r.local.get(node)?.get(key)
  if (known === READING) {
    // A value read through itself gives nothing its other ways do not: what it is read as here waits on the reading
    // it is part of, and is not remembered past it.
    r.cuts.count++
    return NONE
  }
  if (known) return known
  const remember = (memo: Reading['memo'], names: Names): void => {
    let byKey = memo.get(node)
    if (!byKey) {
      byKey = new Map()
      memo.set(node, byKey)
    }
    byKey.set(key, names)
  }
  remember(r.local, READING)
  const before = r.cuts.count
  const names = read()
  r.local.get(node)!.delete(key)
  remember(r.cuts.count === before ? r.memo : r.local, names)
  return names
}

/** Whether nothing in `scope` gives `symbol` another value. */
const isUnassignedIn = (r: Reading, symbol: TS.Symbol, scope: TS.Node): boolean => {
  const { ts } = r.env
  const names = (target: TS.Node | undefined): boolean => {
    const cur = unwrapParens(ts, target)
    if (!cur) return false
    if (ts.isIdentifier(cur)) return resolveAlias(r.env, symbolOfExpr(r.env, cur)) === symbol
    if (ts.isShorthandPropertyAssignment(cur)) return names(cur.name)
    if (ts.isPropertyAssignment(cur)) return names(cur.initializer)
    if (ts.isSpreadAssignment(cur) || ts.isSpreadElement(cur)) return names(cur.expression)
    if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.EqualsToken) return names(cur.left)
    if (ts.isObjectLiteralExpression(cur)) return cur.properties.some(names)
    if (ts.isArrayLiteralExpression(cur)) return cur.elements.some(names)
    return false
  }
  let unassigned = true
  const visit = (node: TS.Node): void => {
    if (!unassigned) return
    if (
      (ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
        names(node.left)) ||
      ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
        names(node.operand)) ||
      ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && names(node.initializer))
    )
      unassigned = false
    ts.forEachChild(node, visit)
  }
  visit(scope)
  return unassigned
}

/** The \`const\` a namespace's member is, given a value where it is declared: read as a name of it would be. */
const givenConst = (r: Reading, e: TS.Expression): TS.VariableDeclaration | undefined => {
  const decl = r.env.ts.isPropertyAccessExpression(e) ? constOf(r.env, e) : undefined
  return decl?.initializer && !isAmbient(r.env, decl) ? decl : undefined
}

/**
 * The helper a call is, where its code is read: a function declared with its body that nothing gives another value,
 * or a `const` given a function written out, and not a generator.
 */
const followed = (r: Reading, call: TS.CallExpression): TS.FunctionLikeDeclaration | undefined => {
  const { ts } = r.env
  const callee = unwrapParens(ts, call.expression)
  if (!callee || !ts.isIdentifier(callee)) return undefined
  if (r.depth >= DEEPEST) {
    r.cuts.count++
    return undefined
  }
  const symbol = resolveAlias(r.env, symbolOfExpr(r.env, callee))
  // A function declared with overloads is its implementation (`namedFunction`), and one a module exports by default
  // what it exports.
  const fn =
    namedFunction(r.env, symbol) ??
    symbol?.declarations
      ?.map((d) => (ts.isExportAssignment(d) ? unwrapParens(ts, d.expression) : undefined))
      .find((d): d is TS.ArrowFunction | TS.FunctionExpression => isInlineFn(ts, d))
  if (!fn?.body || fn.asteriskToken) return undefined
  if (ts.isFunctionDeclaration(fn) && symbol && !isUnassignedIn(r, symbol, fn.getSourceFile())) return undefined
  return fn
}

/** What a value given as a name may be: each name, or what could not be read and how to fix it. */
const namesOf = (r: Reading, expr: TS.Expression, mask: number): Names =>
  once(r, expr, `names ${mask}`, () => namesOfLeaves(r, expr, mask))
const namesOfLeaves = (r: Reading, expr: TS.Expression, mask: number): Names => {
  const leaves: Array<{ readonly expr: TS.Expression; readonly mask: number }> = []
  leavesOf(r.env.ts, expr, mask, leaves)
  let names: Names = NONE
  for (const leaf of leaves) {
    names = union(names, leafNames(r, leaf.expr, leaf.mask))
    if (isUnread(names)) return names
  }
  return names
}

const leafNames = (r: Reading, e: TS.Expression, mask: number): Names => {
  const { ts, checker } = r.env
  if (r.depth > DEEPEST) return tooDeep(r, e)
  if (ts.isStringLiteralLike(e)) return namesOfType(r, checker.getTypeAtLocation(e), mask, e)
  if (ts.isAsExpression(e) || ts.isTypeAssertionExpression(e)) {
    const inner = namesOf(deeper(r), e.expression, mask)
    return isUnread(inner) && !inner.strict ? namesOfChecked(r, checker.getTypeFromTypeNode(e.type), mask, e) : inner
  }
  if (ts.isNonNullExpression(e)) return namesOf(deeper(r), e.expression, mask | PRESENT)
  if (ts.isAwaitExpression(e)) return namesOf(deeper(r), e.expression, mask | AWAITED)
  if (ts.isIdentifier(e)) {
    const symbol = resolveAlias(r.env, symbolOfExpr(r.env, e))
    const decl = symbol?.valueDeclaration
    if (
      decl &&
      ts.isVariableDeclaration(decl) &&
      decl.initializer &&
      ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const &&
      !isAmbient(r.env, decl)
    ) {
      const given = namesOf(deeper(r), decl.initializer, mask)
      if (!isUnread(given) || given.strict) return given
    }
    return namesOfChecked(r, declaredTypesOf(r, e), mask, e)
  }
  if (ts.isCallExpression(e)) {
    if (isObjectFreeze(r.env, e)) return namesOf(deeper(r), e.arguments[0]!, mask)
    const byType = namesOfChecked(r, checker.getTypeAtLocation(e), mask | AWAITED, e)
    const helper = followed(r, e)
    if (!helper) return byType
    let byCode: Names = NONE
    for (const returned of returnsOf(ts, helper)) byCode = union(byCode, namesOf(deeper(r), returned, mask))
    return either(byType, byCode)
  }
  if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
    const member = givenConst(r, e)
    if (member) {
      const given = namesOf(deeper(r), member.initializer!, mask)
      if (!isUnread(given) || given.strict) return given
    }
    const written = writtenAt(r, e)
    if (written) {
      let names: Names = NONE
      for (const value of written) names = union(names, namesOf(deeper(r), value, mask))
      if (!isUnread(names) || names.strict) return names
    }
    return namesOfChecked(r, declaredTypesOf(r, e), mask, e)
  }
  return namesOfChecked(r, checker.getTypeAtLocation(e), mask, e)
}

/**
 * What is written under a property read off an object written out that nothing can write (`literalOf`): the value
 * under that name, or under each name a key may be. `undefined` where it is not one, or where what is written there
 * is not a value (a getter, a method, a spread that is not read).
 */
const writtenAt = (
  r: Reading,
  e: TS.PropertyAccessExpression | TS.ElementAccessExpression,
): TS.Expression[] | undefined => {
  const { ts } = r.env
  // What an object written out is said to be does not change what it holds.
  const obj = literalOf(r.env, unwrapAssertions(r.env.ts, e.expression), r.cache)
  if (!obj || !ts.isObjectLiteralExpression(obj)) return undefined
  let keys: ReadonlySet<string>
  if (ts.isPropertyAccessExpression(e)) keys = new Set([e.name.text])
  else {
    const read = namesOf(deeper(r), e.argumentExpression, 0)
    if (isUnread(read)) return undefined
    keys = read
  }
  const entries = flattenObjectLiteral(r.env, obj, r.cache)
  const values: TS.Expression[] = []
  for (const key of keys) {
    const found = findFlattenedOption(entries, key)
    if (!found || found.overwrittenByUnread || found.entry.kind !== 'prop') return undefined
    const { node } = found.entry
    if (ts.isPropertyAssignment(node)) values.push(node.initializer)
    else if (ts.isShorthandPropertyAssignment(node)) values.push(node.name)
    else return undefined
  }
  return values
}

/** Where a handler's result goes: `next` is what any handler returns, and `answer` what an ask's handler does. */
type Mode = 'next' | 'answer'

/** The states a result moves to (none where it changes data only), or what could not be read. */
const movesOf = (r: Reading, expr: TS.Expression, mode: Mode, mask: number): Names =>
  once(r, expr, `${mode} ${mask}`, () => movesOfLeaves(r, expr, mode, mask))
const movesOfLeaves = (r: Reading, expr: TS.Expression, mode: Mode, mask: number): Names => {
  const leaves: Array<{ readonly expr: TS.Expression; readonly mask: number }> = []
  leavesOf(r.env.ts, expr, mask, leaves)
  let moves: Names = NONE
  for (const leaf of leaves) {
    moves = union(moves, leafMoves(r, leaf.expr, mode, leaf.mask))
    if (isUnread(moves)) return moves
  }
  return moves
}

/** What every object has, whatever it is made by: a type that requires only these asks nothing an answer lacks. */
const INHERITED = new Set([
  'constructor',
  'toString',
  'toLocaleString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
])
/**
 * Whether no value of a type can be what `answered(...)` makes: an object of its mark, `answer` and `next`. One that
 * is no object cannot (a function is not one either), nor one that requires a property an answer does not have.
 */
const cannotBeAnswered = (r: Reading, m: TS.Type): boolean => {
  const { ts, checker } = r.env
  if (m.flags & ts.TypeFlags.Void) return false
  if (m.flags & r.env.flags.primitive) return true
  if (m.flags & r.env.flags.instantiable) {
    const base = checker.getBaseConstraintOfType(m)
    return Boolean(base && base !== m && members(base).every((b) => cannotBeAnswered(r, b)))
  }
  if (m.flags & r.env.flags.opaque) return false
  if (m.isIntersection()) return m.types.some((part) => cannotBeAnswered(r, part))
  if (m.getCallSignatures().length || m.getConstructSignatures().length) return true
  return m
    .getProperties()
    .some(
      (prop) =>
        !(prop.flags & ts.SymbolFlags.Optional) &&
        prop.name !== 'answer' &&
        prop.name !== 'next' &&
        !prop.name.startsWith('__@') &&
        !INHERITED.has(prop.name),
    )
}

/** What a type declares under a name: its property's type, or its string index signature's. */
const typeUnder = (r: Reading, m: TS.Type, name: string): TS.Type | undefined => {
  const prop = m.getProperty(name)
  return prop ? r.env.checker.getTypeOfSymbol(prop) : r.env.checker.getIndexTypeOfType(m, r.env.ts.IndexKind.String)
}
/** Whether a type declares an `at` every value of it has. */
const requiresAt = (r: Reading, m: TS.Type): boolean => {
  const at = m.getProperty('at')
  return Boolean(at && !(at.flags & r.env.ts.SymbolFlags.Optional))
}

/** How to fix a result read as `type`, by the form it is written in. */
const resultFix = (r: Reading, expr: TS.Node): string => {
  const { ts } = r.env
  const bare = unwrapParens(ts, expr) ?? expr
  const typed = ts.isIdentifier(bare)
    ? `annotate ${bare.text}`
    : ts.isCallExpression(bare) || ts.isNewExpression(bare)
      ? `annotate the return of ${shown(bare.expression)}`
      : ts.isPropertyAccessExpression(bare) || ts.isElementAccessExpression(bare)
        ? `annotate the type of ${shown(bare.expression)}`
        : 'give it a type'
  return `${typed} with an at it must have (at: undefined where it stays), or return an object written out`
}

/**
 * Where a result of `type` goes: the `at` of each thing it may be, and for an answer the `next` it may come with.
 * `merged` says the result is a merge of type parameters, which TypeScript types as their intersection.
 */
const movesOfType = (r: Reading, type: Typed, mode: Mode, mask: number, expr: TS.Node, merged = false): Names => {
  const { ts, checker } = r.env
  let moves: Names = NONE
  for (const m of kept(r.env, type, mask | PRESENT | AWAITED)) {
    const text = checker.typeToString(m)
    if (m.flags & ts.TypeFlags.Any)
      return { why: `${shown(expr)} is any; give it a type that names the ${r.things} it moves to`, node: expr }
    if (m.flags & ts.TypeFlags.Void)
      return { why: `${shown(expr)} is void, which may be any value; ${resultFix(r, expr)}`, node: expr }
    if (mode === 'answer') {
      // A value of a type an answer is assignable to may be answered(...), with whatever move it comes with: its
      // `next`. One whose type requires what an answer lacks is the answer it is typed as.
      if (cannotBeAnswered(r, m)) continue
      const next = m.flags & r.env.flags.opaque ? undefined : typeUnder(r, m, 'next')
      if (!next || members(next).every((n) => n.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)))
        return {
          why: `the answer ${shown(expr)} is ${text}, which may be answered(...) with a move; return an object written out, or answered(...) where it moves`,
          node: expr,
        }
      moves = union(moves, movesOfType(r, next, 'next', 0, expr))
      if (isUnread(moves)) return moves
      continue
    }
    if (m.flags & (ts.TypeFlags.Unknown | r.env.flags.instantiable))
      return {
        why: `${shown(expr)} is ${text}; give it a type whose at names the ${r.things}`,
        node: expr,
      }
    // A value no object is moves nowhere: what it inherits under `at` (a string's method) is refused as no state.
    if (m.flags & r.env.flags.primitive) continue
    // A merge of type parameters takes its `at` from whichever of them has one last: each has to say which.
    const silent =
      merged && m.isIntersection()
        ? m.types.find((part) => !(part.flags & r.env.flags.primitive) && !requiresAt(r, part))
        : undefined
    if (silent)
      return {
        why: `${shown(expr)} is ${text}, a merge in which ${checker.typeToString(silent)} says nothing of at and may replace one; ${resultFix(r, expr)}`,
        node: expr,
      }
    // An `at` a type requires is what a value of it holds. One it leaves optional, or takes only by an index
    // signature, a value of a type that leaves `at` out may carry with any name, with no lie told; and one that
    // declares neither says nothing of it. An intersection whose members conflict (`{ kind: 'a' } & { kind: 'b' }`)
    // has no property because it has no value.
    if (requiresAt(r, m)) {
      moves = union(moves, namesOfType(r, checker.getTypeOfSymbol(m.getProperty('at')!), PRESENT, expr, 'the at of '))
    } else if (m.getProperty('at') || checker.getIndexTypeOfType(m, ts.IndexKind.String)) {
      return {
        why: `${shown(expr)} is ${text}, whose at is not one it must have, and may be any; ${resultFix(r, expr)}`,
        node: expr,
      }
    } else if (!checker.isTypeAssignableTo(m, checker.getNeverType()))
      return { why: `${shown(expr)} is ${text}, which says nothing of at; ${resultFix(r, expr)}`, node: expr }
    if (isUnread(moves)) return moves
  }
  return moves
}

/** Whether a result of `type` is read for a move at all: an answer only where it may be `answered(...)` with one. */
const carries = (r: Reading, type: Typed, mode: Mode): boolean =>
  mode === 'next' ||
  kept(r.env, type, PRESENT | AWAITED).some((m) => {
    if (cannotBeAnswered(r, m)) return false
    const next = m.flags & r.env.flags.opaque ? undefined : typeUnder(r, m, 'next')
    return (
      !next ||
      kept(r.env, next, PRESENT).some(
        (n) => !(n.flags & r.env.flags.primitive) || Boolean(n.flags & r.env.ts.TypeFlags.Void),
      )
    )
  })
/** What a result read off `type` goes to, unless under `strict` the value is unchecked. */
const movesOfChecked = (r: Reading, type: Typed, mode: Mode, mask: number, expr: TS.Node, merged = false): Names => {
  const strict = carries(r, type, mode)
    ? unchecked(r, expr, type, mode === 'next' ? ['at'] : ['next', 'at'])
    : undefined
  return strict ?? movesOfType(r, type, mode, mask, expr, merged)
}

/** Whether a call is the default library's `Object.assign`, which copies what each source holds onto the first. */
const isObjectAssign = (env: GraphEnv, expr: TS.CallExpression): boolean => {
  const { ts, checker, program } = env
  const callee = unwrapParens(ts, expr.expression)
  if (!callee || !ts.isPropertyAccessExpression(callee) || callee.name.text !== 'assign') return false
  const decl = checker.getResolvedSignature(expr)?.declaration
  return Boolean(decl && program.isSourceFileDefaultLibrary(decl.getSourceFile()))
}
/** Whether what a call returns is typed as an intersection of type parameters: a merge of what it is given. */
const isMergeOfParameters = (env: GraphEnv, expr: TS.CallExpression): boolean => {
  const { ts, checker } = env
  const decl = checker.getResolvedSignature(expr)?.declaration
  if (!decl || ts.isJSDocSignature(decl)) return false
  const returned = checker.getSignatureFromDeclaration(decl)?.getReturnType()
  // What a promise of one gives is one too: a type parameter's is read off the promise, not awaited.
  const given = members(returned ?? checker.getNeverType()).flatMap((m) =>
    m.symbol?.name === 'Promise' ? [...checker.getTypeArguments(m as TS.TypeReference)] : [m],
  )
  return given.some(
    (m) => m.isIntersection() && m.types.some((part) => Boolean(part.flags & ts.TypeFlags.TypeParameter)),
  )
}

/** Whether an object written out is no `answered(...)`: nothing in it can be the mark one carries, a symbol's. */
const isPlainAnswer = (r: Reading, obj: TS.ObjectLiteralExpression): boolean =>
  obj.properties.every(
    (prop) =>
      !r.env.ts.isSpreadAssignment(prop) &&
      !isNonComputedProtoProp(r.env, prop) &&
      (!prop.name || propName(r.env, prop.name) !== undefined),
  )

/**
 * Where an object written out goes: the `at` it is written with, the last of them winning, and what each spread or
 * name worked out after it may put there; with none of its own, the `at` of what it inherits (`__proto__:`).
 */
const movesOfLiteral = (r: Reading, obj: TS.ObjectLiteralExpression): Names =>
  once(r, obj, 'literal', () => movesOfLiteralOnce(r, obj))
const movesOfLiteralOnce = (r: Reading, obj: TS.ObjectLiteralExpression): Names => {
  const { ts, checker } = r.env
  let own: Names | undefined
  let after: Names = NONE
  let inherited: TS.Expression | undefined
  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const source = literalOf(r.env, prop.expression, r.cache)
      const spread =
        source && ts.isObjectLiteralExpression(source)
          ? movesOfLiteral(deeper(r), source)
          : movesOf(deeper(r), prop.expression, 'next', 0)
      // A spread with no `at` leaves the one before it; one with an `at` may replace it.
      after = union(after, spread)
      if (isUnread(after)) return after
      continue
    }
    if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === '__proto__') {
      inherited = prop.initializer
      continue
    }
    const name = prop.name && propName(r.env, prop.name)
    if (name === undefined && prop.name && ts.isComputedPropertyName(prop.name)) {
      // A key that is a symbol or a number is never `at`.
      const keyType = checker.getTypeAtLocation(prop.name.expression)
      if (members(keyType).every((k) => k.flags & (ts.TypeFlags.ESSymbolLike | ts.TypeFlags.NumberLike))) continue
      const keys = namesOf(deeper(r), prop.name.expression, 0)
      if (isUnread(keys) || keys.has('at'))
        return {
          why: `${shown(prop.name)} is ${said(r.env, keyType)}, which may be at; name the key, or give it a type that is not 'at'`,
          node: prop,
        }
      continue
    }
    if (name !== 'at') continue
    after = NONE
    if (ts.isPropertyAssignment(prop)) own = namesOf(deeper(r), prop.initializer, PRESENT)
    else if (ts.isShorthandPropertyAssignment(prop)) own = namesOf(deeper(r), prop.name, PRESENT)
    else if (ts.isGetAccessorDeclaration(prop)) {
      let got: Names = NONE
      for (const returned of returnsOf(ts, prop)) got = union(got, namesOf(deeper(r), returned, PRESENT))
      own = either(namesOfType(r, checker.getTypeAtLocation(prop), PRESENT, prop, 'the at of '), got)
    } else
      own = {
        why: `the at of ${shown(obj)} is ${said(r.env, checker.getTypeAtLocation(prop))}, a method, not a value; write at: with the ${r.things}`,
        node: prop,
      }
    if (isUnread(own)) return own
  }
  const base = own ?? (inherited ? leafMoves(deeper(r), inherited, 'next', 0) : NONE)
  return union(base, after)
}

const leafMoves = (r: Reading, e: TS.Expression, mode: Mode, mask: number): Names => {
  const { ts, checker } = r.env
  if (r.depth > DEEPEST) return tooDeep(r, e)
  if (ts.isAsExpression(e) || ts.isTypeAssertionExpression(e)) {
    const inner = movesOf(deeper(r), e.expression, mode, mask)
    return isUnread(inner) && !inner.strict
      ? movesOfChecked(r, checker.getTypeFromTypeNode(e.type), mode, mask, e)
      : inner
  }
  if (ts.isNonNullExpression(e)) return movesOf(deeper(r), e.expression, mode, mask | PRESENT)
  if (ts.isAwaitExpression(e)) return movesOf(deeper(r), e.expression, mode, mask)
  if (ts.isObjectLiteralExpression(e)) {
    if (mode === 'next') return movesOfLiteral(r, e)
    return isPlainAnswer(r, e) ? NONE : movesOfChecked(r, checker.getTypeAtLocation(e), mode, mask, e)
  }
  if (ts.isIdentifier(e)) {
    const symbol = resolveAlias(r.env, symbolOfExpr(r.env, e))
    const decl = symbol?.valueDeclaration
    if (
      decl &&
      ts.isVariableDeclaration(decl) &&
      decl.initializer &&
      ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const &&
      !isAmbient(r.env, decl)
    ) {
      const given = unwrapParens(ts, decl.initializer)!
      const written =
        !ts.isObjectLiteralExpression(given) || isReadOnlyConst(r.env, decl, r.cache)
          ? movesOf(deeper(r), decl.initializer, mode, mask)
          : undefined
      if (written && (!isUnread(written) || written.strict)) return written
    }
    return movesOfChecked(r, declaredTypesOf(r, e), mode, mask, e)
  }
  if (ts.isCallExpression(e)) {
    if (isAnswered(r.env, e.expression, r.library) && mode === 'answer') {
      const next = e.arguments[1]
      return next && !ts.isSpreadElement(next)
        ? movesOf(deeper(r), next, 'next', 0)
        : {
            why: `${shown(e)} is ${checker.typeToString(checker.getTypeAtLocation(e))}, given no change to read; write answered(answer, next)`,
            node: e,
          }
    }
    // What `Object.assign` makes takes its `at` from whichever source has one last: each is read for it.
    if (mode === 'next' && isObjectAssign(r.env, e)) {
      let moves: Names = NONE
      for (const source of e.arguments) {
        moves = union(
          moves,
          ts.isSpreadElement(source)
            ? {
                why: `${shown(source)} is ${checker.typeToString(checker.getTypeAtLocation(source.expression))}, spread into Object.assign; write each source out`,
                node: source,
              }
            : movesOf(deeper(r), source, 'next', 0),
        )
        if (isUnread(moves)) return moves
      }
      return moves
    }
    const merged = isMergeOfParameters(r.env, e)
    if (isObjectFreeze(r.env, e)) return movesOf(deeper(r), e.arguments[0]!, mode, mask)
    const byType = movesOfChecked(r, checker.getTypeAtLocation(e), mode, mask, e, merged)
    const helper = followed(r, e)
    if (!helper) return byType
    let byCode: Names = NONE
    for (const returned of returnsOf(ts, helper)) byCode = union(byCode, movesOf(deeper(r), returned, mode, mask))
    return either(byType, byCode)
  }
  if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
    const member = givenConst(r, e)
    if (
      member &&
      (!ts.isObjectLiteralExpression(unwrapParens(ts, member.initializer)!) || isReadOnlyConst(r.env, member, r.cache))
    ) {
      const given = movesOf(deeper(r), member.initializer!, mode, mask)
      if (!isUnread(given) || given.strict) return given
    }
    const written = writtenAt(r, e)
    if (written) {
      let moves: Names = NONE
      for (const value of written) moves = union(moves, movesOf(deeper(r), value, mode, mask))
      if (!isUnread(moves) || moves.strict) return moves
    }
    return movesOfChecked(r, declaredTypesOf(r, e), mode, mask, e)
  }
  return movesOfChecked(r, checker.getTypeAtLocation(e), mode, mask, e)
}

const readingOf = (
  env: GraphEnv,
  strict: boolean,
  library: TS.SourceFile | undefined,
  cache: SpreadCache,
  things: string,
): Reading => ({
  env,
  strict,
  library,
  cache,
  memo: memoOf(cache, `${strict} ${things}`),
  local: new Map(),
  cuts: { count: 0 },
  depth: 0,
  things,
})

/**
 * Where a handler goes by what its function returns: each value it returns, read as `movesOf` reads it. One of
 * `answers` returns its answer, and goes somewhere only as an answer that comes with a change (`answered`).
 */
export const readWritten = (fn: TS.FunctionLikeDeclaration, host: ReadWrittenHost): void => {
  const r = readingOf(host.env, host.strict, host.library, host.cache, 'state names')
  const mode: Mode = host.table === 'answers' ? 'answer' : 'next'
  for (const returned of returnsOf(host.env.ts, fn)) {
    const moves = movesOf(r, returned, mode, 0)
    if (isUnread(moves))
      host.markAnywhere(`could not statically read moves of ${where(host.path, host.on)}: ${moves.why}`, moves.node)
    else for (const target of moves) host.addMove(target)
  }
}

const readNames = (value: TS.Expression, host: ReadInitialHost): void => {
  const r = readingOf(
    host.env,
    host.strict,
    host.library,
    host.cache,
    host.what === 'arm' ? 'timer names' : 'state names',
  )
  const names = namesOf(r, value, 0)
  if (isUnread(names))
    host.markAny(`could not statically read ${where(host.path, host.what ?? 'initial')}: ${names.why}`, names.node)
  else for (const name of names) host.addInitial(name, value)
}

/** Every name a function `initial` can return, each value it returns read as `namesOf` reads it. */
export const readInitialWritten = (fn: TS.FunctionLikeDeclaration, host: ReadInitialHost): void => {
  const { ts, checker } = host.env
  // One that may end without a `return` gives no name there: TypeScript says so in what it returns.
  const returned = checker.getSignatureFromDeclaration(fn)?.getReturnType()
  if (returned && members(returned).some((m) => m.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void))) {
    host.markAny(
      `could not statically read ${where(host.path, host.what ?? 'initial')}: ${shown(fn)} returns ${checker.typeToString(returned)}, which is no name where it ends without one; return a state name on every path`,
      fn,
    )
    return
  }
  for (const returned of returnsOf(ts, fn)) readNames(returned, host)
}

/** Every name a value given as one may be: an `initial` given as a value, and the timer `arm` is given. */
export const readValueNames = (value: TS.Expression, host: ReadInitialHost): void => readNames(value, host)
