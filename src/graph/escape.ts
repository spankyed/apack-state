// Sound locality, mutability, escape, and property-access analysis for `@apackdev/state/graph`.
import type * as TS from 'typescript'
import type { TsModule } from './program.ts'
import {
  bodyOf,
  constOf,
  enclosingFunction,
  isDeclName,
  isDirectEvalCall,
  isPrimitiveOnlyType,
  isPureTypeNode,
  isTsSymbol,
  propName,
  resolveAlias,
  staticElementKey,
  staticPropName,
  symbolOfExpr,
  unwrapAssertions,
  unwrapConst,
  unwrapParens,
  type GraphEnv,
} from './types.ts'

export type ThisOwnerNode =
  | TS.FunctionDeclaration
  | TS.FunctionExpression
  | TS.MethodDeclaration
  | TS.GetAccessorDeclaration
  | TS.SetAccessorDeclaration
  | TS.ConstructorDeclaration
  | TS.PropertyDeclaration

export type AccessRoot = {
  readonly symbol: TS.Symbol | TS.Node
  readonly decl: TS.Node
  readonly segs: Array<string | undefined>
  readonly ownerFn?: ThisOwnerNode
}

export const isMutableDecl = (env: GraphEnv, decl: TS.Node): boolean => {
  const { ts } = env
  if (ts.isParameter(decl)) return true
  if (ts.isVariableDeclaration(decl)) return !(ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const)
  if (!ts.isBindingElement(decl)) return false
  let cur: TS.Node | undefined = decl.parent
  while (cur && (ts.isObjectBindingPattern(cur) || ts.isArrayBindingPattern(cur) || ts.isBindingElement(cur)))
    cur = cur.parent
  return Boolean(
    cur &&
    (ts.isParameter(cur) || (ts.isVariableDeclaration(cur) && !(ts.getCombinedNodeFlags(cur) & ts.NodeFlags.Const))),
  )
}

/** Whether a destructuring assignment target writes to `symbol` (ignoring default-value RHS and computed property keys). */
const targetWritesSymbol = (env: GraphEnv, pat: TS.Node | undefined, symbol: TS.Symbol): boolean => {
  const { ts, checker } = env
  const cur = unwrapParens(ts, pat)
  if (!cur) return false
  if (ts.isIdentifier(cur)) return checker.getSymbolAtLocation(cur) === symbol
  if (ts.isShorthandPropertyAssignment(cur)) return checker.getShorthandAssignmentValueSymbol(cur) === symbol
  if (ts.isPropertyAssignment(cur)) return targetWritesSymbol(env, cur.initializer, symbol)
  if (ts.isBinaryExpression(cur)) return targetWritesSymbol(env, cur.left, symbol)
  if (ts.isSpreadAssignment(cur) || ts.isSpreadElement(cur)) return targetWritesSymbol(env, cur.expression, symbol)
  if (ts.isObjectLiteralExpression(cur)) return cur.properties.some((p) => targetWritesSymbol(env, p, symbol))
  if (ts.isArrayLiteralExpression(cur)) return cur.elements.some((e) => targetWritesSymbol(env, e, symbol))
  return false
}

export const isAmbientDecl = (env: GraphEnv, decl: TS.Node): boolean => {
  const { ts } = env
  if (decl.getSourceFile()?.isDeclarationFile) return true
  for (let cur: TS.Node | undefined = decl; cur; cur = cur.parent as TS.Node | undefined) {
    if (ts.canHaveModifiers(cur) && ts.getModifiers(cur)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword))
      return true
  }
  return false
}

/**
 * Whether code outside `decl`'s own file can reach it by name: it is exported, or it is written in a script (a file
 * with no `import` or `export`) outside a function, where its name is the realm's, which every other script and module
 * in it, and an indirect `eval`, can use. One a script writes in a block or a namespace is the block's own, and
 * counting it too only says less of it: nothing outside the script reaches it.
 */
export const isExportedDecl = (env: GraphEnv, decl: TS.Node): boolean => {
  const { ts } = env
  if (enclosingFunction(ts, decl)) return false
  for (let cur: TS.Node | undefined = decl; cur && !ts.isSourceFile(cur); cur = cur.parent as TS.Node | undefined) {
    if (cur !== decl && (ts.isFunctionLike(cur) || ts.isClassStaticBlockDeclaration(cur))) break
    if (ts.canHaveModifiers(cur) && ts.getModifiers(cur)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
      return true
  }
  return !ts.isExternalModule(decl.getSourceFile())
}

export const hasCallOrAwait = (env: GraphEnv, scope: TS.Node | undefined): boolean => {
  const { ts } = env
  let found = false
  const walk = (node: TS.Node): void => {
    if (found || ts.isFunctionLike(node) || isPureTypeNode(ts, node)) return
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
  const body = bodyOf(scope)
  if (body) ts.forEachChild(body, walk)
  return found
}

const scopeRoot = (scope: TS.Node | undefined): TS.Node | undefined => bodyOf(scope) ?? scope

/**
 * Collects a local mutable binding's initializer and every assignment to it inside `scope` (descending into closures,
 * destructuring, and `for..of`/`for..in`). A write whose value it cannot read makes it `opaque`, and one the compiler
 * did not check against the binding's type, a direct `eval` (which may write any binding it can see), also `unchecked`.
 */
export const localAssignments = (
  env: GraphEnv,
  symbol: TS.Symbol,
  decl: TS.Node,
  scope: TS.Node | undefined,
): { values: TS.Expression[]; opaque: boolean; unchecked: boolean } => {
  const { ts, checker, flags } = env
  const values: TS.Expression[] = []
  let opaque = false
  let unchecked = false
  if ((ts.isVariableDeclaration(decl) || ts.isParameter(decl) || ts.isBindingElement(decl)) && decl.initializer)
    values.push(decl.initializer)
  const walk = (node: TS.Node): void => {
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind
      if (flags.assignOps.has(op)) {
        const lhs = unwrapParens(ts, node.left)
        if (lhs && ts.isIdentifier(lhs) && checker.getSymbolAtLocation(lhs) === symbol) values.push(node.right)
        else if (
          lhs &&
          (ts.isObjectLiteralExpression(lhs) || ts.isArrayLiteralExpression(lhs)) &&
          targetWritesSymbol(env, lhs, symbol)
        )
          opaque = true
      } else if (
        op >= ts.SyntaxKind.FirstCompoundAssignment &&
        op <= ts.SyntaxKind.LastCompoundAssignment &&
        targetWritesSymbol(env, node.left, symbol)
      ) {
        opaque = true
      }
    } else if (
      ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
        targetWritesSymbol(env, node.operand, symbol)) ||
      ((ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
        !ts.isVariableDeclarationList(node.initializer) &&
        targetWritesSymbol(env, node.initializer, symbol))
    ) {
      opaque = true
    } else if (isDirectEvalCall(ts, node)) {
      opaque = true
      unchecked = true
    }
    ts.forEachChild(node, walk)
  }
  const root = scopeRoot(scope)
  if (root) walk(root)
  return { values, opaque, unchecked }
}

const isStaticMember = (env: GraphEnv, node: TS.Node): boolean =>
  Boolean(
    env.ts.canHaveModifiers(node) && env.ts.getModifiers(node)?.some((m) => m.kind === env.ts.SyntaxKind.StaticKeyword),
  )

const thisOwner = (env: GraphEnv, node: TS.Node): ThisOwnerNode | undefined => {
  const { ts } = env
  let cur = node.parent as TS.Node | undefined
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
    cur = cur.parent as TS.Node | undefined
  }
  return undefined
}

const thisAnchor = (env: GraphEnv, ownerFn: ThisOwnerNode): TS.Node => {
  const { ts } = env
  return (ts.isMethodDeclaration(ownerFn) ||
    ts.isGetAccessorDeclaration(ownerFn) ||
    ts.isSetAccessorDeclaration(ownerFn) ||
    ts.isConstructorDeclaration(ownerFn) ||
    ts.isPropertyDeclaration(ownerFn)) &&
    (ts.isObjectLiteralExpression(ownerFn.parent) || ts.isClassLike(ownerFn.parent))
    ? ownerFn.parent
    : ownerFn
}

export const thisRootType = (env: GraphEnv, ownerFn: ThisOwnerNode, decl: TS.Node, root: TS.Node): TS.Type => {
  const { ts, checker } = env
  const thisParam = ts.isPropertyDeclaration(ownerFn) ? undefined : ownerFn.parameters[0]
  if (thisParam && ts.isIdentifier(thisParam.name) && thisParam.name.text === 'this')
    return checker.getTypeAtLocation(thisParam)
  if (ts.isClassLike(decl)) {
    const sym = decl.name
      ? checker.getSymbolAtLocation(decl.name)
      : (decl as TS.ClassLikeDeclaration & { symbol?: TS.Symbol }).symbol
    if (sym) {
      return isStaticMember(env, ownerFn)
        ? checker.getTypeOfSymbolAtLocation(sym, decl)
        : checker.getDeclaredTypeOfSymbol(sym)
    }
    return checker.getTypeAtLocation(decl)
  }
  if (ts.isObjectLiteralExpression(decl)) {
    let holder = decl.parent as TS.Node | undefined
    while (holder && (ts.isParenthesizedExpression(holder) || ts.isSatisfiesExpression(holder)))
      holder = holder.parent as TS.Node | undefined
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

export const extractAccessSegments = (
  env: GraphEnv,
  node: TS.Node,
): { root: TS.Node | undefined; segs: Array<string | undefined> } => {
  const { ts } = env
  const segs: Array<string | undefined> = []
  let cur = unwrapAssertions(ts, node)
  while (cur) {
    if (ts.isPropertyAccessExpression(cur)) {
      segs.push(cur.name.text)
      cur = unwrapAssertions(ts, cur.expression)
    } else if (ts.isElementAccessExpression(cur)) {
      segs.push(staticElementKey(env, cur.argumentExpression))
      cur = unwrapAssertions(ts, cur.expression)
    } else break
  }
  return { root: cur, segs: segs.reverse() }
}

export const resolveAccessRoot = (
  env: GraphEnv,
  root: TS.Node | undefined,
  segs: Array<string | undefined>,
): AccessRoot | undefined => {
  const { ts, checker } = env
  if (!root) return undefined
  if (root.kind === ts.SyntaxKind.ThisKeyword) {
    const ownerFn = thisOwner(env, root)
    if (!ownerFn) return undefined
    const anchor = thisAnchor(env, ownerFn)
    return { symbol: anchor, decl: anchor, segs, ownerFn }
  }
  if (!ts.isIdentifier(root)) return undefined
  let symbol = resolveAlias(env, symbolOfExpr(env, root))
  if (!symbol) return undefined
  let decl: TS.Node | undefined = symbol.valueDeclaration ?? symbol.declarations?.[0]
  let offset = 0
  while (
    offset < segs.length &&
    segs[offset] !== undefined &&
    (symbol.flags & ts.SymbolFlags.ValueModule || (decl && ts.isSourceFile(decl)))
  ) {
    const exported = checker.getExportsOfModule(symbol).find((e) => e.name === segs[offset])
    if (!exported) break
    const nextSym = resolveAlias(env, exported)
    const nextDecl = nextSym?.valueDeclaration ?? nextSym?.declarations?.[0]
    if (!nextSym || !nextDecl) break
    symbol = nextSym
    decl = nextDecl
    offset++
  }
  if (!decl) return undefined
  return { symbol, decl, segs: segs.slice(offset) }
}

const stepLiteralProp = (env: GraphEnv, expr: TS.Node, prop: string): TS.Node[] => {
  const { ts } = env
  const cur = unwrapAssertions(ts, unwrapConst(env, expr))
  if (!cur) return []
  if (ts.isConditionalExpression(cur)) {
    const a = stepLiteralProp(env, cur.whenTrue, prop)
    const b = stepLiteralProp(env, cur.whenFalse, prop)
    return a.length && b.length ? [...a, ...b] : []
  }
  if (ts.isObjectLiteralExpression(cur)) {
    if (prop === '__proto__') return []
    let found: TS.Node | undefined
    let overridden = false
    for (const p of cur.properties) {
      if (ts.isSpreadAssignment(p)) {
        overridden = true
      } else if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
        const name = staticPropName(env, p.name)
        if (name === undefined) overridden = true
        else if (name === prop) {
          found = ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer
          overridden = false
        }
      } else {
        const name = p.name ? staticPropName(env, p.name) : undefined
        if (name === undefined || name === prop) overridden = true
      }
    }
    return found && !overridden ? [found] : []
  }
  if (ts.isArrayLiteralExpression(cur) && /^\d+$/.test(prop)) {
    const idx = Number(prop)
    if (cur.elements.slice(0, idx + 1).some((e) => ts.isSpreadElement(e))) return []
    const elem = cur.elements[idx]
    return elem && !ts.isOmittedExpression(elem) ? [elem] : []
  }
  return []
}

export const literalPropsAt = (env: GraphEnv, expr: TS.Node, props: readonly string[]): TS.Node[] => {
  let current: TS.Node[] = [expr]
  for (const prop of props) {
    const next: TS.Node[] = []
    for (const item of current) {
      const stepped = stepLiteralProp(env, item, prop)
      if (!stepped.length) return []
      next.push(...stepped)
    }
    current = next
  }
  return current
}

export type DynamicKeyInfo = {
  readonly keys: ReadonlySet<string>
  readonly isArray: boolean
}

type PropStepResult = {
  readonly nodes: TS.Node[]
  readonly complete: boolean
  readonly opaque: boolean
  readonly keys?: ReadonlySet<string>
  readonly isArray?: boolean
}

/**
 * Whether a spread is of a value that is what its type says, so that what an object it is spread into holds under a
 * name the spread may give is what the object's type says. Without it, no spread is.
 */
export type SpreadExact = (spread: TS.Expression) => boolean

const objectLiteralPropAny = (
  env: GraphEnv,
  cur: TS.ObjectLiteralExpression,
  prop: string | undefined,
  spreadExact: SpreadExact | undefined,
): PropStepResult => {
  const { ts } = env
  if (prop !== undefined) {
    if (prop === '__proto__') return { nodes: [], complete: false, opaque: true }
    let found: TS.Node | undefined
    let complete = true
    let opaque = false
    for (const p of cur.properties) {
      if (ts.isSpreadAssignment(p)) {
        complete = false
        if (!spreadExact?.(p.expression)) opaque = true
      } else if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
        const name = staticPropName(env, p.name)
        if (name === undefined) {
          complete = false
          opaque = true
        } else if (name === prop) {
          found = ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer
          complete = true
          opaque = false
        }
      } else {
        const name = p.name ? staticPropName(env, p.name) : undefined
        if (name === undefined || name === prop) {
          complete = false
          opaque = true
        }
      }
    }
    return found ? { nodes: [found], complete, opaque } : { nodes: [], complete: false, opaque }
  }
  const nodes: TS.Node[] = []
  const keys = new Set<string>()
  let spread = false
  for (const p of cur.properties) {
    if (ts.isSpreadAssignment(p) && spreadExact?.(p.expression)) {
      spread = true
      continue
    }
    if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p))
      return { nodes: [], complete: false, opaque: true }
    const name = staticPropName(env, p.name)
    if (name === undefined || name === '__proto__') return { nodes: [], complete: false, opaque: true }
    keys.add(name)
    nodes.push(ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer)
  }
  // What a spread gives is not written here, nor under what names: only the object's type says.
  if (spread) return { nodes, complete: false, opaque: false }
  return { nodes, complete: true, opaque: false, keys, isArray: false }
}

const stepLiteralPropAny = (
  env: GraphEnv,
  expr: TS.Node,
  prop: string | undefined,
  spreadExact: SpreadExact | undefined,
): PropStepResult => {
  const { ts } = env
  const cur = unwrapAssertions(ts, expr)
  if (!cur) return { nodes: [], complete: false, opaque: false }
  if (ts.isConditionalExpression(cur)) {
    const a = stepLiteralPropAny(env, cur.whenTrue, prop, spreadExact)
    const b = stepLiteralPropAny(env, cur.whenFalse, prop, spreadExact)
    const keys = a.keys && b.keys ? new Set([...a.keys].filter((k) => b.keys!.has(k))) : undefined
    return {
      nodes: [...a.nodes, ...b.nodes],
      complete: a.complete && b.complete,
      opaque: a.opaque || b.opaque,
      keys,
      isArray: Boolean(a.isArray || b.isArray),
    }
  }
  if (ts.isObjectLiteralExpression(cur)) return objectLiteralPropAny(env, cur, prop, spreadExact)
  if (ts.isArrayLiteralExpression(cur)) {
    if (cur.elements.some((e) => ts.isSpreadElement(e))) return { nodes: [], complete: false, opaque: true }
    if (prop !== undefined) {
      if (!/^\d+$/.test(prop)) return { nodes: [], complete: false, opaque: false }
      const idx = Number(prop)
      const elem = cur.elements[idx]
      return elem && !ts.isOmittedExpression(elem)
        ? { nodes: [elem], complete: true, opaque: false }
        : { nodes: [], complete: false, opaque: false }
    }
    const nodes: TS.Node[] = []
    const keys = new Set<string>()
    for (let i = 0; i < cur.elements.length; i++) {
      const elem = cur.elements[i]!
      if (ts.isOmittedExpression(elem)) return { nodes: [], complete: false, opaque: false }
      keys.add(String(i))
      nodes.push(elem)
    }
    return { nodes, complete: true, opaque: false, keys, isArray: true }
  }
  return { nodes: [], complete: false, opaque: false }
}

/**
 * Walks literal object/array properties along `props`, supporting `undefined` wildcard segments for dynamic lookups. A
 * spread on the way is `opaque` unless `spreadExact` says it is of a value that is what its type says.
 */
export const literalPropsAtAny = (
  env: GraphEnv,
  expr: TS.Node,
  props: readonly (string | undefined)[],
  spreadExact?: SpreadExact,
): {
  readonly nodes: TS.Node[]
  readonly complete: boolean
  readonly opaque: boolean
  readonly dynamicKeys: Array<DynamicKeyInfo | undefined>
} => {
  let current: TS.Node[] = [expr]
  let complete = true
  let opaque = false
  const dynamicKeys: Array<DynamicKeyInfo | undefined> = []
  for (const prop of props) {
    const next: TS.Node[] = []
    let keys: Set<string> | undefined
    let isArray = false
    let hasMissingKeys = false
    for (const item of current) {
      const step = stepLiteralPropAny(env, item, prop, spreadExact)
      if (!step.complete) complete = false
      if (step.opaque) opaque = true
      next.push(...step.nodes)
      if (prop === undefined) {
        if (step.isArray) isArray = true
        if (!step.keys) {
          hasMissingKeys = true
          keys = undefined
        } else if (!hasMissingKeys) {
          keys = keys === undefined ? new Set(step.keys) : new Set([...keys].filter((k) => step.keys!.has(k)))
        }
      }
    }
    dynamicKeys.push(prop === undefined && keys ? { keys, isArray } : undefined)
    current = next
    if (!current.length) break
  }
  return { nodes: current, complete, opaque, dynamicKeys }
}

export const isFreshPrimitive = (env: GraphEnv, node: TS.Node): boolean => {
  const { ts } = env
  return (
    ts.isStringLiteralLike(node) ||
    ts.isNumericLiteral(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(node) && node.text === 'undefined' && !symbolOfExpr(env, node)?.valueDeclaration)
  )
}

const isPlainFreshObject = (env: GraphEnv, node: TS.ObjectLiteralExpression): boolean =>
  node.properties.every((p) => {
    if (!env.ts.isPropertyAssignment(p) && !env.ts.isShorthandPropertyAssignment(p)) return false
    const name = staticPropName(env, p.name)
    return name !== undefined && name !== '__proto__'
  })

const lastNamedProp = (
  env: GraphEnv,
  obj: TS.ObjectLiteralExpression,
  target: string,
): TS.PropertyAssignment | TS.ShorthandPropertyAssignment | undefined => {
  let match: TS.PropertyAssignment | TS.ShorthandPropertyAssignment | undefined
  for (const p of obj.properties) {
    if (
      (env.ts.isPropertyAssignment(p) || env.ts.isShorthandPropertyAssignment(p)) &&
      staticPropName(env, p.name) === target
    )
      match = p
  }
  return match
}

/** Whether `expr` freshly allocates every container and leaf along `remainingProps` (no alias, spread, accessor, method, or `__proto__`). */
export const isFreshContainer = (
  env: GraphEnv,
  expr: TS.Node,
  remainingProps: readonly (string | undefined)[],
): boolean => {
  const { ts } = env
  const cur = unwrapAssertions(ts, expr)
  if (!cur) return false
  if (ts.isConditionalExpression(cur))
    return isFreshContainer(env, cur.whenTrue, remainingProps) && isFreshContainer(env, cur.whenFalse, remainingProps)
  if (!remainingProps.length) {
    if (isFreshPrimitive(env, cur)) return true
    if (ts.isArrayLiteralExpression(cur)) return !cur.elements.some((e) => ts.isSpreadElement(e))
    if (!ts.isObjectLiteralExpression(cur) || !isPlainFreshObject(env, cur)) return false
    const nextProp = lastNamedProp(env, cur, 'next')
    if (!nextProp) return true
    const nextVal = ts.isShorthandPropertyAssignment(nextProp) ? nextProp.name : nextProp.initializer
    return isFreshContainer(env, nextVal, [])
  }
  const head = remainingProps[0]
  if (head === undefined) return false
  if (ts.isObjectLiteralExpression(cur)) {
    if (!isPlainFreshObject(env, cur)) return false
    const match = lastNamedProp(env, cur, head)
    if (!match) return false
    const val = ts.isShorthandPropertyAssignment(match) ? match.name : match.initializer
    return isFreshContainer(env, val, remainingProps.slice(1))
  }
  if (ts.isArrayLiteralExpression(cur)) {
    if (!/^\d+$/.test(head)) return false
    const idx = Number(head)
    if (cur.elements.some((e) => ts.isSpreadElement(e))) return false
    const elem = cur.elements[idx]
    return Boolean(elem && !ts.isOmittedExpression(elem) && isFreshContainer(env, elem, remainingProps.slice(1)))
  }
  return false
}

/** Whether `node` is directly written to (assignment, unary update, `delete`, `for..of`/`for..in`, or destructuring LHS). */
export const isWriteTarget = (env: GraphEnv, node: TS.Node): boolean => {
  const { ts } = env
  let cur: TS.Node = node
  while (cur.parent) {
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
      ts.isAsExpression(p) ||
      ts.isTypeAssertionExpression(p) ||
      ts.isSatisfiesExpression(p) ||
      (ts.isPropertyAssignment(p) && p.initializer === cur) ||
      (ts.isShorthandPropertyAssignment(p) && p.name === cur) ||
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

const isNonEscapingLeafUse = (env: GraphEnv, start: TS.Node): boolean => {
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
      if (flags.safeCompareOps.has(op)) return true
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

const isSafeLocalRef = (
  env: GraphEnv,
  ref: TS.Node,
  owner: TS.Node | undefined,
  props: readonly (string | undefined)[],
): boolean => {
  const { ts, checker } = env
  if (owner && enclosingFunction(ts, ref) !== owner) return false
  let cur: TS.Node = ref
  let depth = 0
  let matchedPrefix = true
  while (cur.parent) {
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
      const seg = staticElementKey(env, p.argumentExpression)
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
  if (isWriteTarget(env, cur)) return false
  const p = cur.parent as TS.Node | undefined
  if (
    p &&
    ((ts.isCallExpression(p) && p.expression === cur) ||
      (ts.isNewExpression(p) && p.expression === cur) ||
      (ts.isTaggedTemplateExpression(p) && p.tag === cur))
  )
    return false
  if (matchedPrefix && depth === props.length) return isNonEscapingLeafUse(env, cur)
  if (matchedPrefix && depth > props.length)
    return isPrimitiveOnlyType(env, checker.getTypeAtLocation(cur)) || isNonEscapingLeafUse(env, cur)
  return true
}

/** Whether `scope` contains a direct `eval(...)` call, which may read or mutate any binding or object visible there. */
export const hasDirectEval = (env: GraphEnv, scope: TS.Node | undefined): boolean => {
  const { ts } = env
  const root = scopeRoot(scope)
  if (!root) return false
  let found = false
  const walk = (node: TS.Node): void => {
    if (found || isPureTypeNode(ts, node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
    if (isDirectEvalCall(ts, node)) {
      found = true
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  return found
}

const isTailReturnedArg = (env: GraphEnv, start: TS.Node): boolean => {
  const { ts } = env
  let cur: TS.Node = start
  while (cur.parent) {
    const p = cur.parent
    if (
      ts.isParenthesizedExpression(p) ||
      ts.isSatisfiesExpression(p) ||
      (ts.isPropertyAccessExpression(p) && p.expression === cur) ||
      (ts.isElementAccessExpression(p) && p.expression === cur)
    ) {
      cur = p
      continue
    }
    if (!ts.isCallExpression(p) || !p.arguments.includes(cur as TS.Expression)) return false
    cur = p
    break
  }
  while (cur.parent) {
    const p = cur.parent
    if (
      ts.isParenthesizedExpression(p) ||
      ts.isSatisfiesExpression(p) ||
      ts.isAsExpression(p) ||
      ts.isTypeAssertionExpression(p) ||
      ts.isNonNullExpression(p) ||
      ts.isAwaitExpression(p)
    ) {
      cur = p
      continue
    }
    if (ts.isConditionalExpression(p) && (p.whenTrue === cur || p.whenFalse === cur)) {
      cur = p
      continue
    }
    return (ts.isReturnStatement(p) && p.expression === cur) || (ts.isArrowFunction(p) && p.body === cur)
  }
  return false
}

/** Whether `symbol` inside `owner` has no direct `eval` and no mutating or pre-return escaping reference other than `allowedRoot`. */
export const isSafeParamArg = (
  env: GraphEnv,
  symbol: TS.Symbol,
  owner: TS.Node | undefined,
  allowedRoot: TS.Node,
): boolean => {
  const { ts } = env
  const root = scopeRoot(owner)
  if (!root) return false
  let safe = true
  const walk = (node: TS.Node): void => {
    if (!safe || isPureTypeNode(ts, node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
    if (isDirectEvalCall(ts, node)) {
      safe = false
      return
    }
    if (ts.isIdentifier(node) && !isDeclName(ts, node) && resolveAlias(env, symbolOfExpr(env, node)) === symbol) {
      if (node !== allowedRoot && !isSafeLocalRef(env, node, owner, []) && !isTailReturnedArg(env, node)) safe = false
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  return safe
}

export const isBindingEscaped = (
  env: GraphEnv,
  symbol: TS.Symbol,
  scope: TS.Node | undefined,
  requireSameFn?: TS.Node,
): boolean => {
  const { ts } = env
  const root = scopeRoot(scope)
  if (!root) return true
  let escaped = false
  const walk = (node: TS.Node): void => {
    if (escaped || isPureTypeNode(ts, node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node))
      return
    if (isDirectEvalCall(ts, node)) {
      escaped = true
      return
    }
    if (ts.isIdentifier(node) && !isDeclName(ts, node) && resolveAlias(env, symbolOfExpr(env, node)) === symbol) {
      if (!isSafeLocalRef(env, node, requireSameFn, [])) escaped = true
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  return escaped
}

/** Whether a use of a name is the binding, or a property along it, written: what is written there is not held. */
const isWrittenAlong = (env: GraphEnv, ref: TS.Node): boolean => {
  const { ts } = env
  let cur: TS.Node = ref
  while (cur.parent) {
    const p = cur.parent
    if (
      ts.isParenthesizedExpression(p) ||
      ts.isNonNullExpression(p) ||
      ts.isAsExpression(p) ||
      ts.isTypeAssertionExpression(p) ||
      ts.isSatisfiesExpression(p) ||
      ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === cur)
    ) {
      cur = p
      continue
    }
    break
  }
  return isWriteTarget(env, cur)
}

/**
 * Whether a use of a name returns what it holds, or an object along it, from the function it is in, to whoever called
 * that function, which may keep it or write into it.
 */
const returnsObject = (env: GraphEnv, ref: TS.Node): boolean => {
  const { ts, checker, flags } = env
  let cur: TS.Node = ref
  while (cur.parent) {
    const p = cur.parent
    if (
      ts.isParenthesizedExpression(p) ||
      ts.isNonNullExpression(p) ||
      ts.isAsExpression(p) ||
      ts.isTypeAssertionExpression(p) ||
      ts.isSatisfiesExpression(p) ||
      ts.isAwaitExpression(p) ||
      ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === cur) ||
      (ts.isConditionalExpression(p) && p.condition !== cur) ||
      (ts.isBinaryExpression(p) &&
        (flags.logicalOps.has(p.operatorToken.kind) ||
          (p.operatorToken.kind === ts.SyntaxKind.CommaToken && p.right === cur)))
    ) {
      cur = p
      continue
    }
    break
  }
  const p = cur.parent as TS.Node | undefined
  if (!p || !((ts.isReturnStatement(p) && p.expression === cur) || (ts.isArrowFunction(p) && p.body === cur)))
    return false
  return !isPrimitiveOnlyType(env, checker.getTypeAtLocation(cur))
}

/**
 * Whether what `symbol` holds may also be held under another name in `scope`: any use of it but a read of it or along
 * it (as `isBindingEscaped` reads one) or a write of it or along it (which `isWrittenThrough` and `isWrittenUnread`
 * say), unless `copied` says the use gives what it holds to nothing that keeps or writes into it.
 */
export const isHeldElsewhere = (
  env: GraphEnv,
  symbol: TS.Symbol,
  scope: TS.Node | undefined,
  copied: (ref: TS.Node) => boolean,
): boolean => {
  const { ts } = env
  const root = scopeRoot(scope)
  if (!root) return true
  let held = false
  const walk = (node: TS.Node): void => {
    if (held || isPureTypeNode(ts, node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
    if (isDirectEvalCall(ts, node)) {
      held = true
      return
    }
    if (
      ts.isIdentifier(node) &&
      !isDeclName(ts, node) &&
      !((ts.isClassLike(node.parent) || ts.isEnumDeclaration(node.parent)) && node.parent.name === node) &&
      !ts.isImportSpecifier(node.parent) &&
      !ts.isExportSpecifier(node.parent) &&
      !ts.isImportClause(node.parent) &&
      resolveAlias(env, symbolOfExpr(env, node)) === symbol
    ) {
      const kept = returnsObject(env, node) || (!isSafeLocalRef(env, node, undefined, []) && !isWrittenAlong(env, node))
      if (kept && !copied(node)) held = true
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  return held
}

/**
 * Whether what `symbol` names is written into through it in `scope`: a property of it, at any depth, assigned, updated
 * or deleted, or anything a direct `eval` there may write.
 */
export const isWrittenThrough = (env: GraphEnv, symbol: TS.Symbol, scope: TS.Node | undefined): boolean => {
  const { ts } = env
  const root = scopeRoot(scope)
  if (!root) return true
  let written = false
  const walk = (node: TS.Node): void => {
    if (written || isPureTypeNode(ts, node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node))
      return
    if (isDirectEvalCall(ts, node)) {
      written = true
      return
    }
    if (ts.isIdentifier(node) && !isDeclName(ts, node) && resolveAlias(env, symbolOfExpr(env, node)) === symbol) {
      let cur: TS.Node = node
      let depth = 0
      while (cur.parent) {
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
        if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === cur) {
          depth++
          cur = p
          continue
        }
        break
      }
      if (depth && isWriteTarget(env, cur)) written = true
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  return written
}

/**
 * Whether what `symbol` names is written into through it in `scope` other than by an assignment whose value
 * `propWritesAlong` reads (`=`, `||=`, `??=` or `&&=` with it, or a property along it, on the left): updated in place,
 * deleted, or the target of a destructuring assignment or a `for..of`/`for..in` loop.
 */
export const isWrittenUnread = (env: GraphEnv, symbol: TS.Symbol, scope: TS.Node | undefined): boolean => {
  const { ts, flags } = env
  const root = scopeRoot(scope)
  if (!root) return true
  let written = false
  const walk = (node: TS.Node): void => {
    if (written || isPureTypeNode(ts, node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node))
      return
    if (ts.isIdentifier(node) && !isDeclName(ts, node) && resolveAlias(env, symbolOfExpr(env, node)) === symbol) {
      let cur: TS.Node = node
      let depth = 0
      while (cur.parent) {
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
        if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === cur) {
          depth++
          cur = p
          continue
        }
        break
      }
      if (!depth || !isWriteTarget(env, cur)) return
      const p = cur.parent as TS.Node | undefined
      if (!p || !ts.isBinaryExpression(p) || p.left !== cur || !flags.assignOps.has(p.operatorToken.kind))
        written = true
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  return written
}

/** Whether anything is written through `symbol` in `scope` past `props`, along it: into what is held there. */
export const isWrittenPast = (
  env: GraphEnv,
  symbol: TS.Symbol,
  props: readonly (string | undefined)[],
  scope: TS.Node | undefined,
): boolean => {
  const { ts } = env
  const root = scopeRoot(scope)
  if (!root) return true
  let written = false
  const walk = (node: TS.Node): void => {
    if (written || isPureTypeNode(ts, node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node))
      return
    if (isDirectEvalCall(ts, node)) {
      written = true
      return
    }
    if (ts.isIdentifier(node) && !isDeclName(ts, node) && resolveAlias(env, symbolOfExpr(env, node)) === symbol) {
      let cur: TS.Node = node
      const segs: (string | undefined)[] = []
      while (cur.parent) {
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
        if (ts.isPropertyAccessExpression(p) && p.expression === cur) segs.push(p.name.text)
        else if (ts.isElementAccessExpression(p) && p.expression === cur)
          segs.push(staticElementKey(env, p.argumentExpression))
        else break
        cur = p
      }
      const along = props.every((s, i) => i >= segs.length || s === undefined || segs[i] === undefined || s === segs[i])
      if (along && segs.length > props.length && isWriteTarget(env, cur)) written = true
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  return written
}

/**
 * Whether `symbol` is a freshly allocated local `const` inside `owner` whose containers and leaf along `props` are
 * never written, aliased, passed to a call, invoked as a method receiver, captured by a nested function, or escaped.
 */
export const isUnescapedLocalObject = (
  env: GraphEnv,
  symbol: TS.Symbol | TS.Node,
  decl: TS.Node,
  owner: TS.Node | undefined,
  props: readonly (string | undefined)[],
): boolean => {
  const { ts } = env
  const ownerBody = bodyOf(owner)
  if (!ownerBody || !ts.isVariableDeclaration(decl) || !(ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const))
    return false
  if (!decl.initializer || !isFreshContainer(env, decl.initializer, props)) return false
  let safe = true
  const walk = (node: TS.Node): void => {
    if (!safe || isPureTypeNode(ts, node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
    if (isDirectEvalCall(ts, node)) {
      safe = false
      return
    }
    if (ts.isIdentifier(node) && !isDeclName(ts, node) && resolveAlias(env, symbolOfExpr(env, node)) === symbol) {
      if (!isSafeLocalRef(env, node, owner, props)) safe = false
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(ownerBody)
  return safe
}

/**
 * Whether `symbol` is a non-ambient, non-exported `const` (or object literal) inside `scope` whose container chain
 * along `props` never escapes to aliases, calls, methods, or untracked writes. When `allowStaticWrites` is true
 * (all `props` are static), direct static assignments captured by `directPropWrites` are permitted.
 */
export const isPropContainerSafe = (
  env: GraphEnv,
  symbol: TS.Symbol | TS.Node,
  decl: TS.Node,
  scope: TS.Node | undefined,
  props: readonly (string | undefined)[],
  allowStaticWrites: boolean,
): boolean => {
  const { ts, checker, flags } = env
  const root = scopeRoot(scope)
  if (!root) return false
  if (isAmbientDecl(env, decl) || isExportedDecl(env, decl)) return false
  if (isMutableDecl(env, decl) || ts.isBindingElement(decl)) return false
  const isDirectStaticWrite = (node: TS.Node, depth: number): boolean => {
    if (!allowStaticWrites || depth > props.length) return false
    const p = node.parent
    if (!p || !ts.isBinaryExpression(p) || p.left !== node || !flags.assignOps.has(p.operatorToken.kind)) return false
    return depth === props.length || isFreshContainer(env, p.right, props.slice(depth))
  }
  let safe = true
  const walk = (node: TS.Node): void => {
    if (!safe || ts.isTypeNode(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
    if (isDirectEvalCall(ts, node)) {
      safe = false
      return
    }
    if (ts.isIdentifier(node) && !isDeclName(ts, node) && resolveAlias(env, symbolOfExpr(env, node)) === symbol) {
      let cur: TS.Node = node
      let depth = 0
      let matchedPrefix = true
      let hasDynamicSeg = false
      while (cur.parent) {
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
          const seg = staticElementKey(env, p.argumentExpression)
          if (seg === undefined) hasDynamicSeg = true
          if (depth < props.length && props[depth] !== undefined && seg !== undefined && seg !== props[depth])
            matchedPrefix = false
          depth++
          cur = p
          continue
        }
        break
      }
      if (depth === 0) {
        const p = cur.parent
        const safeWhole = Boolean(
          p &&
          (ts.isTypeOfExpression(p) ||
            ts.isVoidExpression(p) ||
            (ts.isBinaryExpression(p) && flags.safeCompareOps.has(p.operatorToken.kind))),
        )
        if (!safeWhole) safe = false
        return
      }
      if (isWriteTarget(env, cur)) {
        if (matchedPrefix && (hasDynamicSeg || !isDirectStaticWrite(cur, depth))) safe = false
        return
      }
      const p = cur.parent
      if (
        p &&
        ((ts.isCallExpression(p) && p.expression === cur) ||
          (ts.isNewExpression(p) && p.expression === cur) ||
          (ts.isTaggedTemplateExpression(p) && p.tag === cur))
      ) {
        safe = false
        return
      }
      if (matchedPrefix && depth < props.length) {
        safe = false
        return
      }
      if (matchedPrefix && depth >= props.length) {
        if (!isPrimitiveOnlyType(env, checker.getTypeAtLocation(cur)) && !isNonEscapingLeafUse(env, cur)) safe = false
      }
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  return safe
}

const bindingStepProp = (env: GraphEnv, elem: TS.BindingElement): string | undefined => {
  const { ts } = env
  if (elem.dotDotDotToken) return undefined
  const pat = elem.parent
  if (ts.isObjectBindingPattern(pat)) {
    if (elem.propertyName) return staticPropName(env, elem.propertyName)
    return ts.isIdentifier(elem.name) ? elem.name.text : undefined
  }
  if (ts.isArrayBindingPattern(pat)) {
    const idx = pat.elements.indexOf(elem)
    return idx >= 0 ? String(idx) : undefined
  }
  return undefined
}

export const bindingRootAndPath = (
  env: GraphEnv,
  decl: TS.Node,
):
  | {
      rootDecl: TS.VariableDeclaration
      props: Array<string | undefined>
      defaults: TS.Expression[]
      isRest: boolean
    }
  | undefined => {
  const { ts } = env
  if (!ts.isBindingElement(decl)) return undefined
  const props: Array<string | undefined> = []
  const defaults: TS.Expression[] = []
  let isRest = false
  let cur: TS.Node | undefined = decl
  while (cur && ts.isBindingElement(cur)) {
    if (cur.dotDotDotToken) isRest = true
    if (cur.initializer) defaults.push(cur.initializer)
    const pat: TS.Node = cur.parent
    if (!ts.isObjectBindingPattern(pat) && !ts.isArrayBindingPattern(pat)) return undefined
    props.push(bindingStepProp(env, cur))
    cur = pat.parent
  }
  if (!cur || !ts.isVariableDeclaration(cur)) return undefined
  return { rootDecl: cur, props: props.reverse(), defaults, isRest }
}

export type ParamBindingPath = {
  readonly owner: TS.FunctionLikeDeclaration
  readonly param: TS.ParameterDeclaration
  readonly argIndex: number
  readonly props: Array<string | undefined>
  readonly isRest: boolean
  readonly hasOwnDefault: boolean
  readonly hasEnclosingDefault: boolean
}

/** For a parameter or binding element inside a parameter, returns its owning function, argument index, and destructured path. */
export const paramBindingPath = (env: GraphEnv, decl: TS.Node): ParamBindingPath | undefined => {
  const { ts } = env
  let param: TS.ParameterDeclaration | undefined
  const props: Array<string | undefined> = []
  let isRest = false
  let hasOwnDefault = false
  let hasEnclosingDefault = false
  if (ts.isParameter(decl)) {
    param = decl
    isRest = Boolean(decl.dotDotDotToken)
    hasOwnDefault = Boolean(decl.initializer)
  } else if (ts.isBindingElement(decl)) {
    hasOwnDefault = Boolean(decl.initializer)
    let cur: TS.Node | undefined = decl
    while (cur && ts.isBindingElement(cur)) {
      if (cur.dotDotDotToken) isRest = true
      if (cur !== decl && cur.initializer) hasEnclosingDefault = true
      const pat: TS.Node = cur.parent
      if (!ts.isObjectBindingPattern(pat) && !ts.isArrayBindingPattern(pat)) return undefined
      props.push(bindingStepProp(env, cur))
      cur = pat.parent
    }
    if (!cur || !ts.isParameter(cur)) return undefined
    param = cur
    if (param.dotDotDotToken) isRest = true
    if (param.initializer) hasEnclosingDefault = true
  } else {
    return undefined
  }
  const owner = param.parent
  if (
    !ts.isFunctionDeclaration(owner) &&
    !ts.isFunctionExpression(owner) &&
    !ts.isArrowFunction(owner) &&
    !ts.isMethodDeclaration(owner) &&
    !ts.isGetAccessorDeclaration(owner) &&
    !ts.isSetAccessorDeclaration(owner) &&
    !ts.isConstructorDeclaration(owner)
  )
    return undefined
  const first = owner.parameters[0]
  const offset = first && ts.isIdentifier(first.name) && first.name.text === 'this' ? 1 : 0
  const argIndex = owner.parameters.indexOf(param) - offset
  if (argIndex < 0) return undefined
  return { owner, param, argIndex, props: props.reverse(), isRest, hasOwnDefault, hasEnclosingDefault }
}

/** Collects default initializers on enclosing binding elements / parameter declaration for a destructured parameter binding. */
export const paramEnclosingDefaults = (
  env: GraphEnv,
  decl: TS.Node,
): Array<{ initializer: TS.Expression; props: Array<string | undefined> }> => {
  const { ts } = env
  if (!ts.isBindingElement(decl)) return []
  const out: Array<{ initializer: TS.Expression; props: Array<string | undefined> }> = []
  const props: Array<string | undefined> = []
  let cur: TS.Node | undefined = decl
  while (cur && ts.isBindingElement(cur)) {
    const pat: TS.Node = cur.parent
    if (!ts.isObjectBindingPattern(pat) && !ts.isArrayBindingPattern(pat)) return []
    props.push(bindingStepProp(env, cur))
    cur = pat.parent
    if (cur && (ts.isBindingElement(cur) || ts.isParameter(cur)) && cur.initializer)
      out.push({ initializer: cur.initializer, props: [...props].reverse() })
  }
  return cur && ts.isParameter(cur) ? out : []
}

/** What an assignment through a binding writes: the value, and where past the path it was looked for it was written. */
export type PropWrite = { readonly value: TS.Node; readonly past: readonly (string | undefined)[] }

/**
 * Each assignment through `symbol` inside `scope` to its property chain `props`, to a part of what is there (`past`
 * says where), or to what holds it, of which what it writes along the rest of `props` is read as a literal. A name not
 * known until it runs, on either side, may be the other.
 */
export const propWritesAlong = (
  env: GraphEnv,
  symbol: TS.Symbol | TS.Node,
  props: readonly (string | undefined)[],
  scope: TS.Node | undefined,
): PropWrite[] => {
  const { ts, flags } = env
  const writes: PropWrite[] = []
  const recordWrite = (node: TS.BinaryExpression): void => {
    const { root, segs } = extractAccessSegments(env, node.left)
    const resolved = resolveAccessRoot(env, root, segs)
    if (!resolved || resolved.symbol !== symbol) return
    const along = resolved.segs.slice(0, props.length)
    if (!along.every((s, i) => s === undefined || props[i] === undefined || s === props[i])) return
    if (resolved.segs.length > props.length) {
      writes.push({ value: node.right, past: resolved.segs.slice(props.length) })
      return
    }
    const rest = props.slice(resolved.segs.length)
    const found = !rest.length
      ? [node.right]
      : rest.every((r): r is string => r !== undefined)
        ? literalPropsAt(env, node.right, rest)
        : literalPropsAtAny(env, node.right, rest).nodes
    for (const value of found) writes.push({ value, past: [] })
  }
  const walk = (node: TS.Node): void => {
    if (ts.isBinaryExpression(node) && flags.assignOps.has(node.operatorToken.kind)) recordWrite(node)
    ts.forEachChild(node, walk)
  }
  const root = scopeRoot(scope)
  if (root) walk(root)
  return writes
}

/** What is written through `symbol` inside `scope` to its property chain `props`, or along it to what holds it. */
export const directPropWrites = (
  env: GraphEnv,
  symbol: TS.Symbol | TS.Node,
  props: readonly (string | undefined)[],
  scope: TS.Node | undefined,
): TS.Node[] => propWritesAlong(env, symbol, props, scope).flatMap((w) => (w.past.length ? [] : [w.value]))

const resolvedClassOf = (env: GraphEnv, expr: TS.Node): TS.ClassLikeDeclaration | undefined => {
  const { ts, checker } = env
  const cur = unwrapAssertions(ts, expr)
  if (!cur) return undefined
  if (ts.isClassExpression(cur)) return cur
  if (!ts.isIdentifier(cur) && !ts.isPropertyAccessExpression(cur)) return undefined
  const decl = resolveAlias(env, checker.getSymbolAtLocation(cur))?.valueDeclaration
  if (!decl) return undefined
  if (ts.isClassLike(decl)) return decl
  if (ts.isVariableDeclaration(decl) && ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const && decl.initializer)
    return resolvedClassOf(env, decl.initializer)
  return undefined
}

const isPrivateMethod = (env: GraphEnv, node: TS.MethodDeclaration): boolean =>
  env.ts.isPrivateIdentifier(node.name) ||
  Boolean(
    env.ts.canHaveModifiers(node) &&
    env.ts.getModifiers(node)?.some((m) => m.kind === env.ts.SyntaxKind.PrivateKeyword),
  )

const isSafeReceiverObjRef = (env: GraphEnv, ref: TS.Node, prefixLen: number): boolean => {
  const { ts, flags } = env
  let node: TS.Node = ref
  let depth = 0
  while (node.parent) {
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
  if (isWriteTarget(env, node)) return false
  if (depth > prefixLen) return true
  const p = node.parent as TS.Node | undefined
  return Boolean(
    p &&
    (ts.isVoidExpression(p) ||
      ts.isTypeOfExpression(p) ||
      (ts.isBinaryExpression(p) && flags.safeCompareOps.has(p.operatorToken.kind))),
  )
}

type ReceiverMemberFn =
  | TS.MethodDeclaration
  | TS.GetAccessorDeclaration
  | TS.SetAccessorDeclaration
  | TS.FunctionExpression
  | TS.FunctionDeclaration

const isNonCallableLiteral = (ts: GraphEnv['ts'], node: TS.Node): boolean =>
  ts.isStringLiteralLike(node) ||
  ts.isNumericLiteral(node) ||
  ts.isBigIntLiteral(node) ||
  ts.isRegularExpressionLiteral(node) ||
  ts.isTemplateExpression(node) ||
  ts.isObjectLiteralExpression(node) ||
  ts.isArrayLiteralExpression(node) ||
  node.kind === ts.SyntaxKind.TrueKeyword ||
  node.kind === ts.SyntaxKind.FalseKeyword ||
  node.kind === ts.SyntaxKind.NullKeyword

const isFunctionTypeName = (name: string | undefined): boolean =>
  name === 'Function' || name === 'CallableFunction' || name === 'NewableFunction'

const classOrInterfaceTarget = (ts: GraphEnv['ts'], type: TS.Type): TS.InterfaceType | undefined => {
  if (type.isClassOrInterface()) return type
  if (
    type.flags & ts.TypeFlags.Object &&
    (type as TS.ObjectType).objectFlags & ts.ObjectFlags.Reference &&
    (type as TS.TypeReference).target.isClassOrInterface()
  )
    return (type as TS.TypeReference).target
  return undefined
}

const isPotentiallyCallableType = (env: GraphEnv, type: TS.Type, seen = new Set<TS.Type>()): boolean => {
  const { ts, checker } = env
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true
  if (type.isUnion()) return type.types.some((m) => isPotentiallyCallableType(env, m, seen))
  if (type.isIntersection())
    return type.getCallSignatures().length > 0 || type.types.some((m) => isPotentiallyCallableType(env, m, seen))
  if (type.flags & env.flags.instantiable) {
    if (seen.has(type)) return true
    const nextSeen = new Set(seen)
    nextSeen.add(type)
    const base = checker.getBaseConstraintOfType(type)
    return !base || isPotentiallyCallableType(env, base, nextSeen)
  }
  if (type.getCallSignatures().length > 0 || isFunctionTypeName(type.symbol?.name)) return true
  const baseHost = classOrInterfaceTarget(ts, type)
  if (!baseHost || seen.has(baseHost)) return false
  const nextSeen = new Set(seen)
  nextSeen.add(baseHost)
  return checker.getBaseTypes(baseHost).some((b) => isPotentiallyCallableType(env, b, nextSeen))
}

const resolveReceiverPropInit = (env: GraphEnv, raw: TS.Node): TS.Node | undefined => {
  const { ts, checker } = env
  const seen = new Set<TS.Node>()
  let cur = unwrapAssertions(ts, raw)
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const constDecl = constOf(env, cur)
    if (constDecl?.initializer) {
      cur = unwrapAssertions(ts, constDecl.initializer)
      continue
    }
    if (ts.isIdentifier(cur) || ts.isPropertyAccessExpression(cur)) {
      const sym = ts.isIdentifier(cur) ? symbolOfExpr(env, cur) : checker.getSymbolAtLocation(cur)
      const fnDecl = resolveAlias(env, sym)?.declarations?.find(
        (d): d is TS.FunctionDeclaration => ts.isFunctionDeclaration(d) && Boolean(d.body),
      )
      if (fnDecl) return fnDecl
    }
    break
  }
  return cur
}

const typeOfReceiverInit = (env: GraphEnv, init: TS.Node): TS.Type => {
  const { ts, checker } = env
  if (ts.isIdentifier(init)) {
    const sym = symbolOfExpr(env, init)
    if (sym) return checker.getTypeOfSymbolAtLocation(sym, init)
  }
  return checker.getTypeAtLocation(init)
}

const receiverObjMember = (
  env: GraphEnv,
  prop: TS.ObjectLiteralElementLike,
): { fn?: ReceiverMemberFn; opaque?: boolean } => {
  const { ts } = env
  if (ts.isSpreadAssignment(prop)) return { opaque: true }
  if (ts.isMethodDeclaration(prop) || ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop))
    return prop.body ? { fn: prop } : { opaque: true }
  if (
    ts.isPropertyAssignment(prop) &&
    !ts.isComputedPropertyName(prop.name) &&
    propName(env, prop.name) === '__proto__'
  )
    return { opaque: true }
  const raw = ts.isPropertyAssignment(prop)
    ? prop.initializer
    : ts.isShorthandPropertyAssignment(prop)
      ? prop.name
      : undefined
  if (!raw) return { opaque: true }
  const init = resolveReceiverPropInit(env, raw)
  if (!init) return { opaque: true }
  if (ts.isFunctionExpression(init) || ts.isFunctionDeclaration(init))
    return init.body ? { fn: init } : { opaque: true }
  if (ts.isArrowFunction(init) || isNonCallableLiteral(ts, init)) return {}
  return isPotentiallyCallableType(env, typeOfReceiverInit(env, init)) ? { opaque: true } : {}
}

const isThisPropMutation = (env: GraphEnv, thisNode: TS.Node, targetProp: string | undefined): boolean => {
  const { ts, flags } = env
  let node: TS.Node = thisNode
  while (node.parent) {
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
    if (ts.isPropertyAccessExpression(p) && p.expression === node)
      return isWriteTarget(env, p) && (!targetProp || p.name.text === targetProp)
    if (ts.isElementAccessExpression(p) && p.expression === node) {
      if (!isWriteTarget(env, p)) return false
      const key = staticElementKey(env, p.argumentExpression)
      return !targetProp || key === undefined || key === targetProp
    }
    return !(
      ts.isVoidExpression(p) ||
      ts.isTypeOfExpression(p) ||
      (ts.isBinaryExpression(p) && flags.safeCompareOps.has(p.operatorToken.kind))
    )
  }
  return false
}

const isNestedThisBoundary = (ts: GraphEnv['ts'], node: TS.Node): boolean =>
  ts.isFunctionDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isGetAccessorDeclaration(node) ||
  ts.isSetAccessorDeclaration(node) ||
  ts.isConstructorDeclaration(node) ||
  ts.isClassLike(node)

const scanDecorators = (ts: GraphEnv['ts'], node: TS.Node, scan: (n: TS.Node) => void): void => {
  if (!ts.canHaveDecorators(node)) return
  for (const dec of ts.getDecorators(node) ?? []) scan(dec.expression)
}

const scanParamDecorators = (ts: GraphEnv['ts'], node: TS.Node, scan: (n: TS.Node) => void): void => {
  if (
    !ts.isMethodDeclaration(node) &&
    !ts.isConstructorDeclaration(node) &&
    !ts.isGetAccessorDeclaration(node) &&
    !ts.isSetAccessorDeclaration(node)
  )
    return
  for (const param of node.parameters) scanDecorators(ts, param, scan)
}

const scanClassMemberOuterExprs = (ts: GraphEnv['ts'], member: TS.ClassElement, scan: (n: TS.Node) => void): void => {
  scanDecorators(ts, member, scan)
  if (member.name && ts.isComputedPropertyName(member.name)) scan(member.name.expression)
  scanParamDecorators(ts, member, scan)
}

const scanNestedThisBoundary = (ts: GraphEnv['ts'], node: TS.Node, scan: (n: TS.Node) => void): void => {
  scanDecorators(ts, node, scan)
  if (ts.isClassLike(node)) {
    for (const clause of node.heritageClauses ?? []) {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue
      for (const expr of clause.types) scan(expr.expression)
    }
    for (const member of node.members) scanClassMemberOuterExprs(ts, member, scan)
    return
  }
  if (
    (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) &&
    ts.isComputedPropertyName(node.name)
  )
    scan(node.name.expression)
  scanParamDecorators(ts, node, scan)
}

const objectLiteralMutatesThis = (
  env: GraphEnv,
  obj: TS.ObjectLiteralExpression,
  targetProp: string | undefined,
): boolean => {
  const { ts } = env
  let mutated = false
  const scan = (node: TS.Node): void => {
    if (mutated) return
    if (isPureTypeNode(ts, node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
    if (isDirectEvalCall(ts, node)) {
      mutated = true
      return
    }
    if (node.kind === ts.SyntaxKind.ThisKeyword) {
      if (isThisPropMutation(env, node, targetProp)) mutated = true
      return
    }
    if (isNestedThisBoundary(ts, node)) {
      scanNestedThisBoundary(ts, node, scan)
      return
    }
    ts.forEachChild(node, scan)
  }
  for (const prop of obj.properties) {
    if (mutated) break
    const { fn, opaque } = receiverObjMember(env, prop)
    if (opaque) return true
    if (!fn?.body) continue
    for (const param of fn.parameters) {
      if (ts.isObjectBindingPattern(param.name) || ts.isArrayBindingPattern(param.name)) scan(param.name)
      if (param.initializer) scan(param.initializer)
    }
    ts.forEachChild(fn.body, scan)
  }
  return mutated
}

const receiverDeclMutatesThis = (
  env: GraphEnv,
  decl: TS.Node,
  segs: readonly string[],
  targetProp: string | undefined,
): boolean => {
  const { ts } = env
  const init = ts.isObjectLiteralExpression(decl) ? decl : ts.isVariableDeclaration(decl) ? decl.initializer : undefined
  if (!init) return false
  if (segs.length) {
    const walked = literalPropsAtAny(env, init, segs)
    if (walked.opaque) return true
  }
  const candidates = segs.length ? literalPropsAt(env, init, segs) : [init]
  return candidates.some((node) => {
    const obj = unwrapAssertions(ts, unwrapConst(env, node))
    return Boolean(obj && ts.isObjectLiteralExpression(obj) && objectLiteralMutatesThis(env, obj, targetProp))
  })
}

/** Whether a property on `receiverExpr` could have been overwritten or mutated via aliasing/Object.assign/reassignment. */
export const isReceiverPropMutated = (env: GraphEnv, receiverExpr: TS.Node, targetProp?: string): boolean => {
  const { ts } = env
  const cur = unwrapAssertions(ts, receiverExpr)
  if (!cur) return true
  if (ts.isObjectLiteralExpression(cur)) return objectLiteralMutatesThis(env, cur, targetProp)
  if (ts.isNewExpression(cur) || cur.kind === ts.SyntaxKind.SuperKeyword) return false
  const { root, segs } = extractAccessSegments(env, cur)
  const resolved = resolveAccessRoot(env, root, segs)
  if (!resolved) return true
  const { symbol, decl } = resolved
  if ((isTsSymbol(symbol) && Boolean(symbol.flags & ts.SymbolFlags.ValueModule)) || ts.isSourceFile(decl)) return false
  if (isMutableDecl(env, decl) || isAmbientDecl(env, decl) || isExportedDecl(env, decl)) return true
  if (resolved.segs.some((s) => s === undefined)) return true
  if (receiverDeclMutatesThis(env, decl, resolved.segs as string[], targetProp)) return true
  const scope = enclosingFunction(ts, decl) ?? decl.getSourceFile()
  const rootNode = scopeRoot(scope)
  if (!rootNode) return true
  let mutated = false
  const walk = (node: TS.Node): void => {
    if (mutated || isPureTypeNode(ts, node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node))
      return
    if (ts.isIdentifier(node) && !isDeclName(ts, node) && resolveAlias(env, symbolOfExpr(env, node)) === symbol) {
      if (!isSafeReceiverObjRef(env, node, resolved.segs.length)) mutated = true
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(rootNode)
  return mutated
}

export const canFollowClassMethod = (
  env: GraphEnv,
  impl: TS.MethodDeclaration,
  callee: TS.Node | undefined,
): boolean => {
  const { ts } = env
  if (!callee || !ts.isPropertyAccessExpression(callee)) return false
  const receiver = unwrapAssertions(ts, callee.expression)
  if (!receiver) return false
  if (ts.isPrivateIdentifier(impl.name)) return true
  if (isStaticMember(env, impl))
    return resolvedClassOf(env, receiver) === impl.parent && !isReceiverPropMutated(env, receiver)
  if (isPrivateMethod(env, impl)) return !isReceiverPropMutated(env, receiver)
  if (receiver.kind === ts.SyntaxKind.SuperKeyword) return true
  const concrete = unwrapAssertions(ts, unwrapConst(env, receiver))
  return Boolean(
    concrete &&
    ts.isNewExpression(concrete) &&
    resolvedClassOf(env, concrete.expression) === impl.parent &&
    !isReceiverPropMutated(env, receiver),
  )
}

const isHelperParamSafe = (
  env: GraphEnv,
  symbol: TS.Symbol,
  table: TS.ArrowFunction,
  isObjectHelper: boolean,
): boolean => {
  const { ts } = env
  let safe = true
  const walk = (node: TS.Node): void => {
    if (!safe || isPureTypeNode(ts, node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) return
    if (isDirectEvalCall(ts, node)) {
      safe = false
      return
    }
    if (ts.isIdentifier(node) && !isDeclName(ts, node) && resolveAlias(env, symbolOfExpr(env, node)) === symbol) {
      if (isWriteTarget(env, node)) {
        safe = false
        return
      }
      if (isObjectHelper) {
        let cur: TS.Node = node
        while (
          cur.parent &&
          (ts.isParenthesizedExpression(cur.parent) ||
            ts.isAsExpression(cur.parent) ||
            ts.isTypeAssertionExpression(cur.parent) ||
            ts.isSatisfiesExpression(cur.parent) ||
            ts.isNonNullExpression(cur.parent))
        )
          cur = cur.parent
        const p = cur.parent as TS.Node | undefined
        if (!p || !ts.isPropertyAccessExpression(p) || p.expression !== cur || isWriteTarget(env, p)) {
          safe = false
          return
        }
      }
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(table)
  return safe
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

/**
 * Whether an entry of a table of declarations is made by what the table is handed: `load(...)` for function helpers
 * (`starts`, `follows`, `loads`), or `single(...)` / `helpers.single(...)` of valid helper members for object helpers
 * (`calls`, `arms`), without reassigning or mutating that parameter anywhere in `table`.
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
    return Boolean(
      symbol && isTableParam(ts, symbol.valueDeclaration, table) && isHelperParamSafe(env, symbol, table, false),
    )
  }
  const allowed = tableKind === 'calls' ? CALL_HELPERS : ARM_HELPERS
  if (ts.isPropertyAccessExpression(named)) {
    if (!allowed.has(named.name.text)) return false
    const from = unwrapParens(ts, named.expression)
    if (!from || !ts.isIdentifier(from)) return false
    const symbol = checker.getSymbolAtLocation(from)
    return Boolean(
      symbol && isTableParam(ts, symbol.valueDeclaration, table) && isHelperParamSafe(env, symbol, table, true),
    )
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
  return isTableParam(ts, decl.parent.parent, table) && isHelperParamSafe(env, symbol, table, false)
}
