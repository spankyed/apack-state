// What a handler, an `initial` and an `arm` can name, read off TypeScript's declared types, for `@apackdev/state/graph`.
//
// A value is taken to be what its declared type says. Each `return` of a function is read for itself, through `?:`,
// `||`, `??`, `&&`, brackets, `satisfies` and `as const`; a name by the type it was declared with, not the one it is
// narrowed to where it is read; anything else by the type TypeScript gives it there. Where a value is written out (a
// literal, a `const` given one that nothing can write, a helper written in source) it is read as written, which says
// no more than its type and often less. A cast that lies, `any`, `eval`, a Proxy, a write through a wider name: what
// makes a value other than its type says is outside what is read here, and is caught where it runs
// (`createInspector({ graphs })`).
import type * as TS from 'typescript'
import {
  createSpreadCache,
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
  isObjectFreeze,
  mayCarryAnswered,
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
  readonly path: string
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

/** A value that could not be read: why, said so that it can be fixed, and where. */
interface Unread {
  readonly why: string
  readonly node: TS.Node
  /** Read off a type declared without a value, under `strict`: what is given it is not relied on either. */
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
  /** What each value read so far was read as, and the values being read: one met again in itself is not read. */
  readonly memo: Map<TS.Node, Map<string, Names>>
  readonly depth: number
  /** What the names read stand for, in a finding: `state names` or `timer names`. */
  readonly things: string
}

const caches = new WeakMap<TS.Program, SpreadCache>()
const cacheOf = (env: GraphEnv): SpreadCache => {
  let cache = caches.get(env.program)
  if (!cache) {
    cache = createSpreadCache(undefined)
    caches.set(env.program, cache)
  }
  return cache
}

const memos = new WeakMap<TS.Program, Map<string, Reading['memo']>>()
/** What values read in a program were read as, for a reading of one kind: what is said of one depends on its kind. */
const memoOf = (env: GraphEnv, kind: string): Reading['memo'] => {
  let byKind = memos.get(env.program)
  if (!byKind) {
    byKind = new Map()
    memos.set(env.program, byKind)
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
  if (m.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void)) return 'falsy'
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

/** The members of a type a value of it may be where `mask` holds. */
const kept = (env: GraphEnv, type: Typed, mask: number): TS.Type[] =>
  each(type).filter((m) => {
    if (m.flags & env.ts.TypeFlags.Never) return false
    const is = truthiness(env, m)
    if (mask & TRUTHY && is === 'falsy') return false
    if (mask & FALSY && is === 'truthy') return false
    if (mask & PRESENT && m.flags & (env.ts.TypeFlags.Null | env.ts.TypeFlags.Undefined | env.ts.TypeFlags.Void))
      return false
    return true
  })

/** Each value an expression may be, through `?:`, `||`, `??`, `&&`, `,`, brackets, `satisfies` and `as const`. */
const leavesOf = (
  ts: GraphEnv['ts'],
  expr: TS.Expression,
  mask: number,
  out: Array<{ readonly expr: TS.Expression; readonly mask: number }>,
): void => {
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

/** The name a value is read off, at the root of what is called or read from it. */
const rootOf = (ts: GraphEnv['ts'], expr: TS.Node): TS.Node => {
  let cur = expr
  for (;;) {
    if (ts.isCallExpression(cur) || ts.isNewExpression(cur)) cur = cur.expression
    else if (ts.isTaggedTemplateExpression(cur)) cur = cur.tag
    else if (
      ts.isPropertyAccessExpression(cur) ||
      ts.isElementAccessExpression(cur) ||
      ts.isParenthesizedExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isAwaitExpression(cur)
    )
      cur = cur.expression
    else return cur
  }
}

/** Under `strict`, what a value is read off, where TypeScript never checked the type it was given against a value. */
const unchecked = (r: Reading, expr: TS.Node): Unread | undefined => {
  if (!r.strict) return undefined
  const { ts, checker } = r.env
  const root = rootOf(ts, expr)
  const rootDecl = ts.isIdentifier(root) ? resolveAlias(r.env, symbolOfExpr(r.env, root))?.valueDeclaration : undefined
  const signature =
    ts.isCallExpression(expr) || ts.isNewExpression(expr) || ts.isTaggedTemplateExpression(expr)
      ? checker.getResolvedSignature(expr)?.declaration
      : undefined
  // A name taken apart from a value is read off what that value is read off.
  let bound: TS.Node | undefined = rootDecl
  while (bound && (ts.isBindingElement(bound) || ts.isObjectBindingPattern(bound) || ts.isArrayBindingPattern(bound)))
    bound = bound.parent
  const from =
    bound !== rootDecl && bound && ts.isVariableDeclaration(bound) && bound.initializer && r.depth < DEEPEST
      ? unchecked({ ...r, depth: r.depth + 1 }, bound.initializer)
      : undefined
  if (from) return { ...from, node: expr }
  if (!isAmbient(r.env, rootDecl) && !isAmbient(r.env, signature)) return undefined
  return {
    why: `${shown(expr)} is read off a type declared without a value; give it one TypeScript checks, or leave --strict off`,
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
      return { why: `${what}${shown(expr)} is ${typeText}; ${fixFor(r, expr, type)}`, node: expr }
    }
    names.add(m.value)
  }
  return names
}

/**
 * The types a value may be, each as declared rather than as narrowed where it is read: a name's, the one it was declared
 * with; a property's, the one each thing it is read off declares for it (or its index signature, and nothing where
 * one declares neither); anything else's, the one TypeScript gives it there.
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
          ? keyTypes.map((k) => String((k as TS.LiteralType).value))
          : undefined
    if (keys) {
      const parts: TS.Type[] = []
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
          // What one of them does not declare is not there: reading it gives `undefined`.
          parts.push(...(type ? members(type) : [checker.getUndefinedType()]))
        }
      }
      if (parts.length) return parts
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
 * other, and where both are, the code may show what a type that leaves `at` out hides.
 */
const either = (a: Names, b: Names): Names => (isUnread(a) ? b : isUnread(b) ? a : union(a, b))

const deeper = (r: Reading): Reading => ({ ...r, depth: r.depth + 1 })

/** What a value being read is recorded as while it is read. */
const READING: Unread = { why: '', node: undefined as unknown as TS.Node }
/** What `read` makes of `node` read as `key`, made once however many ways lead to it. */
const once = (r: Reading, node: TS.Node, key: string, read: () => Names): Names => {
  let byKey = r.memo.get(node)
  if (!byKey) {
    byKey = new Map()
    r.memo.set(node, byKey)
  }
  const known = byKey.get(key)
  if (known) return known === READING ? { why: `${shown(node)} is read through itself; write it out`, node } : known
  byKey.set(key, READING)
  const names = read()
  byKey.set(key, names)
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
  if (!callee || !ts.isIdentifier(callee) || r.depth >= DEEPEST) return undefined
  const symbol = resolveAlias(r.env, symbolOfExpr(r.env, callee))
  // A function declared with overloads is its implementation, and one a module exports by default what it exports.
  const fn =
    namedFunction(r.env, symbol) ??
    symbol?.declarations?.find((d): d is TS.FunctionDeclaration => ts.isFunctionDeclaration(d) && Boolean(d.body)) ??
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
  if (r.depth > DEEPEST) return { why: `${shown(e)} is read through too many names; write it out`, node: e }
  if (ts.isStringLiteralLike(e)) return namesOfType(r, checker.getTypeAtLocation(e), mask, e)
  if (ts.isAsExpression(e) || ts.isTypeAssertionExpression(e)) {
    const inner = namesOf(deeper(r), e.expression, mask)
    return isUnread(inner) ? namesOfType(r, checker.getTypeFromTypeNode(e.type), mask, e) : inner
  }
  if (ts.isNonNullExpression(e)) return namesOf(deeper(r), e.expression, mask | PRESENT)
  if (ts.isAwaitExpression(e)) return namesOf(deeper(r), e.expression, mask)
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
    return unchecked(r, e) ?? namesOfType(r, declaredTypesOf(r, e), mask, e)
  }
  if (ts.isCallExpression(e)) {
    if (isObjectFreeze(r.env, e)) return namesOf(deeper(r), e.arguments[0]!, mask)
    const strict = unchecked(r, e)
    if (strict) return strict
    const byType = namesOfType(
      r,
      checker.getAwaitedType(checker.getTypeAtLocation(e)) ?? checker.getTypeAtLocation(e),
      mask,
      e,
    )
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
      if (!isUnread(names)) return names
    }
    return unchecked(r, e) ?? namesOfType(r, declaredTypesOf(r, e), mask, e)
  }
  return unchecked(r, e) ?? namesOfType(r, checker.getTypeAtLocation(e), mask, e)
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

/** Where a result of `type` goes: the `at` of each thing it may be, and for an answer the `next` it comes with. */
const movesOfType = (r: Reading, type: Typed, mode: Mode, mask: number, expr: TS.Node): Names => {
  const { ts, checker } = r.env
  let moves: Names = NONE
  for (const m of kept(r.env, awaitedOf(r.env, type), mask | PRESENT)) {
    if (m.flags & ts.TypeFlags.Any)
      return { why: `${shown(expr)} is any; give it a type that names the ${r.things} it moves to`, node: expr }
    if (mode === 'answer') {
      const next = m.getProperty('next')
      if (next && m.getProperty('answer')) {
        moves = union(moves, movesOfType(r, checker.getTypeOfSymbol(next), 'next', 0, expr))
      } else if (mayCarryAnswered(r.env, m)) {
        return {
          why: `the answer ${shown(expr)} is ${checker.typeToString(m)}, which may be answered(...) with a move; give the answer a type of its own, or return answered(...) where it moves`,
          node: expr,
        }
      }
      continue
    }
    if (m.flags & (ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter))
      return {
        why: `${shown(expr)} is ${checker.typeToString(m)}; give it a type whose at names the ${r.things}`,
        node: expr,
      }
    // A value no object is moves nowhere: what it inherits under `at` (a string's method) is refused as no state.
    if (m.flags & r.env.flags.primitive) continue
    // A type that names no `at` but takes any name (an index signature) may hold one. One that does neither says
    // nothing of it: under structural typing a value of it may carry any `at`, with no lie told. An intersection whose
    // members conflict (`{ kind: 'a' } & { kind: 'b' }`) has no property because it has no value.
    const at = m.getProperty('at')
    const atType = at ? checker.getTypeOfSymbol(at) : checker.getIndexTypeOfType(m, ts.IndexKind.String)
    if (atType) moves = union(moves, namesOfType(r, atType, PRESENT, expr, 'the at of '))
    else if (!checker.isTypeAssignableTo(m, checker.getNeverType()))
      return {
        why: `${shown(expr)} is ${checker.typeToString(m)}, which says nothing of at; return an object written out, or declare at?: never (or at: the state) on its type`,
        node: expr,
      }
    if (isUnread(moves)) return moves
  }
  return moves
}

/** What each value of a type comes to once it is awaited. */
const awaitedOf = (env: GraphEnv, type: Typed): TS.Type[] => each(type).map((m) => env.checker.getAwaitedType(m) ?? m)

/** Whether a result of `type` is read for a move at all: an answer only where it may come with a change. */
const carries = (r: Reading, type: Typed, mode: Mode): boolean =>
  kept(r.env, awaitedOf(r.env, type), PRESENT).some(
    (m) => mode === 'next' || Boolean(m.getProperty('next') && m.getProperty('answer')) || mayCarryAnswered(r.env, m),
  )
/** What a result read off `type` goes to, unless under `strict` it is read off a type declared without a value. */
const movesOfChecked = (r: Reading, type: Typed, mode: Mode, mask: number, expr: TS.Node): Names => {
  const strict = unchecked(r, expr)
  return strict && carries(r, type, mode) ? strict : movesOfType(r, type, mode, mask, expr)
}

/**
 * Where an object written out goes: the `at` it is written with, the last of them winning, and what each spread or
 * name worked out after it may put there; with none of its own, the `at` of what it inherits (`__proto__:`).
 */
const movesOfLiteral = (r: Reading, obj: TS.ObjectLiteralExpression): Names => {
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
      continue
    }
    if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === '__proto__') {
      inherited = prop.initializer
      continue
    }
    const name = prop.name && propName(r.env, prop.name)
    if (name === undefined && prop.name && ts.isComputedPropertyName(prop.name)) {
      const keys = namesOf(deeper(r), prop.name.expression, 0)
      if (isUnread(keys) || keys.has('at'))
        return { why: `${shown(prop.name)} may be at; name the key, or give it a type that is not 'at'`, node: prop }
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
    } else own = { why: `the at of ${shown(obj)} is not a value; write at: with the ${r.things}`, node: prop }
    if (isUnread(own)) return own
  }
  const base = own ?? (inherited ? leafMoves(deeper(r), inherited, 'next', 0) : NONE)
  return union(base, after)
}

const leafMoves = (r: Reading, e: TS.Expression, mode: Mode, mask: number): Names => {
  const { ts, checker } = r.env
  if (r.depth > DEEPEST) return { why: `${shown(e)} is read through too many names; write it out`, node: e }
  if (ts.isAsExpression(e) || ts.isTypeAssertionExpression(e)) {
    const inner = movesOf(deeper(r), e.expression, mode, mask)
    return isUnread(inner) ? movesOfType(r, checker.getTypeFromTypeNode(e.type), mode, mask, e) : inner
  }
  if (ts.isNonNullExpression(e)) return movesOf(deeper(r), e.expression, mode, mask | PRESENT)
  if (ts.isAwaitExpression(e)) return movesOf(deeper(r), e.expression, mode, mask)
  if (ts.isObjectLiteralExpression(e))
    return mode === 'next' ? movesOfLiteral(r, e) : movesOfType(r, checker.getTypeAtLocation(e), mode, mask, e)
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
        : { why: `${shown(e)} is given no change to read; write answered(answer, next)`, node: e }
    }
    if (isObjectFreeze(r.env, e)) return movesOf(deeper(r), e.arguments[0]!, mode, mask)
    const byType = movesOfChecked(r, checker.getTypeAtLocation(e), mode, mask, e)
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
      if (!isUnread(moves)) return moves
    }
    return movesOfChecked(r, declaredTypesOf(r, e), mode, mask, e)
  }
  return movesOfChecked(r, checker.getTypeAtLocation(e), mode, mask, e)
}

/**
 * Where a handler goes by what its function returns: each value it returns, read as `movesOf` reads it. One of
 * `answers` returns its answer, and goes somewhere only as an answer that comes with a change (`answered`).
 */
export const readWritten = (fn: TS.FunctionLikeDeclaration, host: ReadWrittenHost): void => {
  const r: Reading = {
    env: host.env,
    strict: host.strict,
    library: host.library,
    cache: cacheOf(host.env),
    memo: memoOf(host.env, `${host.strict} state names`),
    depth: 0,
    things: 'state names',
  }
  const mode: Mode = host.table === 'answers' ? 'answer' : 'next'
  for (const returned of returnsOf(host.env.ts, fn)) {
    const moves = movesOf(r, returned, mode, 0)
    if (isUnread(moves))
      host.markAnywhere(`could not statically read moves of ${where(host.path, host.on)}: ${moves.why}`, moves.node)
    else for (const target of moves) host.addMove(target)
  }
}

const readNames = (value: TS.Expression, host: ReadInitialHost): void => {
  const r: Reading = {
    env: host.env,
    strict: host.strict,
    library: undefined,
    cache: cacheOf(host.env),
    memo: memoOf(host.env, `${host.strict} ${host.what === 'arm' ? 'timer names' : 'state names'}`),
    depth: 0,
    things: host.what === 'arm' ? 'timer names' : 'state names',
  }
  const names = namesOf(r, value, 0)
  if (isUnread(names))
    host.markAny(`could not statically read ${where(host.path, host.what ?? 'initial')}: ${names.why}`, names.node)
  else for (const name of names) host.addInitial(name, value)
}

/** Every name a function `initial` can return, each value it returns read as `namesOf` reads it. */
export const readInitialWritten = (fn: TS.FunctionLikeDeclaration, host: ReadInitialHost): void => {
  for (const returned of returnsOf(host.env.ts, fn)) readNames(returned, host)
}

/** Every name a value given as one may be: an `initial` given as a value, and the timer `arm` is given. */
export const readValueNames = (value: TS.Expression, host: ReadInitialHost): void => readNames(value, host)
