// What an object or array written out as a `const` holds, read where it is written, for `@apackdev/state/graph`. A
// `const` literal is read as written only where nothing can write it: every name for it is a read, its spread, or what
// a function returns, and none is exported unless every object in it is frozen. Any other use may hand it to code
// that writes it, so what it holds is then only what its type says.
import type * as TS from 'typescript'
import type { TsModule } from './program.ts'
import {
  constOf,
  enclosingFunction,
  isNonComputedProtoProp,
  isObjectFreeze,
  isPureTypeNode,
  isStateDefinitionCall,
  propName,
  real,
  resolveAlias,
  symbolOfExpr,
  unwrapAssertions,
  unwrapParens,
  writtenKey,
  type GraphEnv,
} from './types.ts'

/** How many `const`s and spreads deep a literal is followed. */
const DEEPEST = 64

export interface SpreadCache {
  readonly library: TS.SourceFile | undefined
  /** Each `const` asked about, and whether nothing can write it. */
  readonly readOnly: Map<TS.VariableDeclaration, boolean>
  /** Each file's identifiers by their text, gathered once for every name asked about in it. */
  readonly names: Map<TS.SourceFile, Map<string, TS.Identifier[]>>
  readonly flattened: Map<TS.ObjectLiteralExpression, readonly FlattenedEntry[]>
}

export const createSpreadCache = (library: TS.SourceFile | undefined): SpreadCache => ({
  library,
  readOnly: new Map(),
  names: new Map(),
  flattened: new Map(),
})

export type FlattenedEntry =
  | {
      readonly kind: 'prop'
      readonly name: string
      readonly node: TS.PropertyAssignment | TS.ShorthandPropertyAssignment | TS.MethodDeclaration
      readonly fromSpread: boolean
    }
  | {
      /** An entry of a name whose value is not what is written: a getter or setter. */
      readonly kind: 'accessor'
      readonly name: string
      readonly node: TS.AccessorDeclaration
      readonly fromSpread: boolean
    }
  | {
      readonly kind: 'unread'
      readonly node: TS.ObjectLiteralElementLike
      readonly fromSpread: boolean
    }

const isConstAssertion = (ts: TsModule, node: TS.Node): node is TS.AsExpression | TS.TypeAssertion =>
  (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
  ts.isTypeReferenceNode(node.type) &&
  ts.isIdentifier(node.type.typeName) &&
  node.type.typeName.text === 'const'

/** Strips what leaves a value as it is: brackets, `satisfies` and `as const`. */
export const unwrapTransparent = (ts: TsModule, node: TS.Node | undefined): TS.Node | undefined => {
  let cur = node
  while (cur && (ts.isParenthesizedExpression(cur) || ts.isSatisfiesExpression(cur) || isConstAssertion(ts, cur)))
    cur = cur.expression
  return cur
}

/** Strips what leaves a value as it is, and `Object.freeze(...)`, which returns what it is given. */
export const unwrapTransparentOrFreeze = (env: GraphEnv, node: TS.Node | undefined): TS.Node | undefined => {
  let cur = node
  while (cur) {
    cur = unwrapTransparent(env.ts, cur)
    if (cur && isObjectFreeze(env, cur)) cur = cur.arguments[0]
    else break
  }
  return cur
}

const isExported = (ts: TsModule, decl: TS.VariableDeclaration): boolean => {
  const statement = decl.parent.parent
  if (ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
    return true
  // A script's top-level names are the realm's: any other script reaches them.
  return !ts.isExternalModule(decl.getSourceFile()) && ts.isSourceFile(statement.parent)
}

/** Whether every object written in `node` is frozen, so that nothing can write any of it. */
const isDeeplyFrozen = (env: GraphEnv, node: TS.Node | undefined, depth = 0): boolean => {
  const { ts } = env
  const cur = unwrapTransparent(ts, node)
  if (!cur || depth > DEEPEST) return false
  if (ts.isObjectLiteralExpression(cur) || ts.isArrayLiteralExpression(cur)) return false
  // What a function holds is not read as data.
  if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) return true
  if (!isObjectFreeze(env, cur)) {
    const type = env.checker.getTypeAtLocation(cur)
    return real(env, type).every((m) => Boolean(m.flags & env.flags.primitive))
  }
  const inner = unwrapTransparent(ts, cur.arguments[0])
  if (!inner) return false
  if (ts.isArrayLiteralExpression(inner))
    return inner.elements.every((el) => !ts.isSpreadElement(el) && isDeeplyFrozen(env, el, depth + 1))
  if (!ts.isObjectLiteralExpression(inner)) return false
  return inner.properties.every(
    (p) =>
      (ts.isPropertyAssignment(p) && isDeeplyFrozen(env, p.initializer, depth + 1)) ||
      (ts.isShorthandPropertyAssignment(p) && isDeeplyFrozen(env, p.name, depth + 1)) ||
      ts.isMethodDeclaration(p),
  )
}

const namesIn = (env: GraphEnv, file: TS.SourceFile, cache: SpreadCache): Map<string, TS.Identifier[]> => {
  let found = cache.names.get(file)
  if (found) return found
  found = new Map()
  const into = found
  const visit = (node: TS.Node): void => {
    if (env.ts.isIdentifier(node)) {
      const list = into.get(node.text)
      if (list) list.push(node)
      else into.set(node.text, [node])
    }
    env.ts.forEachChild(node, visit)
  }
  visit(file)
  cache.names.set(file, found)
  return found
}

const COMPARE = new Set<number>()
const comparisons = (ts: TsModule): ReadonlySet<number> => {
  if (!COMPARE.size)
    for (const kind of [
      ts.SyntaxKind.EqualsEqualsToken,
      ts.SyntaxKind.EqualsEqualsEqualsToken,
      ts.SyntaxKind.ExclamationEqualsToken,
      ts.SyntaxKind.ExclamationEqualsEqualsToken,
      ts.SyntaxKind.InKeyword,
      ts.SyntaxKind.InstanceOfKeyword,
    ])
      COMPARE.add(kind)
  return COMPARE
}

const TABLES: ReadonlySet<string> = new Set(['starts', 'loads', 'follows', 'calls', 'arms'])

/**
 * Whether a call is an entry of a table of declarations, made by what the table is handed, in a definition the kernel
 * is given (a function written so anywhere else is called by whoever has it).
 */
const isTableEntry = (env: GraphEnv, call: TS.CallExpression, cache: SpreadCache, depth: number): boolean => {
  const { ts } = env
  const named = call.parent
  const body = named && ts.isPropertyAssignment(named) && named.initializer === call ? named.parent : undefined
  let table: TS.Node | undefined = body?.parent
  while (table && ts.isParenthesizedExpression(table)) table = table.parent
  if (!table || !ts.isArrowFunction(table) || !table.parent || !ts.isPropertyAssignment(table.parent)) return false
  const kind = propName(env, table.parent.name)
  return (
    kind !== undefined &&
    TABLES.has(kind) &&
    madeByHelper(env, call.expression, table, kind as TableKind) &&
    depth < DEEPEST &&
    isStateObject(env, table.parent.parent, cache, depth + 1)
  )
}

/**
 * Whether an object written out is a state's: the definition the kernel is given, one of the states written in one,
 * or a `const` nothing can write whose every name is spread into one of those.
 */
const isStateObject = (env: GraphEnv, obj: TS.Node, cache: SpreadCache, depth: number): boolean => {
  const { ts } = env
  if (depth > DEEPEST) return false
  let cur = obj
  while (cur.parent && (ts.isParenthesizedExpression(cur.parent) || ts.isSatisfiesExpression(cur.parent)))
    cur = cur.parent
  const p = cur.parent
  if (!p) return false
  if (ts.isCallExpression(p)) return p.arguments.includes(cur as TS.Expression) && isStateDefinitionCall(env, p)
  if (ts.isPropertyAssignment(p) && p.initializer === cur) {
    const states = p.parent.parent
    return (
      ts.isPropertyAssignment(states) &&
      propName(env, states.name) === 'states' &&
      isStateObject(env, states.parent, cache, depth + 1)
    )
  }
  if (ts.isVariableDeclaration(p) && p.initializer === cur && ts.isIdentifier(p.name)) {
    if (!(ts.getCombinedNodeFlags(p) & ts.NodeFlags.Const) || isExported(ts, p)) return false
    const symbol = env.checker.getSymbolAtLocation(p.name)
    const refs = (namesIn(env, p.getSourceFile(), cache).get(p.name.text) ?? []).filter(
      (ref) => ref !== p.name && resolveAlias(env, symbolOfExpr(env, ref)) === symbol,
    )
    return (
      refs.length > 0 &&
      refs.every((ref) => {
        const spread = ref.parent
        return ts.isSpreadAssignment(spread) && isStateObject(env, spread.parent, cache, depth + 1)
      })
    )
  }
  return false
}

/**
 * Whether a value goes, as it is or inside another, only where nothing writes it: to the kernel, which freezes a
 * definition and writes nothing it is handed, as a definition, a table entry's options or what a handler returns; or
 * into a `const` nothing can write.
 */
const heldByKernel = (env: GraphEnv, value: TS.Node, cache: SpreadCache, depth: number, returned = false): boolean => {
  const { ts } = env
  let cur = value
  for (;;) {
    const p = cur.parent as TS.Node | undefined
    if (!p) return false
    // It goes on as it is.
    if (
      ((ts.isParenthesizedExpression(p) ||
        ts.isAsExpression(p) ||
        ts.isTypeAssertionExpression(p) ||
        ts.isSatisfiesExpression(p) ||
        ts.isNonNullExpression(p)) &&
        p.expression === cur) ||
      (ts.isConditionalExpression(p) && p.condition !== cur) ||
      (ts.isBinaryExpression(p) &&
        (p.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
          p.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
          p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
          (p.operatorToken.kind === ts.SyntaxKind.CommaToken && p.right === cur))) ||
      (ts.isCallExpression(p) && isObjectFreeze(env, p) && p.arguments[0] === cur)
    ) {
      cur = p
      continue
    }
    // It goes inside another, and goes where that does.
    if (
      (ts.isPropertyAssignment(p) && p.initializer === cur) ||
      (ts.isShorthandPropertyAssignment(p) && p.name === cur) ||
      ((ts.isSpreadAssignment(p) || ts.isSpreadElement(p)) && p.expression === cur)
    ) {
      cur = p.parent
      continue
    }
    if (ts.isObjectLiteralExpression(p) || ts.isArrayLiteralExpression(p)) {
      cur = p
      continue
    }
    // Where it ends up. What a function a name is given returns goes to whoever calls it by that name.
    if (ts.isVariableDeclaration(p) && p.initializer === cur)
      return Boolean(
        !returned &&
        ts.getCombinedNodeFlags(p) & ts.NodeFlags.Const &&
        depth < DEEPEST &&
        isReadOnlyConst(env, p, cache, depth + 1),
      )
    if (ts.isCallExpression(p) && p.arguments.includes(cur as TS.Expression))
      return isStateDefinitionCall(env, p) || isTableEntry(env, p, cache, depth)
    if (ts.isReturnStatement(p)) {
      const fn = enclosingFunction(ts, p)
      return Boolean(fn && depth < DEEPEST && heldByKernel(env, fn, cache, depth + 1, true))
    }
    if (ts.isArrowFunction(p) && p.body === cur) return depth < DEEPEST && heldByKernel(env, p, cache, depth + 1, true)
    return false
  }
}

/**
 * Whether a use of a name leaves what it names as written. The name, and any property read off it, may be read: a
 * value no object can be is anything, and an object reached that way may be tested, compared, or go where nothing
 * writes it (`heldByKernel`). Written to, deleted, counted up or down, or handed on otherwise (to a call, another name,
 * a method's `this`), it may be written.
 */
const leavesAsWritten = (env: GraphEnv, ref: TS.Identifier, cache: SpreadCache, depth: number): boolean => {
  const { ts } = env
  let top: TS.Node = ref
  for (;;) {
    const p = top.parent as TS.Node | undefined
    if (!p) return true
    if (
      ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === top) ||
      ((ts.isParenthesizedExpression(p) ||
        ts.isAsExpression(p) ||
        ts.isTypeAssertionExpression(p) ||
        ts.isSatisfiesExpression(p) ||
        ts.isNonNullExpression(p)) &&
        p.expression === top)
    ) {
      top = p
      continue
    }
    break
  }
  const p = top.parent as TS.Node
  if (
    ts.isBinaryExpression(p) &&
    p.left === top &&
    p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    p.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  )
    return false
  if (
    (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) &&
    (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)
  )
    return false
  if (ts.isDeleteExpression(p)) return false
  // A destructuring assignment writes what is named in its pattern.
  for (let at: TS.Node = top; at.parent; at = at.parent) {
    const up = at.parent
    if (ts.isBinaryExpression(up) && up.left === at && up.operatorToken.kind === ts.SyntaxKind.EqualsToken) return false
    if ((ts.isForOfStatement(up) || ts.isForInStatement(up)) && up.initializer === at) return false
    if (
      !ts.isObjectLiteralExpression(up) &&
      !ts.isArrayLiteralExpression(up) &&
      !ts.isPropertyAssignment(up) &&
      !ts.isShorthandPropertyAssignment(up) &&
      !ts.isSpreadElement(up) &&
      !ts.isSpreadAssignment(up)
    )
      break
  }
  const type = env.checker.getTypeAtLocation(top)
  if (real(env, type).every((m) => Boolean(m.flags & env.flags.primitive))) return true
  return (
    ts.isTypeOfExpression(p) ||
    ts.isVoidExpression(p) ||
    (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) ||
    (ts.isBinaryExpression(p) && comparisons(ts).has(p.operatorToken.kind)) ||
    (ts.isConditionalExpression(p) && p.condition === top) ||
    ((ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p)) && p.expression === top) ||
    heldByKernel(env, top, cache, depth)
  )
}

/**
 * Whether nothing can write the value a `const` is given: it is given one here, and either every object in it is
 * frozen or it is not exported and every use of its name in its file leaves it as written (`leavesAsWritten`).
 */
export const isReadOnlyConst = (
  env: GraphEnv,
  decl: TS.VariableDeclaration,
  cache: SpreadCache,
  depth = 0,
): boolean => {
  const known = cache.readOnly.get(decl)
  if (known !== undefined) return known
  const { ts, checker } = env
  // Asked again while it is being answered, through names given one another, it is not known to be.
  cache.readOnly.set(decl, false)
  let answer = false
  if (decl.initializer && ts.isIdentifier(decl.name) && !decl.getSourceFile().isDeclarationFile) {
    if (isDeeplyFrozen(env, decl.initializer)) answer = true
    else if (!isExported(ts, decl)) {
      const symbol = checker.getSymbolAtLocation(decl.name)
      const refs = namesIn(env, decl.getSourceFile(), cache).get(decl.name.text) ?? []
      answer = refs.every((ref) => {
        if (ref === decl.name) return true
        // A name in a type says nothing of a value, and one exported by a specifier is reached from elsewhere.
        if (isPureTypeNode(ts, ref.parent) || ts.isQualifiedName(ref.parent)) return true
        if (ts.isExportSpecifier(ref.parent) || ts.isExportAssignment(ref.parent)) return false
        if (resolveAlias(env, symbolOfExpr(env, ref)) !== symbol) return true
        return leavesAsWritten(env, ref, cache, depth)
      })
    }
  }
  cache.readOnly.set(decl, answer)
  return answer
}

/**
 * The object literal a value is where it is written: in place, through `const`s nothing can write, and down
 * properties of one. `undefined` where it is anything else.
 */
/** The literals being flattened, each in the reading of the one before: one reached through itself is not read. */
const flattening = new Set<TS.ObjectLiteralExpression>()

export const literalOf = (
  env: GraphEnv,
  node: TS.Node | undefined,
  cache: SpreadCache,
  depth = 0,
): TS.ObjectLiteralExpression | TS.ArrayLiteralExpression | undefined => {
  const { ts } = env
  const cur = unwrapTransparentOrFreeze(env, node)
  if (!cur || depth > DEEPEST || flattening.size > DEEPEST) return undefined
  if (ts.isObjectLiteralExpression(cur) || ts.isArrayLiteralExpression(cur)) return cur
  const decl = constOf(env, cur)
  if (decl) return isReadOnlyConst(env, decl, cache) ? literalOf(env, decl.initializer, cache, depth + 1) : undefined
  if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
    const key = ts.isPropertyAccessExpression(cur) ? cur.name.text : writtenKey(env, cur.argumentExpression)
    const under = key === undefined ? undefined : literalOf(env, cur.expression, cache, depth + 1)
    if (!under || !ts.isObjectLiteralExpression(under)) return undefined
    const found = findFlattenedOption(flattenObjectLiteral(env, under, cache), key!)
    if (!found || found.overwrittenByUnread || found.entry.kind !== 'prop') return undefined
    const { node: entry } = found.entry
    if (ts.isPropertyAssignment(entry)) return literalOf(env, entry.initializer, cache, depth + 1)
    if (ts.isShorthandPropertyAssignment(entry)) return literalOf(env, entry.name, cache, depth + 1)
  }
  return undefined
}

const dedupeEntries = (raw: readonly FlattenedEntry[]): readonly FlattenedEntry[] => {
  const lastIndexByName = new Map<string, number>()
  const lastUnreadByNode = new Map<TS.ObjectLiteralElementLike, number>()
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]!
    if (item.kind === 'unread') lastUnreadByNode.set(item.node, i)
    else lastIndexByName.set(item.name, i)
  }
  return raw.filter((item, i) => {
    if (item.kind === 'prop') return lastIndexByName.get(item.name) === i
    if (item.kind === 'accessor') {
      const last = lastIndexByName.get(item.name)!
      return last === i || raw[last]!.kind === 'accessor'
    }
    return lastUnreadByNode.get(item.node) === i
  })
}

const classify = (
  env: GraphEnv,
  prop: TS.ObjectLiteralElementLike,
  fromSpread: boolean,
): FlattenedEntry | undefined => {
  const { ts } = env
  if (ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) {
    const name = propName(env, prop.name)
    return name === undefined
      ? { kind: 'unread', node: prop, fromSpread }
      : { kind: 'accessor', name, node: prop, fromSpread }
  }
  if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) {
    // `__proto__:` sets what an object inherits, not a property of its own: a spread copies nothing of it, and what
    // the object it is written in inherits is not read.
    if (isNonComputedProtoProp(env, prop)) return fromSpread ? undefined : { kind: 'unread', node: prop, fromSpread }
    const name = propName(env, prop.name)
    return name === undefined
      ? { kind: 'unread', node: prop, fromSpread }
      : { kind: 'prop', name, node: prop, fromSpread }
  }
  return { kind: 'unread', node: prop, fromSpread }
}

/**
 * An object literal's entries, the last of each name winning, with each spread of a `const` object literal nothing
 * can write (`literalOf`) put in its place. A spread of an object with a getter is not: the getter runs as it is
 * spread. Any other spread, a name worked out, and `__proto__:` are `unread`.
 */
export const flattenObjectLiteral = (
  env: GraphEnv,
  obj: TS.ObjectLiteralExpression,
  cache: SpreadCache,
): readonly FlattenedEntry[] => {
  const { ts } = env
  const cached = cache.flattened.get(obj)
  if (cached) return cached
  const unread = (node: TS.ObjectLiteralElementLike): FlattenedEntry => ({ kind: 'unread', node, fromSpread: false })
  if (flattening.has(obj) || flattening.size > DEEPEST) return obj.properties.map(unread)
  flattening.add(obj)
  try {
    const raw: FlattenedEntry[] = []
    // Where a spread is of a literal already being read, what is read here is not all there is to read of it.
    let whole = true
    for (const prop of obj.properties) {
      if (!ts.isSpreadAssignment(prop)) {
        const entry = classify(env, prop, false)
        if (entry) raw.push(entry)
        continue
      }
      const source = literalOf(env, prop.expression, cache)
      if (
        !source ||
        !ts.isObjectLiteralExpression(source) ||
        flattening.has(source) ||
        source.properties.some((p) => ts.isGetAccessorDeclaration(p))
      ) {
        whole &&= !(source && ts.isObjectLiteralExpression(source) && flattening.has(source))
        raw.push(unread(prop))
        continue
      }
      for (const entry of flattenObjectLiteral(env, source, cache)) {
        // What an object inherits is not copied by a spread of it.
        if (entry.kind === 'unread' && !entry.fromSpread && isNonComputedProtoProp(env, entry.node)) continue
        raw.push({ ...entry, fromSpread: true })
      }
    }
    const entries = dedupeEntries(raw)
    if (whole) cache.flattened.set(obj, entries)
    return entries
  } finally {
    flattening.delete(obj)
  }
}

/** The last (winning) entry for `key` in a flattened object literal, and whether an unread entry follows it. */
export const findFlattenedOption = (
  entries: readonly FlattenedEntry[],
  key: string,
): { readonly entry: FlattenedEntry; readonly overwrittenByUnread: boolean } | undefined => {
  let unreadAfter = false
  for (let i = entries.length - 1; i >= 0; i--) {
    const item = entries[i]!
    if (item.kind === 'unread') {
      unreadAfter = true
      continue
    }
    if (item.name === key) return { entry: item, overwrittenByUnread: unreadAfter }
  }
  return undefined
}

/** A `const` and the path of properties read off it, where `node` is one. */
export const constPathOf = (
  env: GraphEnv,
  node: TS.Node,
): { readonly decl: TS.VariableDeclaration; readonly keys: readonly string[] } | undefined => {
  const { ts } = env
  const keys: string[] = []
  let cur: TS.Node | undefined = node
  while (cur) {
    cur = unwrapTransparent(ts, cur)
    if (!cur) return undefined
    const decl = constOf(env, cur)
    if (decl) return { decl, keys: keys.reverse() }
    if (ts.isPropertyAccessExpression(cur)) keys.push(cur.name.text)
    else if (ts.isElementAccessExpression(cur)) {
      const key = writtenKey(env, cur.argumentExpression)
      if (key === undefined) return undefined
      keys.push(key)
    } else return undefined
    cur = cur.expression
  }
  return undefined
}

/** Whether a `const` that `every` names, or names a path into, holds what it is written as. */
export const isImmutableConstEvery = (env: GraphEnv, decl: TS.VariableDeclaration, cache: SpreadCache): boolean =>
  isReadOnlyConst(env, decl, cache)
export const isUnwrittenConstEvery = isImmutableConstEvery

export type ResolvedFrom =
  | { readonly kind: 'static'; readonly keys: readonly string[] }
  | { readonly kind: 'dynamic'; readonly display: TS.Node }

/** The names a type of a list of names says it holds: a tuple's, each in its place, or those an array's may be. */
const keysOfType = (env: GraphEnv, type: TS.Type): string[] | undefined => {
  const { checker } = env
  const parts = real(env, type)
  if (parts.length !== 1) return undefined
  const list = parts[0]!
  const elements = checker.isTupleType(list)
    ? checker.getTypeArguments(list as TS.TypeReference)
    : checker.isArrayLikeType(list)
      ? [checker.getIndexTypeOfType(list, env.ts.IndexKind.Number)].filter((t): t is TS.Type => Boolean(t))
      : undefined
  if (!elements?.length && !checker.isTupleType(list)) return undefined
  const keys: string[] = []
  for (const element of elements ?? []) {
    for (const m of real(env, element)) {
      if (!m.isStringLiteral()) return undefined
      if (!keys.includes(m.value)) keys.push(m.value)
    }
  }
  return keys
}

const keysOf = (env: GraphEnv, node: TS.Node, cache: SpreadCache, depth: number): string[] | undefined => {
  const { ts, checker } = env
  if (depth > DEEPEST) return undefined
  const cur = unwrapAssertions(ts, unwrapTransparentOrFreeze(env, node))
  if (!cur) return undefined
  const written = literalOf(env, cur, cache)
  if (written && ts.isArrayLiteralExpression(written)) {
    const keys: string[] = []
    for (const el of written.elements) {
      if (ts.isOmittedExpression(el)) return undefined
      const some = ts.isSpreadElement(el)
        ? keysOf(env, el.expression, cache, depth + 1)
        : (() => {
            const inner = unwrapTransparent(ts, el)
            if (inner && ts.isStringLiteralLike(inner)) return [inner.text]
            // A name by the type it was declared with, not the one it is narrowed to.
            const named = inner && ts.isIdentifier(inner) ? resolveAlias(env, symbolOfExpr(env, inner)) : undefined
            const members = real(env, named ? checker.getTypeOfSymbol(named) : checker.getTypeAtLocation(el))
            return members.every((m) => m.isStringLiteral())
              ? members.map((m) => (m as TS.StringLiteralType).value)
              : undefined
          })()
      if (!some) return undefined
      keys.push(...some)
    }
    return keys
  }
  const symbol = ts.isIdentifier(cur) ? resolveAlias(env, symbolOfExpr(env, cur)) : undefined
  const type = symbol ? checker.getTypeOfSymbol(symbol) : checker.getTypeAtLocation(cur)
  return keysOfType(env, type)
}

/**
 * The fields a `from` names: an array written out (in place, or a `const` nothing can write), each element a name
 * or of a type of names; or a value of a tuple or array type of names, read off its declared type. `dynamic`, with
 * what to show, where it is anything else.
 */
export const resolveStaticFrom = (env: GraphEnv, expr: TS.Node, cache: SpreadCache): ResolvedFrom => {
  const keys = keysOf(env, expr, cache, 0)
  if (keys) return { kind: 'static', keys: [...new Set(keys)] }
  return { kind: 'dynamic', display: unwrapTransparentOrFreeze(env, expr) ?? expr }
}

export type TableKind = 'starts' | 'follows' | 'loads' | 'calls' | 'arms'

const CALL_HELPERS = new Set(['single', 'each', 'many'])
const ARM_HELPERS = new Set(['single', 'each'])

const destructuredHelperKey = (ts: TsModule, decl: TS.BindingElement): string | undefined => {
  if (!decl.propertyName) return ts.isIdentifier(decl.name) ? decl.name.text : undefined
  if (ts.isIdentifier(decl.propertyName) || ts.isStringLiteralLike(decl.propertyName)) return decl.propertyName.text
  if (ts.isComputedPropertyName(decl.propertyName)) {
    const expr = unwrapParens(ts, decl.propertyName.expression)
    return expr && ts.isStringLiteralLike(expr) ? expr.text : undefined
  }
  return undefined
}

const isTableParam = (ts: TsModule, decl: TS.Node | undefined, table: TS.ArrowFunction): boolean =>
  Boolean(decl && ts.isParameter(decl) && decl === table.parameters[0] && !decl.dotDotDotToken && !decl.initializer)

/** Whether nothing in the table gives the name another value or writes what it holds. */
const isUnwrittenIn = (env: GraphEnv, symbol: TS.Symbol, table: TS.ArrowFunction): boolean => {
  const { ts } = env
  let unwritten = true
  const visit = (node: TS.Node): void => {
    if (!unwritten) return
    if (ts.isIdentifier(node) && resolveAlias(env, symbolOfExpr(env, node)) === symbol) {
      let top: TS.Node = node
      while (
        top.parent &&
        (((ts.isPropertyAccessExpression(top.parent) || ts.isElementAccessExpression(top.parent)) &&
          top.parent.expression === top) ||
          ts.isParenthesizedExpression(top.parent) ||
          ts.isNonNullExpression(top.parent))
      )
        top = top.parent
      const p = top.parent
      if (
        p &&
        ((ts.isBinaryExpression(p) &&
          p.left === top &&
          p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
          ts.isDeleteExpression(p))
      )
        unwritten = false
    }
    ts.forEachChild(node, visit)
  }
  visit(table.body)
  return unwritten
}

/**
 * Whether an entry of a table of declarations is made by what the table is handed: `load(...)` for function helpers
 * (`starts`, `follows`, `loads`), or `single(...)` / `helpers.single(...)` of helper members for object helpers
 * (`calls`, `arms`), where nothing in the table gives that parameter another value or writes what it holds.
 */
export const madeByHelper = (
  env: GraphEnv,
  callee: TS.Node,
  table: TS.ArrowFunction,
  tableKind: TableKind,
): boolean => {
  const { ts, checker } = env
  const named = unwrapParens(ts, callee)
  if (!named) return false
  if (tableKind === 'starts' || tableKind === 'follows' || tableKind === 'loads') {
    if (!ts.isIdentifier(named)) return false
    const symbol = checker.getSymbolAtLocation(named)
    return Boolean(symbol && isTableParam(ts, symbol.valueDeclaration, table) && isUnwrittenIn(env, symbol, table))
  }
  const allowed = tableKind === 'calls' ? CALL_HELPERS : ARM_HELPERS
  if (ts.isPropertyAccessExpression(named)) {
    if (!allowed.has(named.name.text)) return false
    const from = unwrapParens(ts, named.expression)
    if (!from || !ts.isIdentifier(from)) return false
    const symbol = checker.getSymbolAtLocation(from)
    return Boolean(symbol && isTableParam(ts, symbol.valueDeclaration, table) && isUnwrittenIn(env, symbol, table))
  }
  if (!ts.isIdentifier(named)) return false
  const symbol = checker.getSymbolAtLocation(named)
  const decl = symbol?.valueDeclaration
  if (
    !symbol ||
    !decl ||
    !ts.isBindingElement(decl) ||
    decl.dotDotDotToken ||
    decl.initializer ||
    !ts.isObjectBindingPattern(decl.parent)
  )
    return false
  const key = destructuredHelperKey(ts, decl)
  if (!key || !allowed.has(key)) return false
  return isTableParam(ts, decl.parent.parent, table) && isUnwrittenIn(env, symbol, table)
}
