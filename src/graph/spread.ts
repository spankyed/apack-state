// Sound, cycle-safe, right-wins object-literal spread flattening for `@apackdev/state/graph`.
import type * as TS from 'typescript'
import { isExportedDecl, isNonEscapingLeafUse, isWriteTarget } from './escape.ts'
import type { TsModule } from './program.ts'
import {
  bodyOf,
  constOf,
  enclosingFunction,
  isDeclName,
  isObjectFreeze,
  isPrimitiveOnlyType,
  propName,
  resolveAlias,
  symbolOfExpr,
  type GraphEnv,
} from './types.ts'

const MAX_SPREAD_DEPTH = 32

export type SpreadCache = Map<TS.VariableDeclaration, boolean>

export type FlattenedEntry =
  | {
      readonly kind: 'prop'
      readonly name: string
      readonly node: TS.PropertyAssignment | TS.ShorthandPropertyAssignment | TS.MethodDeclaration
      readonly fromSpread: boolean
    }
  | {
      readonly kind: 'accessor'
      readonly name: string | undefined
      readonly node: TS.AccessorDeclaration
      readonly fromSpread: boolean
    }
  | {
      readonly kind: 'unread'
      readonly node: TS.ObjectLiteralElementLike
      readonly fromSpread: boolean
    }

export const isConstAssertion = (ts: TsModule, node: TS.Node): node is TS.AsExpression | TS.TypeAssertion =>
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

const hasOpaqueTypeAnnotation = (env: GraphEnv, decl: TS.VariableDeclaration): boolean => {
  if (!decl.type) return false
  return Boolean(env.checker.getTypeFromTypeNode(decl.type).flags & env.flags.opaque)
}

/**
 * Whether `init` is `Object.freeze({ ... })` whose direct property values contain no unfrozen nested object literals
 * (so shallow freezing suffices to guarantee no handler/substate inside it can be mutated even if it escapes).
 */
const isSafeFrozenLiteral = (env: GraphEnv, init: TS.Node): boolean => {
  const { ts } = env
  const unwrapped = unwrapTransparent(ts, init)
  if (!unwrapped || !isObjectFreeze(env, unwrapped)) return false
  const arg = unwrapTransparent(ts, unwrapped.arguments[0])
  if (!arg || !ts.isObjectLiteralExpression(arg)) return false
  return arg.properties.every((prop) => {
    if (!ts.isPropertyAssignment(prop)) return !ts.isSpreadAssignment(prop)
    const val = unwrapTransparent(ts, prop.initializer)
    return !val || !ts.isObjectLiteralExpression(val)
  })
}

const isNamespaceSafeInFile = (env: GraphEnv, sf: TS.SourceFile, declFile: TS.SourceFile): boolean => {
  const { ts, checker } = env
  const nsSymbols = new Set<TS.Symbol>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause?.namedBindings) continue
    if (!ts.isNamespaceImport(stmt.importClause.namedBindings)) continue
    const modSym = checker.getSymbolAtLocation(stmt.moduleSpecifier)
    if (modSym?.valueDeclaration !== declFile && !modSym?.declarations?.includes(declFile)) continue
    const nsSym = checker.getSymbolAtLocation(stmt.importClause.namedBindings.name)
    if (nsSym) nsSymbols.add(nsSym)
  }
  if (!nsSymbols.size) return true
  let safe = true
  const walk = (node: TS.Node): void => {
    if (!safe || ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
    if (ts.isIdentifier(node) && !isDeclName(ts, node)) {
      const sym = symbolOfExpr(env, node)
      if (sym && nsSymbols.has(sym)) {
        const p = node.parent as TS.Node | undefined
        if (p && ts.isNamespaceImport(p)) return
        let cur: TS.Node = node
        while (cur.parent && ts.isParenthesizedExpression(cur.parent)) cur = cur.parent
        const up = cur.parent as TS.Node | undefined
        if (!up || !ts.isPropertyAccessExpression(up) || up.expression !== cur) safe = false
        return
      }
    }
    ts.forEachChild(node, walk)
  }
  walk(sf)
  return safe
}

const isSafePropertyRead = (
  env: GraphEnv,
  propAccess: TS.PropertyAccessExpression | TS.ElementAccessExpression,
): boolean => {
  const { ts, checker } = env
  if (isWriteTarget(env, propAccess)) return false
  const gp = propAccess.parent as TS.Node | undefined
  if (
    gp &&
    ((ts.isCallExpression(gp) && gp.expression === propAccess) ||
      (ts.isNewExpression(gp) && gp.expression === propAccess) ||
      (ts.isTaggedTemplateExpression(gp) && gp.tag === propAccess))
  )
    return false
  return isPrimitiveOnlyType(env, checker.getTypeAtLocation(propAccess)) || isNonEscapingLeafUse(env, propAccess)
}

const hasNestedObjectLiteral = (env: GraphEnv, decl: TS.VariableDeclaration, seen = new Set<TS.Node>()): boolean => {
  if (seen.has(decl)) return true
  seen.add(decl)
  const { ts } = env
  const init = decl.initializer ? unwrapTransparent(ts, decl.initializer) : undefined
  const obj = init && isObjectFreeze(env, init) ? unwrapTransparent(ts, init.arguments[0]) : init
  if (!obj) return false
  if (ts.isObjectLiteralExpression(obj)) {
    return obj.properties.some((prop) => {
      if (ts.isSpreadAssignment(prop)) {
        const sub = unwrapTransparent(ts, prop.expression)
        const subDecl = sub ? constOf(env, sub) : undefined
        return subDecl ? hasNestedObjectLiteral(env, subDecl, seen) : true
      }
      if (!ts.isPropertyAssignment(prop)) return false
      const val = unwrapTransparent(ts, prop.initializer)
      return Boolean(val && ts.isObjectLiteralExpression(val))
    })
  }
  const nextDecl = constOf(env, obj)
  return nextDecl ? hasNestedObjectLiteral(env, nextDecl, seen) : false
}

/**
 * When a spread source contains nested object literals (e.g. `on: { ... }`), shallow spreading into another
 * object shares those nested references. Ensure the target object literal itself does not escape or mutate them.
 */
const isSafeSpreadContainer = (
  env: GraphEnv,
  obj: TS.Node,
  cache: SpreadCache,
  checking: Set<TS.VariableDeclaration>,
): boolean => {
  const { ts, checker } = env
  let cur: TS.Node = obj
  while (cur.parent) {
    const p = cur.parent
    if (ts.isParenthesizedExpression(p) || ts.isSatisfiesExpression(p) || isConstAssertion(ts, p)) {
      cur = p
      continue
    }
    break
  }
  const p = cur.parent as TS.Node | undefined
  if (!p) return false
  if (ts.isPropertyAssignment(p) && p.initializer === cur && ts.isObjectLiteralExpression(p.parent))
    return isSafeSpreadContainer(env, p.parent, cache, checking)
  if (ts.isSpreadAssignment(p) && p.expression === cur && ts.isObjectLiteralExpression(p.parent))
    return isSafeSpreadContainer(env, p.parent, cache, checking)
  if (
    ts.isVariableDeclaration(p) &&
    p.initializer === cur &&
    ts.isIdentifier(p.name) &&
    Boolean(ts.getCombinedNodeFlags(p) & ts.NodeFlags.Const) &&
    !hasOpaqueTypeAnnotation(env, p)
  )
    return isImmutableConstSpread(env, p, cache, checking)
  if (ts.isCallExpression(p)) {
    if (isObjectFreeze(env, p) && p.arguments[0] === cur) return isSafeSpreadContainer(env, p, cache, checking)
    return checker.getTypeAtLocation(p).symbol?.name === 'State'
  }
  return false
}

const isSafeSpreadRef = (
  env: GraphEnv,
  ref: TS.Node,
  nestedObjects: boolean,
  cache: SpreadCache,
  checking: Set<TS.VariableDeclaration>,
): boolean => {
  const { ts, flags } = env
  let cur: TS.Node = ref
  while (cur.parent) {
    const p = cur.parent
    if (ts.isParenthesizedExpression(p) || ts.isSatisfiesExpression(p) || isConstAssertion(ts, p)) {
      cur = p
      continue
    }
    break
  }
  if (isWriteTarget(env, cur)) return false
  const p = cur.parent as TS.Node | undefined
  if (!p) return false
  if (ts.isSpreadAssignment(p) && p.expression === cur)
    return !nestedObjects || isSafeSpreadContainer(env, p.parent, cache, checking)
  if (isObjectFreeze(env, p) && p.arguments[0] === cur) return isSafeSpreadRef(env, p, nestedObjects, cache, checking)
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) return true
  if (
    ts.isVariableDeclaration(p) &&
    p.initializer === cur &&
    ts.isIdentifier(p.name) &&
    Boolean(ts.getCombinedNodeFlags(p) & ts.NodeFlags.Const) &&
    !hasOpaqueTypeAnnotation(env, p)
  )
    return isImmutableConstSpread(env, p, cache, checking)
  if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === cur)
    return isSafePropertyRead(env, p)
  return Boolean(
    ts.isVoidExpression(p) ||
    ts.isTypeOfExpression(p) ||
    (ts.isBinaryExpression(p) && flags.safeCompareOps.has(p.operatorToken.kind)),
  )
}

const checkScopeRefs = (
  env: GraphEnv,
  root: TS.Node,
  symbol: TS.Symbol,
  nestedObjects: boolean,
  cache: SpreadCache,
  checking: Set<TS.VariableDeclaration>,
): { safe: boolean; reexported: boolean } => {
  const { ts, checker } = env
  let safe = true
  let reexported = false
  const walk = (node: TS.Node): void => {
    if (!safe || ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
    if (ts.isPropertyAccessExpression(node) && resolveAlias(env, checker.getSymbolAtLocation(node)) === symbol) {
      if (!isSafeSpreadRef(env, node, nestedObjects, cache, checking)) safe = false
      return
    }
    if (ts.isIdentifier(node) && !isDeclName(ts, node) && resolveAlias(env, symbolOfExpr(env, node)) === symbol) {
      if (node.parent && ts.isExportSpecifier(node.parent)) reexported = true
      if (!isSafeSpreadRef(env, node, nestedObjects, cache, checking)) safe = false
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  return { safe, reexported }
}

const isImmutableConstSpread = (
  env: GraphEnv,
  decl: TS.VariableDeclaration,
  cache: SpreadCache,
  checking = new Set<TS.VariableDeclaration>(),
): boolean => {
  const cached = cache.get(decl)
  if (cached !== undefined) return cached
  if (checking.has(decl)) return false
  checking.add(decl)
  const result = computeImmutableConstSpread(env, decl, cache, checking)
  checking.delete(decl)
  cache.set(decl, result)
  return result
}

const computeImmutableConstSpread = (
  env: GraphEnv,
  decl: TS.VariableDeclaration,
  cache: SpreadCache,
  checking: Set<TS.VariableDeclaration>,
): boolean => {
  const { ts, checker, program } = env
  if (!decl.initializer || !ts.isIdentifier(decl.name)) return false
  if (isSafeFrozenLiteral(env, decl.initializer)) return true
  const symbol = checker.getSymbolAtLocation(decl.name)
  if (!symbol) return false
  const nestedObjects = hasNestedObjectLiteral(env, decl)
  const owner = enclosingFunction(ts, decl)
  if (owner) {
    const root = bodyOf(owner) ?? owner
    return checkScopeRefs(env, root, symbol, nestedObjects, cache, checking).safe
  }
  const declFile = decl.getSourceFile()
  const ownCheck = checkScopeRefs(env, declFile, symbol, nestedObjects, cache, checking)
  if (!ownCheck.safe) return false
  if (!isExportedDecl(env, decl) && !ownCheck.reexported) return true
  for (const sf of program.getSourceFiles()) {
    if (sf === declFile || sf.isDeclarationFile) continue
    if (!isNamespaceSafeInFile(env, sf, declFile)) return false
    if (!checkScopeRefs(env, sf, symbol, nestedObjects, cache, checking).safe) return false
  }
  return true
}

const resolveSpreadObject = (
  env: GraphEnv,
  expr: TS.Node,
  seenObjects: ReadonlySet<TS.ObjectLiteralExpression>,
  cache: SpreadCache,
  depth: number,
  seenDecls = new Set<TS.VariableDeclaration>(),
): TS.ObjectLiteralExpression | undefined => {
  if (depth > MAX_SPREAD_DEPTH) return undefined
  const { ts } = env
  let cur: TS.Node | undefined = expr
  while (cur) {
    cur = unwrapTransparent(ts, cur)
    if (!cur) return undefined
    if (isObjectFreeze(env, cur)) {
      cur = cur.arguments[0]
      continue
    }
    if (ts.isObjectLiteralExpression(cur)) return seenObjects.has(cur) ? undefined : cur
    const decl = constOf(env, cur)
    if (!decl?.initializer || seenDecls.has(decl) || hasOpaqueTypeAnnotation(env, decl)) return undefined
    if (!isImmutableConstSpread(env, decl, cache)) return undefined
    seenDecls.add(decl)
    cur = decl.initializer
  }
  return undefined
}

/**
 * Flattens an object literal's properties with right-wins precedence, recursively expanding sound, unmutated
 * `const` object-literal spreads (including parens, `satisfies`, `as const`, `Object.freeze(...)`, and `const` chains).
 */
export const flattenObjectLiteral = (
  env: GraphEnv,
  obj: TS.ObjectLiteralExpression,
  cache: SpreadCache,
): readonly FlattenedEntry[] => {
  const { ts } = env
  const raw: FlattenedEntry[] = []
  const seen = new Set<TS.ObjectLiteralExpression>([obj])

  const collect = (current: TS.ObjectLiteralExpression, fromSpread: boolean, depth: number): void => {
    for (const prop of current.properties) {
      if (ts.isSpreadAssignment(prop)) {
        const target = resolveSpreadObject(env, prop.expression, seen, cache, depth + 1)
        if (!target) {
          raw.push({ kind: 'unread', node: prop, fromSpread })
          continue
        }
        seen.add(target)
        try {
          collect(target, true, depth + 1)
        } finally {
          seen.delete(target)
        }
        continue
      }
      if (ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) {
        raw.push({ kind: 'accessor', name: propName(env, prop.name), node: prop, fromSpread })
        continue
      }
      if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) {
        // Non-computed `__proto__` in a spread source sets the source's prototype, not an own enumerable property.
        if (
          fromSpread &&
          ts.isPropertyAssignment(prop) &&
          !ts.isComputedPropertyName(prop.name) &&
          propName(env, prop.name) === '__proto__'
        )
          continue
        const name = propName(env, prop.name)
        if (name === undefined) raw.push({ kind: 'unread', node: prop, fromSpread })
        else raw.push({ kind: 'prop', name, node: prop, fromSpread })
        continue
      }
      raw.push({ kind: 'unread', node: prop, fromSpread })
    }
  }

  collect(obj, false, 0)

  const lastIndexByName = new Map<string, number>()
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]!
    if (item.kind === 'prop') lastIndexByName.set(item.name, i)
    else if (item.kind === 'accessor' && item.name !== undefined) lastIndexByName.set(item.name, i)
  }
  return raw.filter((item, i) => item.kind !== 'prop' || lastIndexByName.get(item.name) === i)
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
