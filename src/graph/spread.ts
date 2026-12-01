// Sound, cycle-safe, memoized right-wins object-literal spread flattening for `@apackdev/state/graph`.
import type * as TS from 'typescript'
import { isExportedDecl, isWriteTarget, madeByHelper, type TableKind } from './escape.ts'
import type { TsModule } from './program.ts'
import {
  bodyOf,
  constOf,
  enclosingFunction,
  isDeclName,
  isDirectEvalCall,
  isNonComputedProtoProp,
  isObjectFreeze,
  isPureTypeNode,
  isStateDefinitionCall,
  isUndefined,
  members,
  propName,
  resolveAlias,
  symbolOfExpr,
  unwrapAssertions,
  writtenKey,
  type GraphEnv,
} from './types.ts'

const MAX_SPREAD_DEPTH = 64
const MAX_SPREAD_STEPS = 1024
const TABLE_KEYS = new Set(['loads', 'calls', 'follows', 'arms'])
const ALL_TABLE_KEYS = new Set(['starts', 'follows', 'loads', 'calls', 'arms'])
const HANDLER_TABLE_KEYS = new Set(['on', 'internal', 'answers'])
/** What the kernel calls as a method of a state's definition, so with the definition as `this`. */
const CALLED_ON_DEFINITION = new Set(['listen', 'run', ...ALL_TABLE_KEYS])
const TABLE_OPTION_RECEIVER_KEYS = new Set(['given', 'args', 'updated', 'done', 'progress', 'expired'])

type OptionTableKind = 'follows' | 'loads' | 'calls' | 'arms'
const isOptionTableKind = (key: string): key is OptionTableKind => TABLE_KEYS.has(key)
const isTableKind = (key: string): key is TableKind => ALL_TABLE_KEYS.has(key)

type ContainerKind = 'any-slot' | 'state-def' | 'states-map' | 'table-options'
type TableOptionProp = 'from' | 'every'
export type FlattenRole = 'state-def' | 'table-options'

/**
 * One check of where a `const` flows: the `const`s whose references are being followed, and whether an answer was
 * given without being worked out (one of them met again, or more of them than `MAX_SPREAD_DEPTH` followed). Such an
 * answer is `false`, which is never wrong, but it is not kept, as the same question asked from elsewhere may be
 * answered.
 */
type CheckCtx = {
  readonly checking: Set<TS.VariableDeclaration>
  readonly cycle: { hit: boolean }
}

const checkCtxFrom = (decl: TS.VariableDeclaration): CheckCtx => ({ checking: new Set([decl]), cycle: { hit: false } })

/** Whether a check of where `decl` flows has to stop at it: it is being followed already, or too many are. */
const stopsAt = (ctx: CheckCtx, decl: TS.VariableDeclaration): boolean => {
  if (!ctx.checking.has(decl) && ctx.checking.size < MAX_SPREAD_DEPTH) return false
  ctx.cycle.hit = true
  return true
}

/** A `const` whose value may be read as written, or a state definition whose spread sources all may. */
type SafeNode = TS.VariableDeclaration | TS.CallExpression

/** What a state definition is, read without running it: whether a callback in it sees `this`, and the spreads read. */
type StateScan = {
  readonly usesThis: boolean
  readonly spreadDecls: ReadonlySet<TS.VariableDeclaration>
}

/**
 * Every name a file refers to, each with the places it is referred to in the order they are written, and the direct
 * `eval`s in it: what a walk of the file for one name would find, gathered once for all of them. A namespace used as a
 * value whole is a reference to every binding it holds, which is kept once for the namespace (`escapes`), with the
 * namespaces that hold each binding of the file (`heldBy`), and not once for each binding.
 */
type RefIndex = {
  readonly refs: Map<TS.Symbol, TS.Node[]>
  readonly evals: TS.Node[]
  readonly escapes: Map<TS.Symbol, TS.Node[]>
  readonly heldBy: Map<TS.Symbol, TS.Symbol[]>
}

type StateReach = {
  readonly states: ReadonlySet<TS.CallExpression>
  readonly exported: ReadonlySet<TS.CallExpression>
  readonly returnedFrom: ReadonlySet<TS.SignatureDeclaration>
}

const EMPTY_REACH: StateReach = { states: new Set(), exported: new Set(), returnedFrom: new Set() }

export interface SpreadCache {
  readonly library: TS.SourceFile | undefined
  readonly safe: Map<SafeNode, boolean>
  readonly immutableOption: Readonly<Record<TableOptionProp, Map<TS.VariableDeclaration, boolean>>>
  readonly unwrittenEvery: Map<TS.VariableDeclaration, boolean>
  readonly safeContainer: Readonly<Record<ContainerKind, Map<TS.VariableDeclaration, StateReach | false>>>
  readonly safeOptionDecl: Readonly<Record<TableOptionProp, Map<TS.VariableDeclaration, StateReach | false>>>
  readonly deeplyFrozen: Map<TS.Node, boolean>
  readonly unfrozenNested: Map<TS.VariableDeclaration, boolean>
  readonly fnUsesThis: Map<TS.VariableDeclaration, boolean>
  readonly stateScan: Map<TS.CallExpression, StateScan>
  readonly stateReach: Map<TS.CallExpression, StateReach | false>
  readonly refIndex: Map<TS.SourceFile, RefIndex>
  readonly flattened: Map<TS.ObjectLiteralExpression, readonly FlattenedEntry[]>
}

export const createSpreadCache = (library: TS.SourceFile | undefined): SpreadCache => ({
  library,
  safe: new Map(),
  immutableOption: { from: new Map(), every: new Map() },
  unwrittenEvery: new Map(),
  safeContainer: {
    'any-slot': new Map(),
    'state-def': new Map(),
    'states-map': new Map(),
    'table-options': new Map(),
  },
  safeOptionDecl: { from: new Map(), every: new Map() },
  deeplyFrozen: new Map(),
  unfrozenNested: new Map(),
  fnUsesThis: new Map(),
  stateScan: new Map(),
  stateReach: new Map(),
  refIndex: new Map(),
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
      /**
       * An entry of a name whose value is not what is written: a getter or setter, or an entry of a state
       * definition whose `listen` or `run` may change it through `this`.
       */
      readonly kind: 'accessor'
      readonly name: string
      readonly node:
        | TS.AccessorDeclaration
        | TS.PropertyAssignment
        | TS.ShorthandPropertyAssignment
        | TS.MethodDeclaration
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

/** Strips wrappers that preserve exact runtime properties without widening: parens, `satisfies`, and `as const`. */
export const unwrapTransparent = (ts: TsModule, node: TS.Node | undefined): TS.Node | undefined => {
  let cur = node
  while (cur) {
    if (ts.isParenthesizedExpression(cur) || ts.isSatisfiesExpression(cur) || isConstAssertion(ts, cur))
      cur = cur.expression
    else break
  }
  return cur
}

/** Strips transparent wrappers and `Object.freeze(...)` (which returns its argument unchanged at runtime). */
export const unwrapTransparentOrFreeze = (env: GraphEnv, node: TS.Node | undefined): TS.Node | undefined => {
  const { ts } = env
  let cur = node
  while (cur) {
    cur = unwrapTransparent(ts, cur)
    if (cur && isObjectFreeze(env, cur)) cur = cur.arguments[0]
    else break
  }
  return cur
}

const walkUpTransparent = (ts: TsModule, node: TS.Node): TS.Node => {
  let cur = node
  while (cur.parent) {
    const p = cur.parent
    if (ts.isParenthesizedExpression(p) || ts.isSatisfiesExpression(p) || isConstAssertion(ts, p)) cur = p
    else break
  }
  return cur
}

const walkUpAssertions = (ts: TsModule, node: TS.Node): TS.Node => {
  let cur = node
  while (cur.parent) {
    const p = cur.parent
    if (
      ts.isParenthesizedExpression(p) ||
      ts.isAsExpression(p) ||
      ts.isTypeAssertionExpression(p) ||
      ts.isSatisfiesExpression(p) ||
      ts.isNonNullExpression(p)
    )
      cur = p
    else break
  }
  return cur
}

const hasOpaqueTypeAnnotation = (env: GraphEnv, decl: TS.VariableDeclaration): boolean => {
  if (!decl.type) return false
  return Boolean(env.checker.getTypeFromTypeNode(decl.type).flags & env.flags.opaque)
}

/**
 * Excludes `void` because `() => mutableObj` is assignable to `() => void` without casts in strict TypeScript, and
 * `never` because a value read at run time is never of it: what is there is whatever the type was told to hide
 * (`{ ... } as never`), so it may be an object.
 */
const isStrictPrimitiveType = (env: GraphEnv, type: TS.Type): boolean => {
  const mask = env.flags.primitive & ~env.ts.TypeFlags.Void & ~env.ts.TypeFlags.Never
  return members(type).every((m) => Boolean(m.flags & mask))
}

const hasTypeCast = (ts: TsModule, node: TS.Node): boolean => {
  let found = false
  const walk = (cur: TS.Node): void => {
    if (found || ts.isFunctionLike(cur) || isPureTypeNode(ts, cur)) return
    if ((ts.isAsExpression(cur) || ts.isTypeAssertionExpression(cur)) && !isConstAssertion(ts, cur)) {
      found = true
      return
    }
    ts.forEachChild(cur, walk)
  }
  walk(node)
  return found
}

/** Only binary operators that cannot invoke `[Symbol.hasInstance]`, `[Symbol.toPrimitive]`, `valueOf`, or `toString` on `cur`. */
const isStrictNonCoercingBinary = (ts: TsModule, p: TS.BinaryExpression, cur: TS.Node): boolean => {
  const op = p.operatorToken.kind
  return (
    op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
    (op === ts.SyntaxKind.InKeyword && p.right === cur)
  )
}

const hasAccessor = (ts: TsModule, obj: TS.ObjectLiteralExpression): boolean =>
  obj.properties.some((prop) => ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop))

const isDeeplyFrozenObjectProp = (
  env: GraphEnv,
  prop: TS.ObjectLiteralElementLike,
  cache: SpreadCache,
  active: Set<TS.Node>,
  cycle: { hit: boolean },
): boolean => {
  const { ts } = env
  if (isNonComputedProtoProp(env, prop)) return false
  if (ts.isMethodDeclaration(prop)) return true
  if (ts.isPropertyAssignment(prop)) return isDeeplyFrozenValue(env, prop.initializer, cache, active, cycle)
  if (ts.isShorthandPropertyAssignment(prop)) return isDeeplyFrozenValue(env, prop.name, cache, active, cycle)
  if (ts.isSpreadAssignment(prop)) return isDeeplyFrozenValue(env, prop.expression, cache, active, cycle)
  return false
}

const isDeeplyFrozenRef = (
  env: GraphEnv,
  cur: TS.Identifier | TS.PropertyAccessExpression,
  cache: SpreadCache,
  active: Set<TS.Node>,
  cycle: { hit: boolean },
): boolean => {
  const { ts, checker } = env
  const sym = resolveAlias(env, ts.isIdentifier(cur) ? symbolOfExpr(env, cur) : checker.getSymbolAtLocation(cur))
  const decl = sym?.valueDeclaration
  if (!decl) return false
  if (ts.isFunctionDeclaration(decl)) return true
  if (
    !ts.isVariableDeclaration(decl) ||
    !(ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) ||
    !decl.initializer ||
    hasOpaqueTypeAnnotation(env, decl)
  )
    return false
  const init = unwrapTransparent(ts, decl.initializer)
  if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) return true
  return isDeeplyFrozenValue(env, decl.initializer, cache, active, cycle)
}

/**
 * Whether `expr` evaluates to a deeply immutable value: a primitive, function, or `Object.freeze(...)` whose nested
 * objects/arrays (at every depth) are likewise deeply frozen. Deeply frozen `const`s are sound to flatten even when
 * exported or escaped across separate-compilation boundaries.
 */
const isDeeplyFrozenValue = (
  env: GraphEnv,
  expr: TS.Node,
  cache: SpreadCache,
  active = new Set<TS.Node>(),
  cycle = { hit: false },
): boolean => {
  const { ts, checker } = env
  const cur = unwrapTransparent(ts, expr)
  if (!cur) return false
  const cached = cache.deeplyFrozen.get(cur)
  if (cached !== undefined) return cached
  if (active.has(cur) || active.size >= MAX_SPREAD_DEPTH) {
    cycle.hit = true
    return false
  }
  active.add(cur)
  const localCycle = { hit: false }
  let result = false
  const asserted = unwrapAssertions(ts, cur)
  if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
    result = true
  } else if (asserted && isObjectFreeze(env, asserted)) {
    const arg = unwrapAssertions(ts, asserted.arguments[0])
    if (arg && ts.isObjectLiteralExpression(arg)) {
      result =
        !hasAccessor(ts, arg) &&
        arg.properties.every((prop) => isDeeplyFrozenObjectProp(env, prop, cache, active, localCycle))
    } else if (arg && ts.isArrayLiteralExpression(arg)) {
      result = arg.elements.every(
        (el) =>
          ts.isOmittedExpression(el) ||
          isDeeplyFrozenValue(env, ts.isSpreadElement(el) ? el.expression : el, cache, active, localCycle),
      )
    } else if (arg && (ts.isIdentifier(arg) || ts.isPropertyAccessExpression(arg))) {
      result = isDeeplyFrozenRef(env, arg, cache, active, localCycle)
    }
  } else if (!hasTypeCast(ts, cur) && isStrictPrimitiveType(env, checker.getTypeAtLocation(cur))) {
    result = true
  } else if (ts.isIdentifier(cur) || ts.isPropertyAccessExpression(cur)) {
    result = isDeeplyFrozenRef(env, cur, cache, active, localCycle)
  }
  active.delete(cur)
  if (localCycle.hit) cycle.hit = true
  else cache.deeplyFrozen.set(cur, result)
  return result
}

const isStrictlyNonEscapingTest = (env: GraphEnv, start: TS.Node): boolean => {
  const { ts, flags } = env
  let cur: TS.Node = start
  while (cur.parent) {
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
      if (isStrictNonCoercingBinary(ts, p, cur)) return true
      if (op === ts.SyntaxKind.CommaToken) {
        if (p.left === cur) return true
        cur = p
        continue
      }
      if (flags.logicalOps.has(op)) {
        cur = p
        continue
      }
      return false
    }
    return Boolean(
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

const isSafePropertyRead = (
  env: GraphEnv,
  propAccess: TS.PropertyAccessExpression | TS.ElementAccessExpression,
): boolean => {
  const { ts, checker } = env
  if (isWriteTarget(env, propAccess)) return false
  // A key not written as one may be any key, whatever its type says, so what is read is not known by its type.
  const keyKnown =
    !ts.isElementAccessExpression(propAccess) || writtenKey(env, propAccess.argumentExpression) !== undefined
  let outer: TS.Node = propAccess
  while (
    outer.parent &&
    (ts.isParenthesizedExpression(outer.parent) ||
      ts.isAsExpression(outer.parent) ||
      ts.isTypeAssertionExpression(outer.parent) ||
      ts.isSatisfiesExpression(outer.parent) ||
      ts.isNonNullExpression(outer.parent))
  )
    outer = outer.parent
  const gp = outer.parent as TS.Node | undefined
  if (
    gp &&
    ((ts.isCallExpression(gp) && gp.expression === outer) ||
      (ts.isNewExpression(gp) && gp.expression === outer) ||
      (ts.isTaggedTemplateExpression(gp) && gp.tag === outer))
  )
    return false
  return (
    (keyKnown && isStrictPrimitiveType(env, checker.getTypeAtLocation(propAccess))) ||
    isStrictlyNonEscapingTest(env, propAccess)
  )
}

const hasUnfrozenNestedValue = (
  env: GraphEnv,
  decl: TS.VariableDeclaration,
  cache: SpreadCache,
  active = new Set<TS.VariableDeclaration>(),
  cycle = { hit: false },
): boolean => {
  const cached = cache.unfrozenNested.get(decl)
  if (cached !== undefined) return cached
  if (active.has(decl) || active.size >= MAX_SPREAD_DEPTH) {
    cycle.hit = true
    return true
  }
  active.add(decl)
  const { ts } = env
  const localCycle = { hit: false }
  const init = decl.initializer ? unwrapTransparent(ts, decl.initializer) : undefined
  const obj = init && isObjectFreeze(env, init) ? unwrapTransparent(ts, init.arguments[0]) : init
  let result = true
  if (obj && ts.isObjectLiteralExpression(obj)) {
    result = obj.properties.some((prop) => {
      if (isNonComputedProtoProp(env, prop)) return true
      if (ts.isSpreadAssignment(prop)) {
        const sub = unwrapTransparent(ts, prop.expression)
        const subDecl = sub ? constOf(env, sub) : undefined
        return subDecl
          ? hasUnfrozenNestedValue(env, subDecl, cache, active, localCycle)
          : !isDeeplyFrozenValue(env, prop.expression, cache)
      }
      if (ts.isMethodDeclaration(prop)) return false
      if (ts.isPropertyAssignment(prop)) return !isDeeplyFrozenValue(env, prop.initializer, cache)
      if (ts.isShorthandPropertyAssignment(prop)) return !isDeeplyFrozenValue(env, prop.name, cache)
      return true
    })
  } else if (obj) {
    const nextDecl = constOf(env, obj)
    if (nextDecl) result = hasUnfrozenNestedValue(env, nextDecl, cache, active, localCycle)
  }
  active.delete(decl)
  if (localCycle.hit) cycle.hit = true
  else cache.unfrozenNested.set(decl, result)
  return result
}

const isSafeStateHolderRef = (env: GraphEnv, ref: TS.Node): boolean => {
  const { ts } = env
  const cur = walkUpTransparent(ts, ref)
  if (isWriteTarget(env, cur)) return false
  const p = cur.parent as TS.Node | undefined
  if (!p) return false
  return Boolean(
    ts.isVoidExpression(p) ||
    ts.isTypeOfExpression(p) ||
    (ts.isBinaryExpression(p) && isStrictNonCoercingBinary(ts, p, cur)),
  )
}

const isDirectReturnIn = (ts: TsModule, node: TS.Node, owner: TS.SignatureDeclaration): boolean => {
  const refUp = walkUpTransparent(ts, node)
  const rp = refUp.parent as TS.Node | undefined
  return Boolean(rp && ts.isReturnStatement(rp) && rp.expression === refUp && enclosingFunction(ts, rp) === owner)
}

const isNamespaceDeclName = (ts: TsModule, node: TS.Identifier): boolean => {
  const p = node.parent as TS.Node | undefined
  if (!p) return false
  return Boolean(
    (ts.isNamespaceImport(p) && p.name === node) ||
    (ts.isModuleDeclaration(p) && p.name === node) ||
    (ts.isImportEqualsDeclaration(p) && (p.name === node || p.moduleReference === node)) ||
    (ts.isNamespaceExport(p) && p.name === node) ||
    (ts.isImportClause(p) && p.name === node) ||
    ts.isImportSpecifier(p) ||
    ts.isQualifiedName(p),
  )
}

const destructuringKeys = (env: GraphEnv, pattern: TS.ObjectBindingPattern): readonly string[] | undefined => {
  const { ts } = env
  const keys: string[] = []
  for (const el of pattern.elements) {
    if (el.dotDotDotToken) return undefined
    const key = el.propertyName ? propName(env, el.propertyName) : ts.isIdentifier(el.name) ? el.name.text : undefined
    if (key === undefined) return undefined
    keys.push(key)
  }
  return keys
}

const isDynamicImport = (ts: TsModule, node: TS.Node): node is TS.CallExpression =>
  ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword

const refIndexOf = (env: GraphEnv, file: TS.SourceFile, cache: SpreadCache): RefIndex => {
  const known = cache.refIndex.get(file)
  if (known) return known
  const { ts, checker } = env
  const refs = new Map<TS.Symbol, TS.Node[]>()
  const evals: TS.Node[] = []
  const escapes = new Map<TS.Symbol, TS.Node[]>()
  const record = (symbol: TS.Symbol | undefined, node: TS.Node): void => {
    if (!symbol) return
    const list = refs.get(symbol)
    if (list) list.push(node)
    else refs.set(symbol, [node])
  }
  const escape = (ns: TS.Symbol, node: TS.Node): void => {
    const list = escapes.get(ns)
    if (list) list.push(node)
    else escapes.set(ns, [node])
  }
  // A property read names a binding only where what it is read from is a namespace (`ns.x`, `(ns).x`, `N.M.x`); any
  // other is a property of a value, which is not asked of the checker, as working out a value's type can mean the whole
  // file's. A namespace used as a value (aliased, destructured, passed, cast to `any`, or what `import()` gives) is
  // a reference to the bindings it holds.
  const namespaceSymbolOf = (expr: TS.Node): TS.Symbol | undefined => {
    const from = unwrapAssertions(ts, expr)
    if (!from) return undefined
    if (ts.isIdentifier(from)) {
      const resolved = resolveAlias(env, symbolOfExpr(env, from))
      return resolved && resolved.flags & ts.SymbolFlags.Module ? resolved : undefined
    }
    if (ts.isPropertyAccessExpression(from) && namespaceSymbolOf(from.expression)) {
      const resolved = resolveAlias(env, checker.getSymbolAtLocation(from))
      return resolved && resolved.flags & ts.SymbolFlags.Module ? resolved : undefined
    }
    return undefined
  }
  /** The binding a namespace holds under `key`, as a reference at `node`, or the namespace it is, as a value. */
  const recordExport = (ns: TS.Symbol, key: string, node: TS.Node): void => {
    const resolved = resolveAlias(env, checker.tryGetMemberInModuleExports(key, ns))
    if (!resolved) return
    if (resolved.flags & ts.SymbolFlags.Module) escape(resolved, node)
    else record(resolved, node)
  }
  const checkNamespaceEscape = (ns: TS.Symbol, node: TS.Node): void => {
    const up = walkUpAssertions(ts, node)
    const p = up.parent as TS.Node | undefined
    if (p && ts.isPropertyAccessExpression(p) && p.expression === up) return
    if (p && ts.isVariableDeclaration(p) && p.initializer === up && ts.isObjectBindingPattern(p.name)) {
      const keys = destructuringKeys(env, p.name)
      if (keys) {
        for (const key of keys) recordExport(ns, key, node)
        return
      }
    }
    escape(ns, node)
  }
  const indexPropertyAccess = (node: TS.PropertyAccessExpression): void => {
    const fromNs = namespaceSymbolOf(node.expression)
    if (!fromNs) return
    const target = resolveAlias(env, checker.getSymbolAtLocation(node))
    if (!target) {
      escape(fromNs, node)
      return
    }
    record(target, node)
    if (target.flags & ts.SymbolFlags.Module) checkNamespaceEscape(target, node)
  }
  // What `import()` gives is the namespace of the module it names, or, where that is not written, of any module: this
  // one among them.
  const indexDynamicImport = (node: TS.CallExpression): void => {
    const specifier = node.arguments[0]
    const named = specifier && ts.isStringLiteralLike(specifier) ? checker.getSymbolAtLocation(specifier) : undefined
    const ns = named ?? checker.getSymbolAtLocation(file)
    if (ns) escape(ns, node)
  }
  const walk = (node: TS.Node): void => {
    if (isPureTypeNode(ts, node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
    if (isDirectEvalCall(ts, node)) evals.push(node)
    if (isDynamicImport(ts, node)) indexDynamicImport(node)
    if (ts.isPropertyAccessExpression(node)) {
      indexPropertyAccess(node)
    } else if (ts.isIdentifier(node) && !isDeclName(ts, node) && !isNamespaceDeclName(ts, node)) {
      const resolved = resolveAlias(env, symbolOfExpr(env, node))
      record(resolved, node)
      if (resolved && resolved.flags & ts.SymbolFlags.Module) checkNamespaceEscape(resolved, node)
    }
    ts.forEachChild(node, walk)
  }
  walk(file)
  // Each namespace that escapes, and each it holds, has what it exports listed once.
  const heldBy = new Map<TS.Symbol, TS.Symbol[]>()
  const listed = new Set<TS.Symbol>()
  const list = (ns: TS.Symbol): void => {
    if (listed.has(ns)) return
    listed.add(ns)
    for (const exp of checker.getExportsOfModule(ns)) {
      const resolved = resolveAlias(env, exp)
      if (!resolved) continue
      const isModule = Boolean(resolved.flags & ts.SymbolFlags.Module)
      if (!isModule && resolved.valueDeclaration?.getSourceFile() !== file) continue
      const holders = heldBy.get(resolved)
      if (holders) holders.push(ns)
      else heldBy.set(resolved, [ns])
      if (isModule) list(resolved)
    }
  }
  for (const ns of escapes.keys()) list(ns)
  const index = { refs, evals, escapes, heldBy }
  cache.refIndex.set(file, index)
  return index
}

/** Where `symbol` is referred to in its file: by its name, and wherever a namespace that holds it is used as a value. */
const refsOf = (index: RefIndex, symbol: TS.Symbol): readonly TS.Node[] => {
  const direct = index.refs.get(symbol) ?? []
  if (!index.heldBy.has(symbol)) return direct
  const all = [...direct]
  const seen = new Set<TS.Symbol>([symbol])
  const holders = [symbol]
  for (let at = 0; at < holders.length; at++) {
    for (const ns of index.heldBy.get(holders[at]!) ?? []) {
      if (seen.has(ns)) continue
      seen.add(ns)
      holders.push(ns)
      all.push(...(index.escapes.get(ns) ?? []))
    }
  }
  return all
}

const isInside = (node: TS.Node, root: TS.Node): boolean => node.pos >= root.pos && node.end <= root.end

/**
 * The references to `symbol` inside `root`, or `undefined` when `root` holds a direct `eval`, which may reach `symbol`
 * by any name.
 */
const refsWithin = (
  env: GraphEnv,
  root: TS.Node,
  symbol: TS.Symbol,
  cache: SpreadCache,
): readonly TS.Node[] | undefined => {
  const index = refIndexOf(env, root.getSourceFile(), cache)
  if (index.evals.some((node) => isInside(node, root))) return undefined
  return refsOf(index, symbol).filter((node) => isInside(node, root))
}

/**
 * Verifies that a `state()(...)` call is either returned directly from a factory function, default-exported directly,
 * or bound to a `const` identifier whose value never accesses `.def`, aliases, or escapes anywhere in its scope
 * (except a direct `return` from its declaring factory function).
 */
const stateCallReach = (env: GraphEnv, callExpr: TS.CallExpression, cache: SpreadCache): StateReach | false => {
  const known = cache.stateReach.get(callExpr)
  if (known !== undefined) return known
  const reach = computeStateCallReach(env, callExpr, cache)
  cache.stateReach.set(callExpr, reach)
  return reach
}

const computeStateCallReach = (env: GraphEnv, callExpr: TS.CallExpression, cache: SpreadCache): StateReach | false => {
  const { ts, checker } = env
  const cur = walkUpTransparent(ts, callExpr)
  const p = cur.parent as TS.Node | undefined
  if (!p) return false
  if (ts.isReturnStatement(p) && p.expression === cur) {
    const fn = enclosingFunction(ts, p)
    return fn ? { states: new Set([callExpr]), exported: new Set([callExpr]), returnedFrom: new Set([fn]) } : false
  }
  if (ts.isArrowFunction(p) && p.body === cur)
    return { states: new Set([callExpr]), exported: new Set([callExpr]), returnedFrom: new Set([p]) }
  if (ts.isExportAssignment(p) && p.expression === cur) {
    // What a module exports by default is named where it is imported, the module itself among them. `export =`
    // exports no `default`, and what it exports is not followed.
    const file = p.getSourceFile()
    const exported = checker.getSymbolAtLocation(file)?.exports?.get(ts.InternalSymbolName.Default)
    if (!exported) return false
    const refs = refsWithin(env, file, exported, cache)
    if (!refs?.every((node) => isSafeStateHolderRef(env, node))) return false
    return { states: new Set([callExpr]), exported: new Set([callExpr]), returnedFrom: new Set() }
  }
  if (
    !ts.isVariableDeclaration(p) ||
    p.initializer !== cur ||
    !ts.isIdentifier(p.name) ||
    !(ts.getCombinedNodeFlags(p) & ts.NodeFlags.Const) ||
    hasOpaqueTypeAnnotation(env, p)
  )
    return false
  const sym = checker.getSymbolAtLocation(p.name)
  if (!sym) return false
  const owner = enclosingFunction(ts, p)
  const root = (owner ? bodyOf(owner) : undefined) ?? p.getSourceFile()
  const refs = refsWithin(env, root, sym, cache)
  if (!refs) return false
  let returned = false
  for (const node of refs) {
    if (isSafeStateHolderRef(env, node)) continue
    if (owner && isDirectReturnIn(ts, node, owner)) {
      returned = true
      continue
    }
    return false
  }
  const states = new Set([callExpr])
  const exported = isExportedDecl(env, p) || returned ? new Set([callExpr]) : new Set<TS.CallExpression>()
  const returnedFrom = returned && owner ? new Set([owner]) : new Set<TS.SignatureDeclaration>()
  return { states, exported, returnedFrom }
}

type ThisScanRole = 'def' | 'handlers' | 'states' | 'opts'

type StateThisScan = {
  readonly cache: SpreadCache
  readonly spreadDecls: Set<TS.VariableDeclaration>
  readonly seen: Readonly<Record<ThisScanRole, Set<TS.Node>>>
  readonly budget: { steps: number }
}

const isNewThisScope = (ts: TsModule, node: TS.Node): boolean =>
  ts.isFunctionDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) ||
  ts.isSetAccessorDeclaration(node) ||
  ts.isConstructorDeclaration(node) ||
  ts.isClassStaticBlockDeclaration(node)

const fnUsesOwnThis = (
  ts: TsModule,
  fn: TS.FunctionDeclaration | TS.FunctionExpression | TS.MethodDeclaration,
): boolean => {
  let found = false
  const walkDecorators = (node: TS.Node): void => {
    if (!ts.canHaveDecorators(node)) return
    for (const dec of ts.getDecorators(node) ?? []) walk(dec)
  }
  const walk = (node: TS.Node): void => {
    if (found || isPureTypeNode(ts, node)) return
    // `super.x` reads and writes through the same receiver `this` names: `super.valueOf()` is the def itself.
    if (
      node.kind === ts.SyntaxKind.ThisKeyword ||
      node.kind === ts.SyntaxKind.SuperKeyword ||
      isDirectEvalCall(ts, node)
    ) {
      found = true
      return
    }
    if (node !== fn && isNewThisScope(ts, node)) {
      walkDecorators(node)
      if (ts.isFunctionLike(node)) for (const param of node.parameters) walkDecorators(param)
      const name = 'name' in node ? (node.name as TS.Node | undefined) : undefined
      if (name && ts.isComputedPropertyName(name)) walk(name.expression)
      return
    }
    if (ts.isPropertyDeclaration(node) && ts.isClassLike(node.parent)) {
      walkDecorators(node)
      if (ts.isComputedPropertyName(node.name)) walk(node.name.expression)
      return
    }
    ts.forEachChild(node, walk)
  }
  for (const param of fn.parameters) {
    walk(param.name)
    if (param.initializer) walk(param.initializer)
  }
  if (fn.body) walk(fn.body)
  return found
}

const fnExprMayUseThis = (
  env: GraphEnv,
  expr: TS.Node | undefined,
  cache: SpreadCache,
  seen = new Set<TS.Node>(),
  cycle = { hit: false },
): boolean => {
  const { ts, checker } = env
  const cur = unwrapAssertions(ts, expr)
  if (!cur || isUndefined(env, cur) || ts.isArrowFunction(cur)) return false
  if (ts.isFunctionExpression(cur)) return fnUsesOwnThis(ts, cur)
  if (ts.isConditionalExpression(cur))
    return (
      fnExprMayUseThis(env, cur.whenTrue, cache, seen, cycle) ||
      fnExprMayUseThis(env, cur.whenFalse, cache, seen, cycle)
    )
  if (!ts.isIdentifier(cur) && !ts.isPropertyAccessExpression(cur)) return true
  const sym = resolveAlias(env, ts.isIdentifier(cur) ? symbolOfExpr(env, cur) : checker.getSymbolAtLocation(cur))
  const decl = sym?.valueDeclaration
  if (!decl) return true
  if (ts.isVariableDeclaration(decl)) {
    const cached = cache.fnUsesThis.get(decl)
    if (cached !== undefined) return cached
  }
  if (seen.has(decl) || seen.size >= MAX_SPREAD_DEPTH) {
    cycle.hit = true
    return true
  }
  seen.add(decl)
  const localCycle = { hit: false }
  let result = true
  if (ts.isFunctionDeclaration(decl)) result = decl.body ? fnUsesOwnThis(ts, decl) : true
  else if (
    ts.isVariableDeclaration(decl) &&
    Boolean(ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) &&
    decl.initializer
  )
    result = fnExprMayUseThis(env, decl.initializer, cache, seen, localCycle)
  seen.delete(decl)
  if (localCycle.hit) cycle.hit = true
  else if (ts.isVariableDeclaration(decl)) cache.fnUsesThis.set(decl, result)
  return result
}

const resolveObjForThisScan = (
  env: GraphEnv,
  expr: TS.Node | undefined,
  role: ThisScanRole,
  scan: StateThisScan,
  depth: number,
): TS.ObjectLiteralExpression | 'skip' | 'unsafe' => {
  if (depth > MAX_SPREAD_DEPTH || scan.budget.steps <= 0) return 'unsafe'
  scan.budget.steps--
  const { ts } = env
  const roleSeen = scan.seen[role]
  let cur: TS.Node | undefined = expr
  while (cur) {
    cur = unwrapTransparentOrFreeze(env, cur)
    if (!cur || isUndefined(env, cur)) return 'skip'
    if (ts.isObjectLiteralExpression(cur)) {
      if (roleSeen.has(cur)) return 'skip'
      roleSeen.add(cur)
      return cur
    }
    const decl = constOf(env, cur)
    if (!decl?.initializer || hasOpaqueTypeAnnotation(env, decl)) return 'unsafe'
    scan.spreadDecls.add(decl)
    if (roleSeen.has(decl)) return 'skip'
    roleSeen.add(decl)
    cur = decl.initializer
  }
  return 'unsafe'
}

const objHasThisAsHandlers = (
  env: GraphEnv,
  expr: TS.Node | undefined,
  scan: StateThisScan,
  depth: number,
): boolean => {
  const obj = resolveObjForThisScan(env, expr, 'handlers', scan, depth)
  if (obj === 'skip') return false
  if (obj === 'unsafe') return true
  const { ts } = env
  for (const prop of obj.properties) {
    if (isNonComputedProtoProp(env, prop)) return true
    if (ts.isSpreadAssignment(prop)) {
      if (objHasThisAsHandlers(env, prop.expression, scan, depth + 1)) return true
      continue
    }
    if (ts.isMethodDeclaration(prop)) {
      if (fnUsesOwnThis(ts, prop)) return true
      continue
    }
    if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
      const val = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name
      if (fnExprMayUseThis(env, val, scan.cache)) return true
      continue
    }
    return true
  }
  return false
}

const objHasThisAsTableOptions = (
  env: GraphEnv,
  expr: TS.Node | undefined,
  scan: StateThisScan,
  depth: number,
): boolean => {
  const obj = resolveObjForThisScan(env, expr, 'opts', scan, depth)
  if (obj === 'skip') return false
  if (obj === 'unsafe') return true
  const { ts } = env
  for (const prop of obj.properties) {
    if (isNonComputedProtoProp(env, prop)) return true
    if (ts.isSpreadAssignment(prop)) {
      if (objHasThisAsTableOptions(env, prop.expression, scan, depth + 1)) return true
      continue
    }
    if (ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) return true
    if (ts.isMethodDeclaration(prop)) {
      const key = propName(env, prop.name)
      if ((key === undefined || TABLE_OPTION_RECEIVER_KEYS.has(key)) && fnUsesOwnThis(ts, prop)) return true
      continue
    }
    if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
      const key = propName(env, prop.name)
      if (key === undefined) return true
      if (!TABLE_OPTION_RECEIVER_KEYS.has(key)) continue
      const val = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name
      if (fnExprMayUseThis(env, val, scan.cache)) return true
      continue
    }
    return true
  }
  return false
}

const tableEntryOptionsArg = (tableName: string, call: TS.CallExpression): TS.Node | undefined => {
  if (tableName === 'starts') return call.arguments[1]
  if (tableName === 'arms') return call.arguments[0]
  if (tableName === 'follows') return call.arguments[2]
  return call.arguments.length === 1 ? call.arguments[0] : call.arguments[2]
}

const startsEntryHasThis = (env: GraphEnv, expr: TS.Node, scan: StateThisScan, depth: number): boolean => {
  const unwrapped = unwrapTransparentOrFreeze(env, unwrapAssertions(env.ts, expr))
  if (!unwrapped) return true
  if (env.ts.isObjectLiteralExpression(unwrapped) || env.checker.getTypeAtLocation(unwrapped).getProperty('given'))
    return objHasThisAsTableOptions(env, unwrapped, scan, depth)
  return false
}

const tableBuilderHasThis = (
  env: GraphEnv,
  tableName: TableKind,
  expr: TS.Node | undefined,
  scan: StateThisScan,
  depth: number,
): boolean => {
  const { ts } = env
  const cur = unwrapTransparentOrFreeze(env, expr)
  if (!cur || isUndefined(env, cur)) return false
  if (!ts.isArrowFunction(cur)) return true
  const body = unwrapTransparentOrFreeze(env, cur.body)
  if (!body || !ts.isObjectLiteralExpression(body)) return true
  for (const entry of body.properties) {
    if (!ts.isPropertyAssignment(entry) || isNonComputedProtoProp(env, entry)) return true
    const init = unwrapTransparent(ts, entry.initializer)
    if (!init) return true
    if (!ts.isCallExpression(init)) {
      if (tableName !== 'starts') return true
      if (startsEntryHasThis(env, entry.initializer, scan, depth + 1)) return true
      continue
    }
    if (!madeByHelper(env, init.expression, cur, tableName) || init.arguments.some((a) => ts.isSpreadElement(a)))
      return true
    const optsArg = tableEntryOptionsArg(tableName, init)
    if (optsArg && objHasThisAsTableOptions(env, optsArg, scan, depth + 1)) return true
  }
  return false
}

const objHasThisAsStatesMap = (
  env: GraphEnv,
  expr: TS.Node | undefined,
  scan: StateThisScan,
  depth: number,
): boolean => {
  const obj = resolveObjForThisScan(env, expr, 'states', scan, depth)
  if (obj === 'skip') return false
  if (obj === 'unsafe') return true
  const { ts } = env
  for (const prop of obj.properties) {
    if (isNonComputedProtoProp(env, prop)) return true
    if (ts.isSpreadAssignment(prop)) {
      if (objHasThisAsStatesMap(env, prop.expression, scan, depth + 1)) return true
      continue
    }
    if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
      const val = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name
      if (objHasThisAsStateDef(env, val, scan, depth + 1)) return true
      continue
    }
    return true
  }
  return false
}

const stateDefPropHasThis = (
  env: GraphEnv,
  prop: TS.PropertyAssignment | TS.ShorthandPropertyAssignment,
  scan: StateThisScan,
  depth: number,
): boolean => {
  if (isNonComputedProtoProp(env, prop)) return true
  const key = propName(env, prop.name)
  if (key === undefined) return true
  const val = env.ts.isPropertyAssignment(prop) ? prop.initializer : prop.name
  if (key === 'listen' || key === 'run') return fnExprMayUseThis(env, val, scan.cache)
  if (HANDLER_TABLE_KEYS.has(key)) return objHasThisAsHandlers(env, val, scan, depth + 1)
  if (key === 'states') return objHasThisAsStatesMap(env, val, scan, depth + 1)
  if (isTableKind(key)) return tableBuilderHasThis(env, key, val, scan, depth + 1)
  return false
}

const objHasThisAsStateDef = (
  env: GraphEnv,
  expr: TS.Node | undefined,
  scan: StateThisScan,
  depth: number,
): boolean => {
  const obj = resolveObjForThisScan(env, expr, 'def', scan, depth)
  if (obj === 'skip') return false
  if (obj === 'unsafe') return true
  const { ts } = env
  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) {
      if (objHasThisAsStateDef(env, prop.expression, scan, depth + 1)) return true
      continue
    }
    if (ts.isMethodDeclaration(prop)) {
      const key = propName(env, prop.name)
      if (key === undefined || ALL_TABLE_KEYS.has(key)) return true
      if (key !== 'failed' && fnUsesOwnThis(ts, prop)) return true
      continue
    }
    if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
      if (stateDefPropHasThis(env, prop, scan, depth)) return true
      continue
    }
    return true
  }
  return false
}

/**
 * Whether any kernel-invoked callback inside `stateCall` (whose `this` binds to `def`, `{ handler, of }`, or a
 * declared table entry) may observe `this`, read from what is written, and the `const` spread sources that reading
 * followed: what is written is what runs only where each of them is left as it is written (`safeNode`).
 */
const stateScanOf = (env: GraphEnv, stateCall: TS.CallExpression, cache: SpreadCache): StateScan => {
  const known = cache.stateScan.get(stateCall)
  if (known) return known
  const scan: StateThisScan = {
    cache,
    spreadDecls: new Set(),
    seen: { def: new Set(), handlers: new Set(), states: new Set(), opts: new Set() },
    budget: { steps: MAX_SPREAD_STEPS },
  }
  const result: StateScan = {
    usesThis: objHasThisAsStateDef(env, stateCall.arguments[0], scan, 0),
    spreadDecls: scan.spreadDecls,
  }
  cache.stateScan.set(stateCall, result)
  return result
}

const tableBuilderProp = (
  env: GraphEnv,
  tableFn: TS.ArrowFunction,
): { readonly key: OptionTableKind; readonly parentObj: TS.ObjectLiteralExpression } | undefined => {
  const { ts } = env
  const tableFnUp = walkUpTransparent(ts, tableFn)
  const tableProp = tableFnUp.parent as TS.Node | undefined
  if (!tableProp || !ts.isPropertyAssignment(tableProp) || tableProp.initializer !== tableFnUp) return undefined
  const key = propName(env, tableProp.name)
  if (!key || !isOptionTableKind(key) || !ts.isObjectLiteralExpression(tableProp.parent)) return undefined
  return { key, parentObj: tableProp.parent }
}

/** Whether `tableFn` is a real `loads`/`calls`/`follows`/`arms` table-builder property on a state-level definition. */
const tableBuilderDefReach = (
  env: GraphEnv,
  tableFn: TS.ArrowFunction,
  cache: SpreadCache,
  ctx: CheckCtx,
): { readonly key: OptionTableKind; readonly reach: StateReach } | false => {
  const prop = tableBuilderProp(env, tableFn)
  if (!prop) return false
  const reach = isSafeContainer(env, prop.parentObj, 'state-def', cache, ctx)
  return reach ? { key: prop.key, reach } : false
}

/** Whether `call` is a table-builder helper (`load`/`follow`/`single`/`each`/`many`) inside a safe state definition. */
const isTableBuilderCall = (
  env: GraphEnv,
  call: TS.CallExpression,
  argNode: TS.Node,
  cache: SpreadCache,
  ctx: CheckCtx,
): StateReach | false => {
  const { ts } = env
  if (call.arguments.some((arg) => ts.isSpreadElement(arg))) return false
  if (call.arguments[0] !== argNode && call.arguments[2] !== argNode) return false
  const callUp = walkUpTransparent(ts, call)
  const entryProp = callUp.parent as TS.Node | undefined
  if (!entryProp || !ts.isPropertyAssignment(entryProp) || entryProp.initializer !== callUp) return false
  if (!ts.isObjectLiteralExpression(entryProp.parent)) return false
  const tableObjUp = walkUpTransparent(ts, entryProp.parent)
  const tableFn = tableObjUp.parent as TS.Node | undefined
  if (!tableFn || !ts.isArrowFunction(tableFn) || tableFn.body !== tableObjUp) return false
  const prop = tableBuilderProp(env, tableFn)
  if (!prop || !madeByHelper(env, call.expression, tableFn, prop.key)) return false
  const reach = isSafeContainer(env, prop.parentObj, 'state-def', cache, ctx)
  if (!reach) return false
  if (prop.key === 'arms') return call.arguments.length === 1 && call.arguments[0] === argNode ? reach : false
  if (prop.key === 'follows') return call.arguments[2] === argNode ? reach : false
  return (call.arguments.length === 1 && call.arguments[0] === argNode) || call.arguments[2] === argNode ? reach : false
}

/**
 * Verifies an enclosing `const` container that captures an unfrozen nested spread (directly or inside a table-builder
 * closure) only flows into structural state-definition containers matching `kind` without escaping — never skipping
 * `checkScopeRefs` via `isDeeplyFrozenValue` (e.g. `Object.freeze({ loads: (load) => ({ x: load({ ...shared }) }) })`).
 */
const isSafeContainerDecl = (
  env: GraphEnv,
  decl: TS.VariableDeclaration,
  kind: ContainerKind,
  cache: SpreadCache,
  ctx: CheckCtx,
): StateReach | false => {
  const kindCache = cache.safeContainer[kind]
  const cached = kindCache.get(decl)
  if (cached !== undefined) return cached
  if (stopsAt(ctx, decl)) return false
  const { ts, checker } = env
  if (!decl.initializer || !ts.isIdentifier(decl.name) || isExportedDecl(env, decl)) {
    kindCache.set(decl, false)
    return false
  }
  const symbol = checker.getSymbolAtLocation(decl.name)
  if (!symbol) {
    kindCache.set(decl, false)
    return false
  }
  ctx.checking.add(decl)
  const localCycle = { hit: false }
  const subCtx: CheckCtx = { checking: ctx.checking, cycle: localCycle }
  const owner = enclosingFunction(ts, decl)
  const root = (owner ? bodyOf(owner) : undefined) ?? decl.getSourceFile()
  const result = checkScopeRefs(env, root, symbol, owner, cache, (node) =>
    isSafeContainerRef(env, node, kind, cache, subCtx),
  )
  ctx.checking.delete(decl)
  if (localCycle.hit) ctx.cycle.hit = true
  else kindCache.set(decl, result)
  return result
}

const isSafePropContainer = (
  env: GraphEnv,
  prop: TS.PropertyAssignment,
  parentObj: TS.ObjectLiteralExpression,
  kind: ContainerKind,
  cache: SpreadCache,
  ctx: CheckCtx,
): StateReach | false => {
  if (kind === 'table-options') return false
  if (kind === 'state-def') return isSafeContainer(env, parentObj, 'states-map', cache, ctx)
  const key = propName(env, prop.name)
  if (kind === 'states-map') return key === 'states' ? isSafeContainer(env, parentObj, 'state-def', cache, ctx) : false
  if (key === 'states' || (key !== undefined && HANDLER_TABLE_KEYS.has(key)))
    return (
      isSafeContainer(env, parentObj, 'state-def', cache, ctx) ||
      isSafeContainer(env, parentObj, 'states-map', cache, ctx)
    )
  return isSafeContainer(env, parentObj, 'states-map', cache, ctx)
}

/**
 * When a spread source contains unfrozen nested objects/arrays (e.g. `on: { ... }`, `from: ['filter']`), shallow
 * spreading into another object shares those nested references. Ensure the target object literal sits in a valid
 * structural slot matching `kind` inside a safe `state()(...)` definition (never `data:` or arbitrary properties).
 */
const isSafeContainer = (
  env: GraphEnv,
  obj: TS.Node,
  kind: ContainerKind,
  cache: SpreadCache,
  ctx: CheckCtx,
): StateReach | false => {
  const { ts } = env
  const cur = walkUpTransparent(ts, obj)
  const p = cur.parent as TS.Node | undefined
  if (!p) return false
  if (ts.isPropertyAssignment(p) && p.initializer === cur && ts.isObjectLiteralExpression(p.parent))
    return isSafePropContainer(env, p, p.parent, kind, cache, ctx)
  if (ts.isSpreadAssignment(p) && p.expression === cur && ts.isObjectLiteralExpression(p.parent))
    return isSafeContainer(env, p.parent, kind, cache, ctx)
  if (
    ts.isVariableDeclaration(p) &&
    p.initializer === cur &&
    ts.isIdentifier(p.name) &&
    Boolean(ts.getCombinedNodeFlags(p) & ts.NodeFlags.Const) &&
    !hasOpaqueTypeAnnotation(env, p)
  )
    return isSafeContainerDecl(env, p, kind, cache, ctx)
  if (ts.isArrowFunction(p) && p.body === cur && kind === 'any-slot') {
    const builder = tableBuilderDefReach(env, p, cache, ctx)
    return builder ? builder.reach : false
  }
  if (ts.isCallExpression(p)) {
    if (isObjectFreeze(env, p) && p.arguments[0] === cur) return isSafeContainer(env, p, kind, cache, ctx)
    if (
      (kind === 'state-def' || kind === 'any-slot') &&
      isStateDefinitionCall(env, p, cache.library) &&
      p.arguments[0] === cur
    )
      return stateScanOf(env, p, cache).usesThis ? false : stateCallReach(env, p, cache)
    if (kind === 'table-options' || kind === 'any-slot') return isTableBuilderCall(env, p, cur, cache, ctx)
  }
  return false
}

const isSafeContainerRef = (
  env: GraphEnv,
  ref: TS.Node,
  kind: ContainerKind,
  cache: SpreadCache,
  ctx: CheckCtx,
): StateReach | false => {
  const { ts } = env
  const cur = walkUpTransparent(ts, ref)
  if (isWriteTarget(env, cur)) return false
  const p = cur.parent as TS.Node | undefined
  if (!p) return false
  if (ts.isSpreadAssignment(p) && p.expression === cur && ts.isObjectLiteralExpression(p.parent))
    return isSafeContainer(env, p.parent, kind, cache, ctx)
  if (isObjectFreeze(env, p) && p.arguments[0] === cur) return isSafeContainerRef(env, p, kind, cache, ctx)
  if (
    ts.isVariableDeclaration(p) &&
    p.initializer === cur &&
    ts.isIdentifier(p.name) &&
    Boolean(ts.getCombinedNodeFlags(p) & ts.NodeFlags.Const) &&
    !hasOpaqueTypeAnnotation(env, p)
  )
    return isSafeContainerDecl(env, p, kind, cache, ctx)
  if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === cur)
    return isSafePropertyRead(env, p) ? EMPTY_REACH : false
  return ts.isVoidExpression(p) ||
    ts.isTypeOfExpression(p) ||
    (ts.isBinaryExpression(p) && isStrictNonCoercingBinary(ts, p, cur))
    ? EMPTY_REACH
    : false
}

/**
 * Whether one reference to a spread source leaves what it is written as. A `const` that is the source again
 * (`const alias = source`) does where it is itself left as written, which is added to `deps` rather than worked out
 * here.
 */
const isSafeSpreadRef = (
  env: GraphEnv,
  ref: TS.Node,
  unfrozenNested: boolean,
  cache: SpreadCache,
  ctx: CheckCtx,
  deps: SafeNode[],
): StateReach | false => {
  if (unfrozenNested) return isSafeContainerRef(env, ref, 'any-slot', cache, ctx)
  const { ts } = env
  const cur = walkUpTransparent(ts, ref)
  if (isWriteTarget(env, cur)) return false
  const p = cur.parent as TS.Node | undefined
  if (!p) return false
  if (ts.isSpreadAssignment(p) && p.expression === cur) return EMPTY_REACH
  if (isObjectFreeze(env, p) && p.arguments[0] === cur) return isSafeSpreadRef(env, p, false, cache, ctx, deps)
  if (
    ts.isVariableDeclaration(p) &&
    p.initializer === cur &&
    ts.isIdentifier(p.name) &&
    Boolean(ts.getCombinedNodeFlags(p) & ts.NodeFlags.Const) &&
    !hasOpaqueTypeAnnotation(env, p)
  ) {
    deps.push(p)
    return EMPTY_REACH
  }
  if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === cur)
    return isSafePropertyRead(env, p) ? EMPTY_REACH : false
  return ts.isVoidExpression(p) ||
    ts.isTypeOfExpression(p) ||
    (ts.isBinaryExpression(p) && isStrictNonCoercingBinary(ts, p, cur))
    ? EMPTY_REACH
    : false
}

const checkScopeRefs = (
  env: GraphEnv,
  root: TS.Node,
  symbol: TS.Symbol,
  declOwner: TS.SignatureDeclaration | undefined,
  cache: SpreadCache,
  checkRef: (node: TS.Node) => StateReach | false,
): StateReach | false => {
  const refs = refsWithin(env, root, symbol, cache)
  if (!refs) return false
  const states = new Set<TS.CallExpression>()
  const exported = new Set<TS.CallExpression>()
  const returnedFrom = new Set<TS.SignatureDeclaration>()
  for (const node of refs) {
    const reach = checkRef(node)
    if (!reach) return false
    for (const s of reach.states) states.add(s)
    for (const s of reach.exported) exported.add(s)
    for (const fn of reach.returnedFrom) returnedFrom.add(fn)
  }
  if (exported.size > 0 && states.size > 1) return false
  for (const fn of returnedFrom) if (fn !== declOwner) return false
  return { states, exported, returnedFrom }
}

const NOT_SAFE = { ok: false, deps: [] } as const

/**
 * What can be said of `node` alone, and what it also needs. A spread source alone: it is deeply frozen, or every
 * reference to it in its scope leaves what it is written as (`isSafeSpreadRef`); it also needs the `const`s that are
 * it again, and every state definition its nested values are shared into. A state definition, which is shared into
 * only where none of its callbacks sees `this`, holds alone; it also needs every spread source it was read through.
 */
const expandSafeNode = (
  env: GraphEnv,
  node: SafeNode,
  cache: SpreadCache,
): { readonly ok: boolean; readonly deps: readonly SafeNode[] } => {
  const { ts, checker } = env
  if (ts.isCallExpression(node)) {
    // It is a node only as a state a source's reach names, which it names only where it does not see `this`.
    return { ok: true, deps: [...stateScanOf(env, node, cache).spreadDecls] }
  }
  const decl = node
  if (!decl.initializer || !ts.isIdentifier(decl.name)) return NOT_SAFE
  if (isDeeplyFrozenValue(env, decl.initializer, cache)) return { ok: true, deps: [] }
  if (isExportedDecl(env, decl)) return NOT_SAFE
  const symbol = checker.getSymbolAtLocation(decl.name)
  if (!symbol) return NOT_SAFE
  const unfrozenNested = hasUnfrozenNestedValue(env, decl, cache)
  const owner = enclosingFunction(ts, decl)
  const root = (owner ? bodyOf(owner) : undefined) ?? decl.getSourceFile()
  const deps: SafeNode[] = []
  const ctx = checkCtxFrom(decl)
  const reach = checkScopeRefs(env, root, symbol, owner, cache, (ref) =>
    isSafeSpreadRef(env, ref, unfrozenNested, cache, ctx, deps),
  )
  return reach ? { ok: true, deps: [...deps, ...reach.states] } : NOT_SAFE
}

/**
 * Whether `root` holds, where each node holds when it holds alone and every node it needs holds: false when any node
 * reachable from it does not hold alone, true otherwise, cycles included (a source shared into a state whose reading
 * needs that source again). Each strongly connected part is decided once, together (Tarjan), so every node is
 * expanded once for every question asked of the cache.
 */
const safeNode = (env: GraphEnv, root: SafeNode, cache: SpreadCache): boolean => {
  const known = cache.safe.get(root)
  if (known !== undefined) return known
  type Frame = { readonly node: SafeNode; readonly deps: readonly SafeNode[]; next: number }
  const order = new Map<SafeNode, number>()
  const low = new Map<SafeNode, number>()
  const alone = new Map<SafeNode, boolean>()
  const open: SafeNode[] = []
  const onOpen = new Set<SafeNode>()
  const frames: Frame[] = []
  const enter = (node: SafeNode): void => {
    order.set(node, order.size)
    low.set(node, order.get(node)!)
    open.push(node)
    onOpen.add(node)
    const expanded = expandSafeNode(env, node, cache)
    alone.set(node, expanded.ok)
    frames.push({ node, deps: expanded.deps, next: 0 })
  }
  enter(root)
  while (frames.length > 0) {
    const frame = frames[frames.length - 1]!
    if (frame.next < frame.deps.length) {
      const dep = frame.deps[frame.next++]!
      const decided = cache.safe.get(dep)
      if (decided !== undefined) {
        if (!decided) alone.set(frame.node, false)
      } else if (!order.has(dep)) enter(dep)
      else if (onOpen.has(dep)) low.set(frame.node, Math.min(low.get(frame.node)!, order.get(dep)!))
      continue
    }
    frames.pop()
    if (low.get(frame.node) === order.get(frame.node)) {
      const part: SafeNode[] = []
      for (let member = open.pop()!; ; member = open.pop()!) {
        onOpen.delete(member)
        part.push(member)
        if (member === frame.node) break
      }
      const holds = part.every((member) => alone.get(member))
      for (const member of part) cache.safe.set(member, holds)
    }
    const parent = frames[frames.length - 1]
    if (!parent) continue
    low.set(parent.node, Math.min(low.get(parent.node)!, low.get(frame.node)!))
    if (cache.safe.get(frame.node) === false) alone.set(parent.node, false)
  }
  return cache.safe.get(root)!
}

const isImmutableConstSpread = (env: GraphEnv, decl: TS.VariableDeclaration, cache: SpreadCache): boolean =>
  safeNode(env, decl, cache)

const isSafeOptionDecl = (
  env: GraphEnv,
  decl: TS.VariableDeclaration,
  propKey: TableOptionProp,
  cache: SpreadCache,
  ctx: CheckCtx,
): StateReach | false => {
  const declCache = cache.safeOptionDecl[propKey]
  const cached = declCache.get(decl)
  if (cached !== undefined) return cached
  if (stopsAt(ctx, decl)) return false
  const { ts, checker } = env
  if (!decl.initializer || !ts.isIdentifier(decl.name) || isExportedDecl(env, decl)) {
    declCache.set(decl, false)
    return false
  }
  const symbol = checker.getSymbolAtLocation(decl.name)
  if (!symbol) {
    declCache.set(decl, false)
    return false
  }
  ctx.checking.add(decl)
  const localCycle = { hit: false }
  const subCtx: CheckCtx = { checking: ctx.checking, cycle: localCycle }
  const owner = enclosingFunction(ts, decl)
  const root = (owner ? bodyOf(owner) : undefined) ?? decl.getSourceFile()
  const result = checkScopeRefs(env, root, symbol, owner, cache, (node) =>
    isSafeOptionRef(env, node, propKey, cache, subCtx),
  )
  ctx.checking.delete(decl)
  if (localCycle.hit) ctx.cycle.hit = true
  else declCache.set(decl, result)
  return result
}

const checkOptionCastParent = (
  env: GraphEnv,
  castUp: TS.Node,
  propKey: TableOptionProp,
  cache: SpreadCache,
  ctx: CheckCtx,
): StateReach | false | undefined => {
  const { ts } = env
  const cp = castUp.parent as TS.Node | undefined
  if (!cp) return undefined
  if (
    ((ts.isPropertyAssignment(cp) && cp.initializer === castUp) ||
      (ts.isShorthandPropertyAssignment(cp) && cp.name === castUp)) &&
    ts.isObjectLiteralExpression(cp.parent)
  )
    return propName(env, cp.name) === propKey ? isSafeContainer(env, cp.parent, 'table-options', cache, ctx) : false
  if (
    propKey === 'from' &&
    ts.isSpreadElement(cp) &&
    cp.expression === castUp &&
    ts.isArrayLiteralExpression(cp.parent)
  )
    return EMPTY_REACH
  if (
    propKey === 'every' &&
    ts.isSpreadAssignment(cp) &&
    cp.expression === castUp &&
    ts.isObjectLiteralExpression(cp.parent)
  )
    return EMPTY_REACH
  if (isObjectFreeze(env, cp) && cp.arguments[0] === castUp) return isSafeOptionRef(env, cp, propKey, cache, ctx)
  if (
    ts.isVariableDeclaration(cp) &&
    cp.initializer === castUp &&
    ts.isIdentifier(cp.name) &&
    Boolean(ts.getCombinedNodeFlags(cp) & ts.NodeFlags.Const) &&
    !hasOpaqueTypeAnnotation(env, cp)
  )
    return isSafeOptionDecl(env, cp, propKey, cache, ctx)
  return undefined
}

const isSafeOptionRef = (
  env: GraphEnv,
  ref: TS.Node,
  propKey: TableOptionProp,
  cache: SpreadCache,
  ctx: CheckCtx,
): StateReach | false => {
  const { ts } = env
  const cur = walkUpTransparent(ts, ref)
  if (isWriteTarget(env, cur)) return false
  const castResult = checkOptionCastParent(env, walkUpAssertions(ts, cur), propKey, cache, ctx)
  if (castResult !== undefined) return castResult
  const p = cur.parent as TS.Node | undefined
  if (!p) return false
  if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === cur)
    return isSafePropertyRead(env, p) ? EMPTY_REACH : false
  return ts.isVoidExpression(p) ||
    ts.isTypeOfExpression(p) ||
    (ts.isBinaryExpression(p) && isStrictNonCoercingBinary(ts, p, cur))
    ? EMPTY_REACH
    : false
}

/**
 * Whether a `from` array or `every` options object may be read as written: it is deeply frozen, or every reference to
 * it in its scope leaves it as it is and every state definition it is given to is read as written (`safeNode`).
 */
const computeImmutableConstOption = (
  env: GraphEnv,
  decl: TS.VariableDeclaration,
  propKey: TableOptionProp,
  cache: SpreadCache,
): boolean => {
  const { ts, checker } = env
  if (!decl.initializer || !ts.isIdentifier(decl.name) || hasOpaqueTypeAnnotation(env, decl)) return false
  if (isDeeplyFrozenValue(env, decl.initializer, cache)) return true
  if (isExportedDecl(env, decl)) return false
  const symbol = checker.getSymbolAtLocation(decl.name)
  if (!symbol) return false
  const owner = enclosingFunction(ts, decl)
  const root = (owner ? bodyOf(owner) : undefined) ?? decl.getSourceFile()
  const ctx = checkCtxFrom(decl)
  const reach = checkScopeRefs(env, root, symbol, owner, cache, (node) =>
    isSafeOptionRef(env, node, propKey, cache, ctx),
  )
  return reach !== false && [...reach.states].every((state) => safeNode(env, state, cache))
}

const isImmutableConstOption = (
  env: GraphEnv,
  decl: TS.VariableDeclaration,
  propKey: TableOptionProp,
  cache: SpreadCache,
): boolean => {
  const optionCache = cache.immutableOption[propKey]
  const cached = optionCache.get(decl)
  if (cached !== undefined) return cached
  const result = computeImmutableConstOption(env, decl, propKey, cache)
  optionCache.set(decl, result)
  return result
}

const isImmutableConstFrom = (env: GraphEnv, decl: TS.VariableDeclaration, cache: SpreadCache): boolean =>
  isImmutableConstOption(env, decl, 'from', cache)

export const isImmutableConstEvery = (env: GraphEnv, decl: TS.VariableDeclaration, cache: SpreadCache): boolean =>
  isImmutableConstOption(env, decl, 'every', cache)

/**
 * Whether one reference to a `const`, or to an object under it, leaves every object in it as written: each object it
 * reaches is read for what is not an object, tested, or given as an `every` the kernel holds. Nothing under it is
 * copied, as a spread shares what it does not copy, and nothing is named again.
 */
const isUnwrittenEveryRef = (env: GraphEnv, ref: TS.Node, cache: SpreadCache, ctx: CheckCtx): StateReach | false => {
  const { ts } = env
  // A write is never one of these: an `every` written to is a pattern being assigned, which no table is given.
  const cur = walkUpTransparent(ts, ref)
  const cast = walkUpAssertions(ts, cur)
  const cp = cast.parent as TS.Node | undefined
  if (
    cp &&
    ((ts.isPropertyAssignment(cp) && cp.initializer === cast) ||
      (ts.isShorthandPropertyAssignment(cp) && cp.name === cast)) &&
    ts.isObjectLiteralExpression(cp.parent)
  )
    return propName(env, cp.name) === 'every' ? isSafeContainer(env, cp.parent, 'table-options', cache, ctx) : false
  if (cp && isObjectFreeze(env, cp) && cp.arguments[0] === cast) return isUnwrittenEveryRef(env, cp, cache, ctx)
  const p = cur.parent as TS.Node | undefined
  if (!p) return false
  const keyed =
    ts.isPropertyAccessExpression(p) ||
    (ts.isElementAccessExpression(p) && writtenKey(env, p.argumentExpression) !== undefined)
  if (keyed && p.expression === cur)
    return isSafePropertyRead(env, p) ? EMPTY_REACH : isUnwrittenEveryRef(env, p, cache, ctx)
  return ts.isVoidExpression(p) ||
    ts.isTypeOfExpression(p) ||
    (ts.isBinaryExpression(p) && isStrictNonCoercingBinary(ts, p, cur))
    ? EMPTY_REACH
    : false
}

/**
 * Whether an `every` read under `decl`, down a path of its properties, may be read as written: it is deeply frozen, or
 * every reference to it in its scope leaves each object in it as written (`isUnwrittenEveryRef`) and every state
 * definition it is given to is read as written. The kernel takes `every` once, as the state starts; this holds of it
 * from the first write to the last, so of whatever it is then.
 */
export const isUnwrittenConstEvery = (env: GraphEnv, decl: TS.VariableDeclaration, cache: SpreadCache): boolean => {
  const known = cache.unwrittenEvery.get(decl)
  if (known !== undefined) return known
  const { ts, checker } = env
  let result = false
  if (decl.initializer && ts.isIdentifier(decl.name) && !hasOpaqueTypeAnnotation(env, decl)) {
    if (isDeeplyFrozenValue(env, decl.initializer, cache)) result = true
    else if (!isExportedDecl(env, decl)) {
      const symbol = checker.getSymbolAtLocation(decl.name)
      const owner = enclosingFunction(ts, decl)
      const root = (owner ? bodyOf(owner) : undefined) ?? decl.getSourceFile()
      const ctx = checkCtxFrom(decl)
      const reach = symbol
        ? checkScopeRefs(env, root, symbol, owner, cache, (node) => isUnwrittenEveryRef(env, node, cache, ctx))
        : false
      result = reach !== false && [...reach.states].every((state) => safeNode(env, state, cache))
    }
  }
  cache.unwrittenEvery.set(decl, result)
  return result
}

/** The `const` `node` names and the properties read under it, outermost last (`cfg.poll` is `cfg`, `['poll']`). */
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

const unwrapFromWrappers = (env: GraphEnv, node: TS.Node | undefined): TS.Node | undefined => {
  const { ts } = env
  let cur = node
  while (cur) {
    cur = unwrapAssertions(ts, cur)
    if (cur && isObjectFreeze(env, cur)) cur = cur.arguments[0]
    else break
  }
  return cur
}

const resolveStaticString = (
  env: GraphEnv,
  expr: TS.Node,
  seenDecls = new Set<TS.VariableDeclaration>(),
): string | undefined => {
  const { ts } = env
  let cur: TS.Node | undefined = expr
  while (cur) {
    cur = unwrapAssertions(ts, cur)
    if (!cur) return undefined
    if (ts.isStringLiteralLike(cur)) return cur.text
    const decl = constOf(env, cur)
    if (!decl?.initializer || seenDecls.has(decl)) return undefined
    seenDecls.add(decl)
    cur = decl.initializer
  }
  return undefined
}

const resolveFromElements = (
  env: GraphEnv,
  arr: TS.ArrayLiteralExpression,
  cache: SpreadCache,
  depth: number,
  seenDecls: Set<TS.VariableDeclaration>,
  budget: { steps: number },
): string[] | undefined => {
  const { ts } = env
  const keys: string[] = []
  for (const el of arr.elements) {
    if (ts.isOmittedExpression(el)) return undefined
    if (ts.isSpreadElement(el)) {
      const sub = resolveFromExpr(env, el.expression, cache, depth + 1, new Set(seenDecls), budget)
      if (!sub) return undefined
      keys.push(...sub)
      continue
    }
    const text = resolveStaticString(env, el)
    if (text === undefined) return undefined
    keys.push(text)
  }
  return keys
}

const resolveFromExpr = (
  env: GraphEnv,
  expr: TS.Node,
  cache: SpreadCache,
  depth: number,
  seenDecls: Set<TS.VariableDeclaration>,
  budget: { steps: number },
): string[] | undefined => {
  if (depth > MAX_SPREAD_DEPTH || budget.steps <= 0) return undefined
  budget.steps--
  const { ts } = env
  let cur: TS.Node | undefined = expr
  while (cur) {
    cur = unwrapFromWrappers(env, cur)
    if (!cur) return undefined
    if (ts.isArrayLiteralExpression(cur)) return resolveFromElements(env, cur, cache, depth, seenDecls, budget)
    const decl = constOf(env, cur)
    if (!decl?.initializer || hasOpaqueTypeAnnotation(env, decl)) return undefined
    if (seenDecls.has(decl)) return undefined
    if (!isImmutableConstFrom(env, decl, cache)) return undefined
    seenDecls.add(decl)
    cur = decl.initializer
  }
  return undefined
}

export type ResolvedFrom =
  | { readonly kind: 'static'; readonly keys: readonly string[] }
  | { readonly kind: 'dynamic'; readonly display: TS.Node }

/**
 * Resolves a `from` option expression to its statically verified list of string literal keys, unwrapping type
 * assertions / `satisfies` / parens / `Object.freeze(...)` and following immutable, non-escaping `const` array chains.
 * Returns `dynamic` whenever the array or any element/spread may be mutated, escapes, or cannot be read statically.
 */
export const resolveStaticFrom = (env: GraphEnv, expr: TS.Node, cache: SpreadCache): ResolvedFrom => {
  const keys = resolveFromExpr(env, expr, cache, 0, new Set(), { steps: MAX_SPREAD_STEPS })
  if (keys) return { kind: 'static', keys }
  return { kind: 'dynamic', display: unwrapTransparentOrFreeze(env, expr) ?? expr }
}

const resolveSpreadObject = (
  env: GraphEnv,
  expr: TS.Node,
  activeObjects: ReadonlySet<TS.ObjectLiteralExpression>,
  cache: SpreadCache,
  depth: number,
  seenDecls = new Set<TS.VariableDeclaration>(),
): { readonly target: TS.ObjectLiteralExpression | undefined; readonly hitCycleOrLimit: boolean } => {
  if (depth > MAX_SPREAD_DEPTH) return { target: undefined, hitCycleOrLimit: true }
  const { ts } = env
  let cur: TS.Node | undefined = expr
  while (cur) {
    cur = unwrapTransparent(ts, cur)
    if (!cur) return { target: undefined, hitCycleOrLimit: false }
    if (isObjectFreeze(env, cur)) {
      cur = cur.arguments[0]
      continue
    }
    if (ts.isObjectLiteralExpression(cur)) {
      if (activeObjects.has(cur)) return { target: undefined, hitCycleOrLimit: true }
      if (hasAccessor(ts, cur)) return { target: undefined, hitCycleOrLimit: false }
      return { target: cur, hitCycleOrLimit: false }
    }
    const decl = constOf(env, cur)
    if (!decl?.initializer || hasOpaqueTypeAnnotation(env, decl)) return { target: undefined, hitCycleOrLimit: false }
    if (seenDecls.has(decl)) return { target: undefined, hitCycleOrLimit: true }
    if (!isImmutableConstSpread(env, decl, cache)) return { target: undefined, hitCycleOrLimit: false }
    seenDecls.add(decl)
    cur = decl.initializer
  }
  return { target: undefined, hitCycleOrLimit: false }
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

const classifyNonSpreadProp = (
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
    // Non-computed `__proto__` sets `[[Prototype]]`, not an own property: ignored when copying from a spread source,
    // and unread on the target literal itself because inherited properties cannot be read statically.
    if (isNonComputedProtoProp(env, prop))
      return fromSpread ? undefined : { kind: 'unread', node: prop, fromSpread: false }
    const name = propName(env, prop.name)
    return name === undefined
      ? { kind: 'unread', node: prop, fromSpread }
      : { kind: 'prop', name, node: prop, fromSpread }
  }
  return { kind: 'unread', node: prop, fromSpread }
}

/**
 * Whether the kernel may run a callback with `obj` as `this` (state definition callbacks like `listen`/`run`/table
 * builders, or table-option callbacks like `args`/`expired`/`done`/`progress`/`updated`/`given`), which could mutate
 * any entry on `obj`.
 */
const receiverSeesItself = (
  env: GraphEnv,
  entries: readonly FlattenedEntry[],
  receiverKeys: ReadonlySet<string>,
  cache: SpreadCache,
): boolean =>
  entries.some((entry) => {
    if (entry.kind !== 'prop' || !receiverKeys.has(entry.name)) return false
    const { ts } = env
    const { node } = entry
    if (ts.isMethodDeclaration(node)) return fnUsesOwnThis(ts, node)
    return fnExprMayUseThis(env, ts.isPropertyAssignment(node) ? node.initializer : node.name, cache)
  })

/**
 * Flattens an object literal's properties with right-wins precedence, recursively expanding sound, unmutated
 * `const` object-literal spreads (local/module unmutated `const`s and deeply frozen `Object.freeze(...)` exports).
 * Every entry of a state definition or table-options object that may change itself through `this` is marked `'accessor'`.
 */
export const flattenObjectLiteral = (
  env: GraphEnv,
  obj: TS.ObjectLiteralExpression,
  cache: SpreadCache,
  role?: FlattenRole,
): readonly FlattenedEntry[] => {
  const { ts } = env
  const active = new Set<TS.ObjectLiteralExpression>([obj])
  const budget = { steps: MAX_SPREAD_STEPS }

  const flattenSpreadTarget = (
    target: TS.ObjectLiteralExpression,
    depth: number,
  ): { readonly entries: readonly FlattenedEntry[]; readonly cacheable: boolean } | undefined => {
    const cached = cache.flattened.get(target)
    if (cached) return { entries: cached, cacheable: true }
    if (depth > MAX_SPREAD_DEPTH || budget.steps <= 0) return undefined
    budget.steps--
    active.add(target)
    const raw: FlattenedEntry[] = []
    let cacheable = true
    try {
      for (const prop of target.properties) {
        if (ts.isSpreadAssignment(prop)) {
          const resolved = resolveSpreadObject(env, prop.expression, active, cache, depth + 1)
          if (resolved.hitCycleOrLimit) cacheable = false
          const expanded = resolved.target ? flattenSpreadTarget(resolved.target, depth + 1) : undefined
          if (expanded) {
            cacheable &&= expanded.cacheable
            raw.push(...expanded.entries)
          } else {
            cacheable &&= !resolved.target
            raw.push({ kind: 'unread', node: prop, fromSpread: true })
          }
          continue
        }
        const entry = classifyNonSpreadProp(env, prop, true)
        if (entry) raw.push(entry)
      }
    } finally {
      active.delete(target)
    }
    const entries = dedupeEntries(raw)
    if (cacheable) cache.flattened.set(target, entries)
    return { entries, cacheable }
  }

  const raw: FlattenedEntry[] = []
  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const resolved = resolveSpreadObject(env, prop.expression, active, cache, 1)
      const expanded = resolved.target ? flattenSpreadTarget(resolved.target, 1) : undefined
      if (!expanded) raw.push({ kind: 'unread', node: prop, fromSpread: false })
      else raw.push(...expanded.entries)
      continue
    }
    const entry = classifyNonSpreadProp(env, prop, false)
    if (entry) raw.push(entry)
  }
  const entries = dedupeEntries(raw)
  const receiverKeys =
    role === 'state-def' ? CALLED_ON_DEFINITION : role === 'table-options' ? TABLE_OPTION_RECEIVER_KEYS : undefined
  if (!receiverKeys || !receiverSeesItself(env, entries, receiverKeys, cache)) return entries
  return entries.map((entry) => (entry.kind === 'prop' ? { ...entry, kind: 'accessor' } : entry))
}

/** Finds the last (winning) entry for `key` in a flattened object literal, plus whether an unread entry follows it. */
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
