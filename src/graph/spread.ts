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
  type GraphEnv,
} from './types.ts'

const MAX_SPREAD_DEPTH = 64
const MAX_SPREAD_STEPS = 1024
const TABLE_KEYS = new Set(['loads', 'calls', 'follows', 'arms'])
const ALL_TABLE_KEYS = new Set(['starts', 'follows', 'loads', 'calls', 'arms'])
const HANDLER_TABLE_KEYS = new Set(['on', 'internal', 'answers'])
const TABLE_OPTION_RECEIVER_KEYS = new Set(['given', 'args', 'updated', 'done', 'progress', 'expired'])

type OptionTableKind = 'follows' | 'loads' | 'calls' | 'arms'
const isOptionTableKind = (key: string): key is OptionTableKind => TABLE_KEYS.has(key)
const isTableKind = (key: string): key is TableKind => ALL_TABLE_KEYS.has(key)

type ContainerKind = 'any-slot' | 'state-def' | 'states-map' | 'table-options'

type CheckCtx = {
  readonly checking: Set<TS.VariableDeclaration>
  readonly activeStates: Set<TS.CallExpression>
  readonly cycle: { hit: boolean }
}

const createCheckCtx = (): CheckCtx => ({
  checking: new Set(),
  activeStates: new Set(),
  cycle: { hit: false },
})

type StateReach = {
  readonly states: ReadonlySet<TS.CallExpression>
  readonly exported: ReadonlySet<TS.CallExpression>
  readonly returnedFrom: ReadonlySet<TS.SignatureDeclaration>
}

const EMPTY_REACH: StateReach = { states: new Set(), exported: new Set(), returnedFrom: new Set() }

type HelperFn = TS.FunctionDeclaration | TS.ArrowFunction | TS.FunctionExpression

export interface SpreadCache {
  readonly library: TS.SourceFile | undefined
  readonly immutable: Map<TS.VariableDeclaration, boolean>
  readonly immutableFrom: Map<TS.VariableDeclaration, boolean>
  readonly safeContainer: Readonly<Record<ContainerKind, Map<TS.VariableDeclaration, StateReach | false>>>
  readonly safeFromDecl: Map<TS.VariableDeclaration, StateReach | false>
  readonly deeplyFrozen: Map<TS.Node, boolean>
  readonly unfrozenNested: Map<TS.VariableDeclaration, boolean>
  readonly stateHasThis: Map<TS.CallExpression, boolean>
  readonly flattened: Map<TS.ObjectLiteralExpression, readonly FlattenedEntry[]>
  readonly unmutatedFnDecl: Map<TS.FunctionDeclaration, boolean>
  readonly helperReturn: Map<HelperFn, TS.Node | null>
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
  stateHasThis: new Map(),
  flattened: new Map(),
  unmutatedFnDecl: new Map(),
  helperReturn: new Map(),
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

const hasThisOrDirectEval = (ts: TsModule, root: TS.Node): boolean => {
  let found = false
  const walk = (node: TS.Node): void => {
    if (found || isPureTypeNode(ts, node)) return
    if (node.kind === ts.SyntaxKind.ThisKeyword || isDirectEvalCall(ts, node)) {
      found = true
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  return found
}

const isExportedRef = (ts: TsModule, node: TS.Node): boolean => {
  const p = walkUpTransparent(ts, node).parent as TS.Node | undefined
  return Boolean(p && (ts.isExportSpecifier(p) || ts.isExportAssignment(p)))
}

const isUnmutatedFnDecl = (env: GraphEnv, decl: TS.FunctionDeclaration, cache: SpreadCache): boolean => {
  const cached = cache.unmutatedFnDecl.get(decl)
  if (cached !== undefined) return cached
  const { ts, checker } = env
  if (!decl.body || !decl.name || isExportedDecl(env, decl)) {
    cache.unmutatedFnDecl.set(decl, false)
    return false
  }
  const sym = checker.getSymbolAtLocation(decl.name)
  if (!sym?.declarations || sym.declarations.length !== 1 || sym.declarations[0] !== decl) {
    cache.unmutatedFnDecl.set(decl, false)
    return false
  }
  const owner = enclosingFunction(ts, decl)
  const root = (owner ? bodyOf(owner) : undefined) ?? decl.getSourceFile()
  let safe = true
  const walk = (node: TS.Node): void => {
    if (!safe || isPureTypeNode(ts, node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
    if (isDirectEvalCall(ts, node)) {
      safe = false
      return
    }
    if (ts.isPropertyAccessExpression(node) && resolveAlias(env, checker.getSymbolAtLocation(node)) === sym) {
      if (isWriteTarget(env, node)) safe = false
      return
    }
    if (ts.isIdentifier(node) && !isDeclName(ts, node) && resolveAlias(env, symbolOfExpr(env, node)) === sym) {
      if (isWriteTarget(env, node) || isExportedRef(ts, node)) safe = false
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  cache.unmutatedFnDecl.set(decl, safe)
  return safe
}

const areSafeHelperCallArgs = (env: GraphEnv, call: TS.CallExpression): boolean =>
  call.arguments.every(
    (arg) =>
      !env.ts.isSpreadElement(arg) &&
      !hasTypeCast(env.ts, arg) &&
      isStrictPrimitiveType(env, env.checker.getTypeAtLocation(arg)),
  )

const resolveHelperCallee = (env: GraphEnv, call: TS.CallExpression, cache: SpreadCache): HelperFn | undefined => {
  const { ts } = env
  if (call.questionDotToken || !areSafeHelperCallArgs(env, call)) return undefined
  const initial = unwrapTransparentOrFreeze(env, call.expression)
  if (!initial || !ts.isIdentifier(initial)) return undefined
  const seenDecls = new Set<TS.VariableDeclaration>()
  let cur: TS.Node | undefined = initial
  while (cur) {
    cur = unwrapTransparentOrFreeze(env, cur)
    if (!cur) return undefined
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) return cur
    if (!ts.isIdentifier(cur)) return undefined
    const sym = resolveAlias(env, symbolOfExpr(env, cur))
    if (!sym?.declarations || sym.declarations.length !== 1) return undefined
    const decl = sym.valueDeclaration
    if (!decl || decl !== sym.declarations[0]) return undefined
    if (ts.isFunctionDeclaration(decl)) return isUnmutatedFnDecl(env, decl, cache) ? decl : undefined
    if (
      !ts.isVariableDeclaration(decl) ||
      !(ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) ||
      !decl.initializer ||
      !ts.isIdentifier(decl.name) ||
      hasOpaqueTypeAnnotation(env, decl) ||
      seenDecls.has(decl)
    )
      return undefined
    seenDecls.add(decl)
    cur = decl.initializer
  }
  return undefined
}

const hasOtherReturn = (ts: TsModule, block: TS.Block, last: TS.ReturnStatement): boolean => {
  let found = false
  const walk = (node: TS.Node): void => {
    if (found || ts.isFunctionLike(node) || isPureTypeNode(ts, node)) return
    if (ts.isReturnStatement(node) && node !== last) {
      found = true
      return
    }
    ts.forEachChild(node, walk)
  }
  ts.forEachChild(block, walk)
  return found
}

const isSafeLocalTemplateRef = (env: GraphEnv, node: TS.Node): boolean => {
  const { ts } = env
  const cur = walkUpTransparent(ts, node)
  if (isWriteTarget(env, cur)) return false
  const p = cur.parent as TS.Node | undefined
  if (!p) return false
  if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === cur)
    return isSafePropertyRead(env, p)
  return Boolean(
    ts.isVoidExpression(p) ||
    ts.isTypeOfExpression(p) ||
    (ts.isBinaryExpression(p) && isStrictNonCoercingBinary(ts, p, cur)),
  )
}

const isSafeLocalHelperReturn = (
  env: GraphEnv,
  fn: HelperFn,
  decl: TS.VariableDeclaration,
  retNode: TS.Node,
): boolean => {
  const { ts, checker } = env
  if (!fn.body || !ts.isBlock(fn.body) || !ts.isIdentifier(decl.name)) return false
  const sym = checker.getSymbolAtLocation(decl.name)
  if (!sym) return false
  let safe = true
  const walk = (node: TS.Node): void => {
    if (!safe || isPureTypeNode(ts, node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
    if (isDirectEvalCall(ts, node)) {
      safe = false
      return
    }
    if (ts.isPropertyAccessExpression(node) && resolveAlias(env, checker.getSymbolAtLocation(node)) === sym) {
      if (!isSafeLocalTemplateRef(env, node)) safe = false
      return
    }
    if (ts.isIdentifier(node) && !isDeclName(ts, node) && resolveAlias(env, symbolOfExpr(env, node)) === sym) {
      if (node !== retNode && !isSafeLocalTemplateRef(env, node)) safe = false
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(fn.body)
  return safe
}

const hasSafeHelperParams = (env: GraphEnv, fn: HelperFn): boolean =>
  fn.parameters.every(
    (param) =>
      !param.dotDotDotToken &&
      !(env.ts.isIdentifier(param.name) && param.name.text === 'this') &&
      (!param.initializer || !hasTypeCast(env.ts, param.initializer)) &&
      isStrictPrimitiveType(env, env.checker.getTypeAtLocation(param)),
  )

const extractSingleHelperReturnExpr = (ts: TsModule, fn: HelperFn): TS.Expression | undefined => {
  if (!fn.body) return undefined
  if (!ts.isBlock(fn.body)) return fn.body
  const stmts = fn.body.statements
  if (stmts.length === 0) return undefined
  const last = stmts[stmts.length - 1]!
  if (!ts.isReturnStatement(last) || !last.expression) return undefined
  return hasOtherReturn(ts, fn.body, last) ? undefined : last.expression
}

const computePureHelperReturn = (env: GraphEnv, fn: HelperFn): TS.Node | null => {
  const { ts } = env
  if (fn.asteriskToken) return null
  if (ts.canHaveModifiers(fn) && ts.getModifiers(fn)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) return null
  if (!hasSafeHelperParams(env, fn) || hasThisOrDirectEval(ts, fn)) return null
  const rawRet = extractSingleHelperReturnExpr(ts, fn)
  const ret = unwrapTransparentOrFreeze(env, rawRet)
  if (!ret) return null
  if (ts.isObjectLiteralExpression(ret) || ts.isCallExpression(ret)) return ret
  const decl = constOf(env, ret)
  if (!decl?.initializer || hasOpaqueTypeAnnotation(env, decl)) return null
  if (enclosingFunction(ts, decl) === fn) return isSafeLocalHelperReturn(env, fn, decl, ret) ? decl.initializer : null
  return ret
}

const resolvePureHelperReturn = (env: GraphEnv, fn: HelperFn, cache: SpreadCache): TS.Node | undefined => {
  const cached = cache.helperReturn.get(fn)
  if (cached !== undefined) return cached ?? undefined
  const computed = computePureHelperReturn(env, fn)
  cache.helperReturn.set(fn, computed)
  return computed ?? undefined
}

const resolveHelperForUnfrozen = (
  env: GraphEnv,
  call: TS.CallExpression,
  cache: SpreadCache,
  cycle: { hit: boolean },
  budget: { steps: number },
): TS.ObjectLiteralExpression | undefined => {
  const { ts } = env
  const seenFns = new Set<HelperFn>()
  let cur: TS.Node | undefined = call
  while (cur) {
    if (budget.steps <= 0) {
      cycle.hit = true
      return undefined
    }
    budget.steps--
    cur = unwrapTransparentOrFreeze(env, cur)
    if (!cur) return undefined
    if (ts.isObjectLiteralExpression(cur)) return cur
    if (!ts.isCallExpression(cur)) return undefined
    const fn = resolveHelperCallee(env, cur, cache)
    if (!fn) return undefined
    if (seenFns.has(fn)) {
      cycle.hit = true
      return undefined
    }
    seenFns.add(fn)
    cur = resolvePureHelperReturn(env, fn, cache)
  }
  return undefined
}

const spreadHasUnfrozenNested = (
  env: GraphEnv,
  prop: TS.SpreadAssignment,
  cache: SpreadCache,
  activeDecls: Set<TS.VariableDeclaration>,
  activeObjs: Set<TS.ObjectLiteralExpression>,
  cycle: { hit: boolean },
  depth: number,
  budget: { steps: number },
): boolean => {
  const { ts } = env
  const sub = unwrapTransparentOrFreeze(env, prop.expression)
  if (!sub) return true
  if (ts.isObjectLiteralExpression(sub))
    return objHasUnfrozenNestedValue(env, sub, cache, activeDecls, activeObjs, cycle, depth + 1, budget)
  if (ts.isCallExpression(sub)) {
    const resolved = resolveHelperForUnfrozen(env, sub, cache, cycle, budget)
    return resolved
      ? objHasUnfrozenNestedValue(env, resolved, cache, activeDecls, activeObjs, cycle, depth + 1, budget)
      : !isDeeplyFrozenValue(env, prop.expression, cache)
  }
  const subDecl = constOf(env, sub)
  return subDecl
    ? hasUnfrozenNestedValue(env, subDecl, cache, activeDecls, activeObjs, cycle, depth + 1, budget)
    : !isDeeplyFrozenValue(env, prop.expression, cache)
}

const objHasUnfrozenNestedValue = (
  env: GraphEnv,
  obj: TS.ObjectLiteralExpression,
  cache: SpreadCache,
  activeDecls: Set<TS.VariableDeclaration>,
  activeObjs: Set<TS.ObjectLiteralExpression>,
  cycle: { hit: boolean },
  depth: number,
  budget: { steps: number },
): boolean => {
  const { ts } = env
  if (depth > MAX_SPREAD_DEPTH || budget.steps <= 0 || activeObjs.has(obj) || hasAccessor(ts, obj)) {
    if (activeObjs.has(obj) || depth > MAX_SPREAD_DEPTH || budget.steps <= 0) cycle.hit = true
    return true
  }
  budget.steps--
  activeObjs.add(obj)
  const result = obj.properties.some((prop) => {
    if (isNonComputedProtoProp(env, prop)) return true
    if (ts.isSpreadAssignment(prop))
      return spreadHasUnfrozenNested(env, prop, cache, activeDecls, activeObjs, cycle, depth, budget)
    if (ts.isMethodDeclaration(prop)) return false
    if (ts.isPropertyAssignment(prop)) return !isDeeplyFrozenValue(env, prop.initializer, cache)
    if (ts.isShorthandPropertyAssignment(prop)) return !isDeeplyFrozenValue(env, prop.name, cache)
    return true
  })
  activeObjs.delete(obj)
  return result
}

const hasUnfrozenNestedValue = (
  env: GraphEnv,
  decl: TS.VariableDeclaration,
  cache: SpreadCache,
  active = new Set<TS.VariableDeclaration>(),
  activeObjs = new Set<TS.ObjectLiteralExpression>(),
  cycle = { hit: false },
  depth = 0,
  budget = { steps: MAX_SPREAD_STEPS },
): boolean => {
  const cached = cache.unfrozenNested.get(decl)
  if (cached !== undefined) return cached
  if (active.has(decl) || depth > MAX_SPREAD_DEPTH || budget.steps <= 0) {
    cycle.hit = true
    return true
  }
  budget.steps--
  active.add(decl)
  const { ts } = env
  const localCycle = { hit: false }
  const obj = decl.initializer ? unwrapTransparentOrFreeze(env, decl.initializer) : undefined
  let result = true
  if (obj && ts.isObjectLiteralExpression(obj)) {
    result = objHasUnfrozenNestedValue(env, obj, cache, active, activeObjs, localCycle, depth + 1, budget)
  } else if (obj && ts.isCallExpression(obj)) {
    const resolved = resolveHelperForUnfrozen(env, obj, cache, localCycle, budget)
    if (resolved)
      result = objHasUnfrozenNestedValue(env, resolved, cache, active, activeObjs, localCycle, depth + 1, budget)
  } else if (obj) {
    const nextDecl = constOf(env, obj)
    if (nextDecl)
      result = hasUnfrozenNestedValue(env, nextDecl, cache, active, activeObjs, localCycle, depth + 1, budget)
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
    if (!safe || isPureTypeNode(ts, node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
    if (isDirectEvalCall(ts, node)) {
      safe = false
      return
    }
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
    if (node.kind === ts.SyntaxKind.ThisKeyword || isDirectEvalCall(ts, node)) {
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

const fnExprMayUseThis = (env: GraphEnv, expr: TS.Node | undefined, seen = new Set<TS.Node>()): boolean => {
  const { ts, checker } = env
  const cur = unwrapAssertions(ts, expr)
  if (!cur || isUndefined(env, cur) || ts.isArrowFunction(cur)) return false
  if (ts.isFunctionExpression(cur)) return fnUsesOwnThis(ts, cur)
  if (ts.isConditionalExpression(cur))
    return fnExprMayUseThis(env, cur.whenTrue, seen) || fnExprMayUseThis(env, cur.whenFalse, seen)
  if (!ts.isIdentifier(cur) && !ts.isPropertyAccessExpression(cur)) return true
  const sym = resolveAlias(env, ts.isIdentifier(cur) ? symbolOfExpr(env, cur) : checker.getSymbolAtLocation(cur))
  const decl = sym?.valueDeclaration
  if (!decl || seen.has(decl)) return true
  seen.add(decl)
  let result = true
  if (ts.isFunctionDeclaration(decl)) result = decl.body ? fnUsesOwnThis(ts, decl) : true
  else if (
    ts.isVariableDeclaration(decl) &&
    Boolean(ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) &&
    decl.initializer
  )
    result = fnExprMayUseThis(env, decl.initializer, seen)
  seen.delete(decl)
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
  const seenFns = new Set<HelperFn>()
  let cur: TS.Node | undefined = expr
  while (cur) {
    if (scan.budget.steps <= 0) return 'unsafe'
    scan.budget.steps--
    cur = unwrapTransparentOrFreeze(env, cur)
    if (!cur || isUndefined(env, cur)) return 'skip'
    if (ts.isObjectLiteralExpression(cur)) {
      if (roleSeen.has(cur)) return 'skip'
      roleSeen.add(cur)
      return cur
    }
    if (ts.isCallExpression(cur)) {
      const fn = resolveHelperCallee(env, cur, scan.cache)
      if (!fn || seenFns.has(fn)) return 'unsafe'
      seenFns.add(fn)
      const ret = resolvePureHelperReturn(env, fn, scan.cache)
      if (!ret) return 'unsafe'
      cur = ret
      continue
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
      if (fnExprMayUseThis(env, val)) return true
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
      if (fnExprMayUseThis(env, val)) return true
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

const isEmptyObject = (env: GraphEnv, type: TS.Type): boolean =>
  Boolean(type.flags & env.ts.TypeFlags.Object) &&
  type.getProperties().length === 0 &&
  !env.checker.getIndexTypeOfType(type, env.ts.IndexKind.Number) &&
  type.getCallSignatures().length === 0 &&
  type.getConstructSignatures().length === 0

const typeMayHaveGiven = (env: GraphEnv, type: TS.Type, seen = new Set<TS.Type>()): boolean => {
  if (type.flags & env.flags.empty) return false
  if (type.flags & env.flags.opaque) return true
  if (type.isUnion()) return type.types.some((m) => typeMayHaveGiven(env, m, seen))
  if (type.isIntersection())
    return Boolean(type.getProperty('given')) || type.types.some((m) => typeMayHaveGiven(env, m, seen))
  if (type.flags & env.flags.instantiable) {
    if (seen.has(type)) return true
    seen.add(type)
    const base = env.checker.getBaseConstraintOfType(type)
    return !base || typeMayHaveGiven(env, base, seen)
  }
  if (type.getProperty('given')) return true
  if (env.checker.getIndexTypeOfType(type, env.ts.IndexKind.String)) return true
  return isEmptyObject(env, type)
}

const startsEntryHasThis = (env: GraphEnv, expr: TS.Node, scan: StateThisScan, depth: number): boolean => {
  if (depth > MAX_SPREAD_DEPTH || scan.budget.steps <= 0) return true
  scan.budget.steps--
  const { ts, checker, flags } = env
  const unwrapped = unwrapTransparentOrFreeze(env, unwrapAssertions(ts, expr))
  if (!unwrapped) return true
  if (isUndefined(env, unwrapped)) return false
  if (ts.isConditionalExpression(unwrapped))
    return (
      startsEntryHasThis(env, unwrapped.whenTrue, scan, depth + 1) ||
      startsEntryHasThis(env, unwrapped.whenFalse, scan, depth + 1)
    )
  if (ts.isBinaryExpression(unwrapped) && flags.logicalOps.has(unwrapped.operatorToken.kind))
    return (
      startsEntryHasThis(env, unwrapped.left, scan, depth + 1) ||
      startsEntryHasThis(env, unwrapped.right, scan, depth + 1)
    )
  if (ts.isObjectLiteralExpression(unwrapped)) return objHasThisAsTableOptions(env, unwrapped, scan, depth)
  return typeMayHaveGiven(env, checker.getTypeAtLocation(unwrapped))
    ? objHasThisAsTableOptions(env, unwrapped, scan, depth)
    : false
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
  if (key === 'listen' || key === 'run') return fnExprMayUseThis(env, val)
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
 * declared table entry) may observe `this` — or whether an unverified/mutated spread flowing into `stateCall` could
 * inject such a callback at runtime.
 */
const hasThisInStateDef = (env: GraphEnv, stateCall: TS.CallExpression, cache: SpreadCache, ctx: CheckCtx): boolean => {
  const cached = cache.stateHasThis.get(stateCall)
  if (cached !== undefined) return cached
  if (ctx.activeStates.has(stateCall)) {
    ctx.cycle.hit = true
    return false
  }
  ctx.activeStates.add(stateCall)
  const localCycle = { hit: false }
  const subCtx: CheckCtx = { checking: ctx.checking, activeStates: ctx.activeStates, cycle: localCycle }
  const scan: StateThisScan = {
    cache,
    spreadDecls: new Set(),
    seen: { def: new Set(), handlers: new Set(), states: new Set(), opts: new Set() },
    budget: { steps: MAX_SPREAD_STEPS },
  }
  let result = objHasThisAsStateDef(env, stateCall.arguments[0], scan, 0)
  if (!result) {
    for (const decl of scan.spreadDecls) {
      if (decl.initializer && isDeeplyFrozenValue(env, decl.initializer, cache)) continue
      if (ctx.checking.has(decl)) {
        localCycle.hit = true
        continue
      }
      if (!isImmutableConstSpread(env, decl, cache, subCtx)) {
        result = true
        break
      }
    }
  }
  ctx.activeStates.delete(stateCall)
  if (localCycle.hit) ctx.cycle.hit = true
  else cache.stateHasThis.set(stateCall, result)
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
  if (ctx.checking.has(decl)) {
    ctx.cycle.hit = true
    return ctx.activeStates.size > 0
      ? { states: new Set(ctx.activeStates), exported: new Set(ctx.activeStates), returnedFrom: new Set() }
      : false
  }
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
  const subCtx: CheckCtx = { checking: ctx.checking, activeStates: ctx.activeStates, cycle: localCycle }
  const owner = enclosingFunction(ts, decl)
  const root = (owner ? bodyOf(owner) : undefined) ?? decl.getSourceFile()
  const result = checkScopeRefs(env, root, symbol, owner, (node) => isSafeContainerRef(env, node, kind, cache, subCtx))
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
      return hasThisInStateDef(env, p, cache, ctx) ? false : stateCallReach(env, p)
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

const isSafeSpreadRef = (
  env: GraphEnv,
  ref: TS.Node,
  unfrozenNested: boolean,
  cache: SpreadCache,
  ctx: CheckCtx,
): StateReach | false => {
  if (unfrozenNested) return isSafeContainerRef(env, ref, 'any-slot', cache, ctx)
  const { ts } = env
  const cur = walkUpTransparent(ts, ref)
  if (isWriteTarget(env, cur)) return false
  const p = cur.parent as TS.Node | undefined
  if (!p) return false
  if (ts.isSpreadAssignment(p) && p.expression === cur) return EMPTY_REACH
  if (isObjectFreeze(env, p) && p.arguments[0] === cur) return isSafeSpreadRef(env, p, false, cache, ctx)
  if (
    ts.isVariableDeclaration(p) &&
    p.initializer === cur &&
    ts.isIdentifier(p.name) &&
    Boolean(ts.getCombinedNodeFlags(p) & ts.NodeFlags.Const) &&
    !hasOpaqueTypeAnnotation(env, p)
  )
    return isImmutableConstSpread(env, p, cache, ctx) ? EMPTY_REACH : false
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
    if (!safe || isPureTypeNode(ts, node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
    if (isDirectEvalCall(ts, node)) {
      safe = false
      return
    }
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
  ctx: CheckCtx,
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
    checkScopeRefs(env, root, symbol, owner, (node) => isSafeSpreadRef(env, node, unfrozenNested, cache, ctx)),
  )
}

const isImmutableConstSpread = (
  env: GraphEnv,
  decl: TS.VariableDeclaration,
  cache: SpreadCache,
  ctx: CheckCtx = createCheckCtx(),
): boolean => {
  const cached = cache.immutable.get(decl)
  if (cached !== undefined) return cached
  if (ctx.checking.has(decl)) {
    ctx.cycle.hit = true
    return ctx.activeStates.size > 0
  }
  ctx.checking.add(decl)
  const localCycle = { hit: false }
  const subCtx: CheckCtx = { checking: ctx.checking, activeStates: ctx.activeStates, cycle: localCycle }
  const result = computeImmutableConstSpread(env, decl, cache, subCtx)
  ctx.checking.delete(decl)
  if (localCycle.hit && (ctx.checking.size > 0 || ctx.activeStates.size > 0)) ctx.cycle.hit = true
  else cache.immutable.set(decl, result)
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
  ctx: CheckCtx,
): StateReach | false => {
  const cached = cache.safeFromDecl.get(decl)
  if (cached !== undefined) return cached
  if (ctx.checking.has(decl)) {
    ctx.cycle.hit = true
    return ctx.activeStates.size > 0
      ? { states: new Set(ctx.activeStates), exported: new Set(ctx.activeStates), returnedFrom: new Set() }
      : false
  }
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
  ctx.checking.add(decl)
  const localCycle = { hit: false }
  const subCtx: CheckCtx = { checking: ctx.checking, activeStates: ctx.activeStates, cycle: localCycle }
  const owner = enclosingFunction(ts, decl)
  const root = (owner ? bodyOf(owner) : undefined) ?? decl.getSourceFile()
  const result = checkScopeRefs(env, root, symbol, owner, (node) => isSafeFromRef(env, node, cache, subCtx))
  ctx.checking.delete(decl)
  if (localCycle.hit) ctx.cycle.hit = true
  else cache.safeFromDecl.set(decl, result)
  return result
}

const checkFromCastParent = (
  env: GraphEnv,
  castUp: TS.Node,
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
    return propName(env, cp.name) === 'from' ? isSafeContainer(env, cp.parent, 'table-options', cache, ctx) : false
  if (ts.isSpreadElement(cp) && cp.expression === castUp && ts.isArrayLiteralExpression(cp.parent)) return EMPTY_REACH
  if (isObjectFreeze(env, cp) && cp.arguments[0] === castUp) return isSafeFromRef(env, cp, cache, ctx)
  if (
    ts.isVariableDeclaration(cp) &&
    cp.initializer === castUp &&
    ts.isIdentifier(cp.name) &&
    Boolean(ts.getCombinedNodeFlags(cp) & ts.NodeFlags.Const) &&
    !hasOpaqueTypeAnnotation(env, cp)
  )
    return isSafeFromDecl(env, cp, cache, ctx)
  return undefined
}

const isSafeFromRef = (env: GraphEnv, ref: TS.Node, cache: SpreadCache, ctx: CheckCtx): StateReach | false => {
  const { ts } = env
  const cur = walkUpTransparent(ts, ref)
  if (isWriteTarget(env, cur)) return false
  const castResult = checkFromCastParent(env, walkUpAssertions(ts, cur), cache, ctx)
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
  ctx: CheckCtx,
): boolean => {
  const { ts, checker } = env
  if (!decl.initializer || !ts.isIdentifier(decl.name)) return false
  if (isDeeplyFrozenValue(env, decl.initializer, cache)) return true
  if (isExportedDecl(env, decl)) return false
  const symbol = checker.getSymbolAtLocation(decl.name)
  if (!symbol) return false
  const owner = enclosingFunction(ts, decl)
  const root = (owner ? bodyOf(owner) : undefined) ?? decl.getSourceFile()
  return Boolean(checkScopeRefs(env, root, symbol, owner, (node) => isSafeFromRef(env, node, cache, ctx)))
}

const isImmutableConstFrom = (
  env: GraphEnv,
  decl: TS.VariableDeclaration,
  cache: SpreadCache,
  ctx: CheckCtx = createCheckCtx(),
): boolean => {
  const cached = cache.immutableFrom.get(decl)
  if (cached !== undefined) return cached
  if (ctx.checking.has(decl)) {
    ctx.cycle.hit = true
    return ctx.activeStates.size > 0
  }
  ctx.checking.add(decl)
  const localCycle = { hit: false }
  const subCtx: CheckCtx = { checking: ctx.checking, activeStates: ctx.activeStates, cycle: localCycle }
  const result = computeImmutableConstFrom(env, decl, cache, subCtx)
  ctx.checking.delete(decl)
  if (localCycle.hit && (ctx.checking.size > 0 || ctx.activeStates.size > 0)) ctx.cycle.hit = true
  else cache.immutableFrom.set(decl, result)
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
  budget: { steps: number },
  seenDecls = new Set<TS.VariableDeclaration>(),
  seenFns = new Set<HelperFn>(),
): { readonly target: TS.ObjectLiteralExpression | undefined; readonly hitCycleOrLimit: boolean } => {
  if (depth > MAX_SPREAD_DEPTH || budget.steps <= 0) return { target: undefined, hitCycleOrLimit: true }
  const { ts } = env
  let cur: TS.Node | undefined = expr
  while (cur) {
    if (budget.steps <= 0) return { target: undefined, hitCycleOrLimit: true }
    budget.steps--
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
    if (ts.isCallExpression(cur)) {
      const fn = resolveHelperCallee(env, cur, cache)
      if (!fn) return { target: undefined, hitCycleOrLimit: false }
      if (seenFns.has(fn)) return { target: undefined, hitCycleOrLimit: true }
      seenFns.add(fn)
      const ret = resolvePureHelperReturn(env, fn, cache)
      if (!ret) return { target: undefined, hitCycleOrLimit: false }
      cur = ret
      continue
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
          const resolved = resolveSpreadObject(env, prop.expression, active, cache, depth + 1, budget)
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
      const resolved = resolveSpreadObject(env, prop.expression, active, cache, 1, budget)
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
