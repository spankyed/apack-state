// Sound, cycle-safe, memoized right-wins object-literal spread flattening for `@apackdev/state/graph`.
import type * as TS from 'typescript'
import { isExportedDecl, isWriteTarget } from './escape.ts'
import type { TsModule } from './program.ts'
import {
  bodyOf,
  constOf,
  enclosingFunction,
  isDeclName,
  isObjectFreeze,
  isStateDefinitionCall,
  madeByHelper,
  members,
  propName,
  resolveAlias,
  symbolOfExpr,
  unwrapAssertions,
  type GraphEnv,
} from './types.ts'

const MAX_SPREAD_DEPTH = 64
const MAX_SPREAD_STEPS = 1024
const TABLE_KEYS = new Set(['loads', 'calls', 'follows', 'arms'])
const HANDLER_TABLE_KEYS = new Set(['on', 'internal', 'answers'])

type ContainerKind = 'any-slot' | 'state-def' | 'states-map' | 'table-options'

type StateReach = {
  readonly states: ReadonlySet<TS.CallExpression>
  readonly exported: ReadonlySet<TS.CallExpression>
  readonly returnedFrom: ReadonlySet<TS.SignatureDeclaration>
}

const EMPTY_REACH: StateReach = { states: new Set(), exported: new Set(), returnedFrom: new Set() }

export interface SpreadCache {
  readonly library: TS.SourceFile | undefined
  readonly immutable: Map<TS.VariableDeclaration, boolean>
  readonly immutableFrom: Map<TS.VariableDeclaration, boolean>
  readonly safeContainer: Readonly<Record<ContainerKind, Map<TS.VariableDeclaration, StateReach | false>>>
  readonly safeFromDecl: Map<TS.VariableDeclaration, StateReach | false>
  readonly deeplyFrozen: Map<TS.Node, boolean>
  readonly unfrozenNested: Map<TS.VariableDeclaration, boolean>
  readonly flattened: Map<TS.ObjectLiteralExpression, readonly FlattenedEntry[]>
}

export const createSpreadCache = (library: TS.SourceFile | undefined): SpreadCache => ({
  library,
  immutable: new Map(),
  immutableFrom: new Map(),
  safeContainer: {
    'any-slot': new Map(),
    'state-def': new Map(),
    'states-map': new Map(),
    'table-options': new Map(),
  },
  safeFromDecl: new Map(),
  deeplyFrozen: new Map(),
  unfrozenNested: new Map(),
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

const hasOpaqueTypeAnnotation = (env: GraphEnv, decl: TS.VariableDeclaration): boolean => {
  if (!decl.type) return false
  return Boolean(env.checker.getTypeFromTypeNode(decl.type).flags & env.flags.opaque)
}

/** Excludes `void` because `() => mutableObj` is assignable to `() => void` without casts in strict TypeScript. */
const isStrictPrimitiveType = (env: GraphEnv, type: TS.Type): boolean => {
  const mask = env.flags.primitive & ~env.ts.TypeFlags.Void
  return members(type).every((m) => Boolean(m.flags & mask))
}

const hasTypeCast = (ts: TsModule, node: TS.Node): boolean => {
  let found = false
  const walk = (cur: TS.Node): void => {
    if (found || ts.isFunctionLike(cur) || ts.isTypeNode(cur)) return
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
  if (active.has(cur)) {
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
  return isStrictPrimitiveType(env, checker.getTypeAtLocation(propAccess)) || isStrictlyNonEscapingTest(env, propAccess)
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
  if (active.has(decl)) {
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

/**
 * Verifies that a `state()(...)` call is either returned directly from a factory function, default-exported directly,
 * or bound to a `const` identifier whose value never accesses `.def`, aliases, or escapes anywhere in its scope
 * (except a direct `return` from its declaring factory function).
 */
const stateCallReach = (env: GraphEnv, callExpr: TS.CallExpression): StateReach | false => {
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
  if (ts.isExportAssignment(p) && p.expression === cur)
    return { states: new Set([callExpr]), exported: new Set([callExpr]), returnedFrom: new Set() }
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
  let safe = true
  let returned = false
  const checkHolderRef = (node: TS.Node): void => {
    if (isSafeStateHolderRef(env, node)) return
    if (owner && isDirectReturnIn(ts, node, owner)) {
      returned = true
      return
    }
    safe = false
  }
  const walk = (node: TS.Node): void => {
    if (!safe || ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
    if (ts.isPropertyAccessExpression(node) && resolveAlias(env, checker.getSymbolAtLocation(node)) === sym) {
      checkHolderRef(node)
      return
    }
    if (ts.isIdentifier(node) && !isDeclName(ts, node) && resolveAlias(env, symbolOfExpr(env, node)) === sym) {
      checkHolderRef(node)
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  if (!safe) return false
  const states = new Set([callExpr])
  const exported = isExportedDecl(env, p) || returned ? new Set([callExpr]) : new Set<TS.CallExpression>()
  const returnedFrom = returned && owner ? new Set([owner]) : new Set<TS.SignatureDeclaration>()
  return { states, exported, returnedFrom }
}

/** Whether `tableFn` is a real `loads`/`calls`/`follows`/`arms` table-builder property on a state-level definition. */
const tableBuilderDefReach = (
  env: GraphEnv,
  tableFn: TS.ArrowFunction,
  cache: SpreadCache,
  checking: Set<TS.VariableDeclaration>,
): { readonly key: string; readonly reach: StateReach } | false => {
  const { ts } = env
  const tableFnUp = walkUpTransparent(ts, tableFn)
  const tableProp = tableFnUp.parent as TS.Node | undefined
  if (!tableProp || !ts.isPropertyAssignment(tableProp) || tableProp.initializer !== tableFnUp) return false
  const key = propName(env, tableProp.name)
  if (!key || !TABLE_KEYS.has(key) || !ts.isObjectLiteralExpression(tableProp.parent)) return false
  const reach = isSafeContainer(env, tableProp.parent, 'state-def', cache, checking)
  return reach ? { key, reach } : false
}

/** Whether `call` is a table-builder helper (`load`/`follow`/`single`/`each`/`many`) inside a safe state definition. */
const isTableBuilderCall = (
  env: GraphEnv,
  call: TS.CallExpression,
  argNode: TS.Node,
  cache: SpreadCache,
  checking: Set<TS.VariableDeclaration>,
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
  if (!madeByHelper(env, call.expression, tableFn)) return false
  const builder = tableBuilderDefReach(env, tableFn, cache, checking)
  if (!builder) return false
  if (builder.key === 'arms')
    return call.arguments.length === 1 && call.arguments[0] === argNode ? builder.reach : false
  if (builder.key === 'follows') return call.arguments[2] === argNode ? builder.reach : false
  return (call.arguments.length === 1 && call.arguments[0] === argNode) || call.arguments[2] === argNode
    ? builder.reach
    : false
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
  checking: Set<TS.VariableDeclaration>,
): StateReach | false => {
  const kindCache = cache.safeContainer[kind]
  const cached = kindCache.get(decl)
  if (cached !== undefined) return cached
  if (checking.has(decl)) return false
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
  checking.add(decl)
  const owner = enclosingFunction(ts, decl)
  const root = (owner ? bodyOf(owner) : undefined) ?? decl.getSourceFile()
  const result = checkScopeRefs(env, root, symbol, owner, (node) =>
    isSafeContainerRef(env, node, kind, cache, checking),
  )
  checking.delete(decl)
  kindCache.set(decl, result)
  return result
}

const isSafePropContainer = (
  env: GraphEnv,
  prop: TS.PropertyAssignment,
  parentObj: TS.ObjectLiteralExpression,
  kind: ContainerKind,
  cache: SpreadCache,
  checking: Set<TS.VariableDeclaration>,
): StateReach | false => {
  if (kind === 'table-options') return false
  if (kind === 'state-def') return isSafeContainer(env, parentObj, 'states-map', cache, checking)
  const key = propName(env, prop.name)
  if (kind === 'states-map')
    return key === 'states' ? isSafeContainer(env, parentObj, 'state-def', cache, checking) : false
  if (key === 'states' || (key !== undefined && HANDLER_TABLE_KEYS.has(key)))
    return (
      isSafeContainer(env, parentObj, 'state-def', cache, checking) ||
      isSafeContainer(env, parentObj, 'states-map', cache, checking)
    )
  return isSafeContainer(env, parentObj, 'states-map', cache, checking)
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
  checking: Set<TS.VariableDeclaration>,
): StateReach | false => {
  const { ts } = env
  const cur = walkUpTransparent(ts, obj)
  const p = cur.parent as TS.Node | undefined
  if (!p) return false
  if (ts.isPropertyAssignment(p) && p.initializer === cur && ts.isObjectLiteralExpression(p.parent))
    return isSafePropContainer(env, p, p.parent, kind, cache, checking)
  if (ts.isSpreadAssignment(p) && p.expression === cur && ts.isObjectLiteralExpression(p.parent))
    return isSafeContainer(env, p.parent, kind, cache, checking)
  if (
    ts.isVariableDeclaration(p) &&
    p.initializer === cur &&
    ts.isIdentifier(p.name) &&
    Boolean(ts.getCombinedNodeFlags(p) & ts.NodeFlags.Const) &&
    !hasOpaqueTypeAnnotation(env, p)
  )
    return isSafeContainerDecl(env, p, kind, cache, checking)
  if (ts.isArrowFunction(p) && p.body === cur && kind === 'any-slot') {
    const builder = tableBuilderDefReach(env, p, cache, checking)
    return builder ? builder.reach : false
  }
  if (ts.isCallExpression(p)) {
    if (isObjectFreeze(env, p) && p.arguments[0] === cur) return isSafeContainer(env, p, kind, cache, checking)
    if (
      (kind === 'state-def' || kind === 'any-slot') &&
      isStateDefinitionCall(env, p, cache.library) &&
      p.arguments[0] === cur
    )
      return stateCallReach(env, p)
    if (kind === 'table-options' || kind === 'any-slot') return isTableBuilderCall(env, p, cur, cache, checking)
  }
  return false
}

const isSafeContainerRef = (
  env: GraphEnv,
  ref: TS.Node,
  kind: ContainerKind,
  cache: SpreadCache,
  checking: Set<TS.VariableDeclaration>,
): StateReach | false => {
  const { ts } = env
  const cur = walkUpTransparent(ts, ref)
  if (isWriteTarget(env, cur)) return false
  const p = cur.parent as TS.Node | undefined
  if (!p) return false
  if (ts.isSpreadAssignment(p) && p.expression === cur && ts.isObjectLiteralExpression(p.parent))
    return isSafeContainer(env, p.parent, kind, cache, checking)
  if (isObjectFreeze(env, p) && p.arguments[0] === cur) return isSafeContainerRef(env, p, kind, cache, checking)
  if (
    ts.isVariableDeclaration(p) &&
    p.initializer === cur &&
    ts.isIdentifier(p.name) &&
    Boolean(ts.getCombinedNodeFlags(p) & ts.NodeFlags.Const) &&
    !hasOpaqueTypeAnnotation(env, p)
  )
    return isSafeContainerDecl(env, p, kind, cache, checking)
  if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === cur)
    return isSafePropertyRead(env, p) ? EMPTY_REACH : false
  return ts.isVoidExpression(p) ||
    ts.isTypeOfExpression(p) ||
    (ts.isBinaryExpression(p) && isStrictNonCoercingBinary(ts, p, cur))
    ? EMPTY_REACH
    : false
}

const isSafeSpreadRef = (
  env: GraphEnv,
  ref: TS.Node,
  unfrozenNested: boolean,
  cache: SpreadCache,
  checking: Set<TS.VariableDeclaration>,
): StateReach | false => {
  if (unfrozenNested) return isSafeContainerRef(env, ref, 'any-slot', cache, checking)
  const { ts } = env
  const cur = walkUpTransparent(ts, ref)
  if (isWriteTarget(env, cur)) return false
  const p = cur.parent as TS.Node | undefined
  if (!p) return false
  if (ts.isSpreadAssignment(p) && p.expression === cur) return EMPTY_REACH
  if (isObjectFreeze(env, p) && p.arguments[0] === cur) return isSafeSpreadRef(env, p, false, cache, checking)
  if (
    ts.isVariableDeclaration(p) &&
    p.initializer === cur &&
    ts.isIdentifier(p.name) &&
    Boolean(ts.getCombinedNodeFlags(p) & ts.NodeFlags.Const) &&
    !hasOpaqueTypeAnnotation(env, p)
  )
    return isImmutableConstSpread(env, p, cache, checking) ? EMPTY_REACH : false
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
  checkRef: (node: TS.Node) => StateReach | false,
): StateReach | false => {
  const { ts, checker } = env
  const states = new Set<TS.CallExpression>()
  const exported = new Set<TS.CallExpression>()
  const returnedFrom = new Set<TS.SignatureDeclaration>()
  let safe = true
  const checkNode = (node: TS.Node): void => {
    const reach = checkRef(node)
    if (!reach) {
      safe = false
      return
    }
    for (const s of reach.states) states.add(s)
    for (const s of reach.exported) exported.add(s)
    for (const fn of reach.returnedFrom) returnedFrom.add(fn)
  }
  const walk = (node: TS.Node): void => {
    if (!safe || ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
    if (ts.isPropertyAccessExpression(node) && resolveAlias(env, checker.getSymbolAtLocation(node)) === symbol) {
      checkNode(node)
      return
    }
    if (ts.isIdentifier(node) && !isDeclName(ts, node) && resolveAlias(env, symbolOfExpr(env, node)) === symbol) {
      checkNode(node)
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  if (!safe) return false
  if (exported.size > 0 && states.size > 1) return false
  for (const fn of returnedFrom) if (fn !== declOwner) return false
  return { states, exported, returnedFrom }
}

const computeImmutableConstSpread = (
  env: GraphEnv,
  decl: TS.VariableDeclaration,
  cache: SpreadCache,
  checking: Set<TS.VariableDeclaration>,
): boolean => {
  const { ts, checker } = env
  if (!decl.initializer || !ts.isIdentifier(decl.name)) return false
  if (isDeeplyFrozenValue(env, decl.initializer, cache)) return true
  if (isExportedDecl(env, decl)) return false
  const symbol = checker.getSymbolAtLocation(decl.name)
  if (!symbol) return false
  const unfrozenNested = hasUnfrozenNestedValue(env, decl, cache)
  const owner = enclosingFunction(ts, decl)
  const root = (owner ? bodyOf(owner) : undefined) ?? decl.getSourceFile()
  return Boolean(
    checkScopeRefs(env, root, symbol, owner, (node) => isSafeSpreadRef(env, node, unfrozenNested, cache, checking)),
  )
}

const isImmutableConstSpread = (
  env: GraphEnv,
  decl: TS.VariableDeclaration,
  cache: SpreadCache,
  checking = new Set<TS.VariableDeclaration>(),
): boolean => {
  const cached = cache.immutable.get(decl)
  if (cached !== undefined) return cached
  if (checking.has(decl)) return false
  checking.add(decl)
  const result = computeImmutableConstSpread(env, decl, cache, checking)
  checking.delete(decl)
  cache.immutable.set(decl, result)
  return result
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

const isSafeFromDecl = (
  env: GraphEnv,
  decl: TS.VariableDeclaration,
  cache: SpreadCache,
  checking: Set<TS.VariableDeclaration>,
): StateReach | false => {
  const cached = cache.safeFromDecl.get(decl)
  if (cached !== undefined) return cached
  if (checking.has(decl)) return false
  const { ts, checker } = env
  if (!decl.initializer || !ts.isIdentifier(decl.name) || isExportedDecl(env, decl)) {
    cache.safeFromDecl.set(decl, false)
    return false
  }
  const symbol = checker.getSymbolAtLocation(decl.name)
  if (!symbol) {
    cache.safeFromDecl.set(decl, false)
    return false
  }
  checking.add(decl)
  const owner = enclosingFunction(ts, decl)
  const root = (owner ? bodyOf(owner) : undefined) ?? decl.getSourceFile()
  const result = checkScopeRefs(env, root, symbol, owner, (node) => isSafeFromRef(env, node, cache, checking))
  checking.delete(decl)
  cache.safeFromDecl.set(decl, result)
  return result
}

const checkFromCastParent = (
  env: GraphEnv,
  castUp: TS.Node,
  cache: SpreadCache,
  checking: Set<TS.VariableDeclaration>,
): StateReach | false | undefined => {
  const { ts } = env
  const cp = castUp.parent as TS.Node | undefined
  if (!cp) return undefined
  if (
    ((ts.isPropertyAssignment(cp) && cp.initializer === castUp) ||
      (ts.isShorthandPropertyAssignment(cp) && cp.name === castUp)) &&
    ts.isObjectLiteralExpression(cp.parent)
  )
    return propName(env, cp.name) === 'from' ? isSafeContainer(env, cp.parent, 'table-options', cache, checking) : false
  if (ts.isSpreadElement(cp) && cp.expression === castUp && ts.isArrayLiteralExpression(cp.parent)) return EMPTY_REACH
  if (isObjectFreeze(env, cp) && cp.arguments[0] === castUp) return isSafeFromRef(env, cp, cache, checking)
  if (
    ts.isVariableDeclaration(cp) &&
    cp.initializer === castUp &&
    ts.isIdentifier(cp.name) &&
    Boolean(ts.getCombinedNodeFlags(cp) & ts.NodeFlags.Const) &&
    !hasOpaqueTypeAnnotation(env, cp)
  )
    return isSafeFromDecl(env, cp, cache, checking)
  return undefined
}

const isSafeFromRef = (
  env: GraphEnv,
  ref: TS.Node,
  cache: SpreadCache,
  checking: Set<TS.VariableDeclaration>,
): StateReach | false => {
  const { ts } = env
  const cur = walkUpTransparent(ts, ref)
  if (isWriteTarget(env, cur)) return false
  const castResult = checkFromCastParent(env, walkUpAssertions(ts, cur), cache, checking)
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

const computeImmutableConstFrom = (
  env: GraphEnv,
  decl: TS.VariableDeclaration,
  cache: SpreadCache,
  checking: Set<TS.VariableDeclaration>,
): boolean => {
  const { ts, checker } = env
  if (!decl.initializer || !ts.isIdentifier(decl.name)) return false
  if (isDeeplyFrozenValue(env, decl.initializer, cache)) return true
  if (isExportedDecl(env, decl)) return false
  const symbol = checker.getSymbolAtLocation(decl.name)
  if (!symbol) return false
  const owner = enclosingFunction(ts, decl)
  const root = (owner ? bodyOf(owner) : undefined) ?? decl.getSourceFile()
  return Boolean(checkScopeRefs(env, root, symbol, owner, (node) => isSafeFromRef(env, node, cache, checking)))
}

const isImmutableConstFrom = (
  env: GraphEnv,
  decl: TS.VariableDeclaration,
  cache: SpreadCache,
  checking = new Set<TS.VariableDeclaration>(),
): boolean => {
  const cached = cache.immutableFrom.get(decl)
  if (cached !== undefined) return cached
  if (checking.has(decl)) return false
  checking.add(decl)
  const result = computeImmutableConstFrom(env, decl, cache, checking)
  checking.delete(decl)
  cache.immutableFrom.set(decl, result)
  return result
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
    // Non-computed `__proto__` in a spread source sets the source's prototype, not an own enumerable property.
    if (
      fromSpread &&
      ts.isPropertyAssignment(prop) &&
      !ts.isComputedPropertyName(prop.name) &&
      propName(env, prop.name) === '__proto__'
    )
      return undefined
    const name = propName(env, prop.name)
    return name === undefined
      ? { kind: 'unread', node: prop, fromSpread }
      : { kind: 'prop', name, node: prop, fromSpread }
  }
  return { kind: 'unread', node: prop, fromSpread }
}

/**
 * Flattens an object literal's properties with right-wins precedence, recursively expanding sound, unmutated
 * `const` object-literal spreads (local/module unmutated `const`s and deeply frozen `Object.freeze(...)` exports).
 */
export const flattenObjectLiteral = (
  env: GraphEnv,
  obj: TS.ObjectLiteralExpression,
  cache: SpreadCache,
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
  return dedupeEntries(raw)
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
