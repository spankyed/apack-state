// Sound locality, mutability, escape, and property-access analysis for `@apackdev/state/graph`.
import type * as TS from 'typescript'
import type { TsModule } from './program.ts'
import {
  bodyOf,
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

export const isExportedDecl = (env: GraphEnv, decl: TS.Node): boolean => {
  const { ts } = env
  for (let cur: TS.Node | undefined = decl; cur && !ts.isSourceFile(cur); cur = cur.parent as TS.Node | undefined) {
    if (cur !== decl && (ts.isFunctionLike(cur) || ts.isClassStaticBlockDeclaration(cur))) break
    if (ts.canHaveModifiers(cur) && ts.getModifiers(cur)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
      return true
  }
  return false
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

/** Collects a local mutable binding's initializer and every assignment to it inside `scope` (descending into closures, destructuring, and `for..of`/`for..in`). */
export const localAssignments = (
  env: GraphEnv,
  symbol: TS.Symbol,
  decl: TS.Node,
  scope: TS.Node | undefined,
): { values: TS.Expression[]; opaque: boolean } => {
  const { ts, checker, flags } = env
  const values: TS.Expression[] = []
  let opaque = false
  if ((ts.isVariableDeclaration(decl) || ts.isParameter(decl) || ts.isBindingElement(decl)) && decl.initializer)
    values.push(decl.initializer)
  const walk = (node: TS.Node): void => {
    if (ts.isBinaryExpression(node) && flags.assignOps.has(node.operatorToken.kind)) {
      const lhs = unwrapParens(ts, node.left)
      if (lhs && ts.isIdentifier(lhs) && checker.getSymbolAtLocation(lhs) === symbol) values.push(node.right)
      else if (
        lhs &&
        (ts.isObjectLiteralExpression(lhs) || ts.isArrayLiteralExpression(lhs)) &&
        targetWritesSymbol(env, lhs, symbol)
      )
        opaque = true
    } else if (
      (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
      !ts.isVariableDeclarationList(node.initializer) &&
      targetWritesSymbol(env, node.initializer, symbol)
    ) {
      opaque = true
    }
    ts.forEachChild(node, walk)
  }
  const root = scopeRoot(scope)
  if (root) walk(root)
  return { values, opaque }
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
  if (ts.isConditionalExpression(cur))
    return [...stepLiteralProp(env, cur.whenTrue, prop), ...stepLiteralProp(env, cur.whenFalse, prop)]
  if (ts.isObjectLiteralExpression(cur)) {
    let found: TS.Node | undefined
    for (const p of cur.properties) {
      if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && propName(env, p.name) === prop)
        found = ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer
    }
    return found ? [found] : []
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
    current = current.flatMap((item) => stepLiteralProp(env, item, prop))
    if (!current.length) return []
  }
  return current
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
    if (ts.isIdentifier(node) && !isDeclName(ts, node) && resolveAlias(env, symbolOfExpr(env, node)) === symbol) {
      if (!isSafeLocalRef(env, node, requireSameFn, [])) escaped = true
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
    if (ts.isIdentifier(node) && !isDeclName(ts, node) && resolveAlias(env, symbolOfExpr(env, node)) === symbol) {
      if (!isSafeLocalRef(env, node, owner, props)) safe = false
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(ownerBody)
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

/** Collects direct RHS writes to `symbol`'s property chain `props` (or ancestor literal writes) inside `scope` to recover excess-property `at` values. */
export const directPropWrites = (
  env: GraphEnv,
  symbol: TS.Symbol | TS.Node,
  props: readonly string[],
  scope: TS.Node | undefined,
): TS.Node[] => {
  const { ts, flags } = env
  const values: TS.Node[] = []
  const recordWrite = (node: TS.BinaryExpression): void => {
    const { root, segs } = extractAccessSegments(env, node.left)
    const resolved = resolveAccessRoot(env, root, segs)
    if (!resolved || resolved.symbol !== symbol || resolved.segs.length > props.length) return
    if (!resolved.segs.every((s, i) => s === props[i])) return
    const rest = props.slice(resolved.segs.length)
    values.push(...(rest.length ? literalPropsAt(env, node.right, rest) : [node.right]))
  }
  const walk = (node: TS.Node): void => {
    if (ts.isBinaryExpression(node) && flags.assignOps.has(node.operatorToken.kind)) recordWrite(node)
    ts.forEachChild(node, walk)
  }
  const root = scopeRoot(scope)
  if (root) walk(root)
  return values
}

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

/** Whether a property on `receiverExpr` could have been overwritten or mutated via aliasing/Object.assign/reassignment. */
export const isReceiverPropMutated = (env: GraphEnv, receiverExpr: TS.Node): boolean => {
  const { ts } = env
  const cur = unwrapAssertions(ts, receiverExpr)
  if (!cur) return true
  if (ts.isObjectLiteralExpression(cur) || ts.isNewExpression(cur) || cur.kind === ts.SyntaxKind.SuperKeyword)
    return false
  const { root, segs } = extractAccessSegments(env, cur)
  const resolved = resolveAccessRoot(env, root, segs)
  if (!resolved) return true
  const { symbol, decl } = resolved
  if ((isTsSymbol(symbol) && Boolean(symbol.flags & ts.SymbolFlags.ValueModule)) || ts.isSourceFile(decl)) return false
  if (isMutableDecl(env, decl) || isAmbientDecl(env, decl) || isExportedDecl(env, decl)) return true
  if (resolved.segs.some((s) => s === undefined)) return true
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
