// Return-value move reader, function-initial reader, and helper-function follower for `@apackdev/state/graph`.
import type * as TS from 'typescript'
import {
  bindingRootAndPath,
  canFollowClassMethod,
  directPropWrites,
  extractAccessSegments,
  hasCallOrAwait,
  isAmbientDecl,
  isBindingEscaped,
  isExportedDecl,
  isFreshContainer,
  isFreshPrimitive,
  isMutableDecl,
  isPropContainerSafe,
  isReceiverPropMutated,
  isUnescapedLocalObject,
  literalPropsAt,
  literalPropsAtAny,
  localAssignments,
  paramBindingPath,
  paramEnclosingDefaults,
  resolveAccessRoot,
  thisRootType,
  type AccessRoot,
  type DynamicKeyInfo,
  type ParamBindingPath,
} from './escape.ts'
import {
  constOf,
  declaredPropTypes,
  declaredPropTypesStrict,
  enclosingFunction,
  isAnswered,
  isInlineFn,
  isObjectFreeze,
  isOpaqueLeaf,
  isPrimitiveOnlyType,
  isTsSymbol,
  isWithin,
  mayCarryAnswered,
  members,
  real,
  resolveAlias,
  shown,
  staticElementKey,
  staticPropName,
  stringableMembers,
  symbolOfExpr,
  typeOf,
  unwrap,
  unwrapAssertions,
  unwrapCallBase,
  where,
  type GraphEnv,
  type StrictPropStep,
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
  markReliedOnCallType(): void
}

export interface ReadInitialHost {
  readonly env: GraphEnv
  readonly strict: boolean
  readonly path: string
  addInitial(target: string, literalNode?: TS.Node): void
  markAny(reason: string, node: TS.Node): void
  markReliedOnCallType(): void
}

const initializerOf = (ts: GraphEnv['ts'], node: TS.Node): TS.Expression | undefined =>
  ts.isVariableDeclaration(node) ||
  ts.isParameter(node) ||
  ts.isBindingElement(node) ||
  ts.isPropertyDeclaration(node) ||
  ts.isPropertyAssignment(node)
    ? node.initializer
    : undefined

const asStaticProps = (props: readonly (string | undefined)[]): readonly string[] | undefined =>
  props.every((s): s is string => s !== undefined) ? props : undefined

const callLabel = (ts: GraphEnv['ts'], target: TS.Node): string =>
  ts.isNewExpression(target)
    ? `new ${shown(target.expression)}`
    : ts.isCallExpression(target)
      ? shown(target.expression)
      : shown(target)

/** Resolves a symbol to its concrete function body when written in source (functions, overloads, const arrows, unmutated object methods, concrete class methods, default exports). */
const calledSymbol = (
  env: GraphEnv,
  symbol: TS.Symbol | undefined,
  seen = new Set<TS.Node>(),
  callee?: TS.Node,
): TS.FunctionLikeDeclaration | undefined => {
  const { ts, checker } = env
  const named = resolveAlias(env, symbol)
  if (!named) return undefined
  const impl = named.declarations?.find(
    (d): d is TS.FunctionDeclaration | TS.MethodDeclaration =>
      (ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d)) && Boolean(d.body),
  )
  if (impl) {
    if (ts.isMethodDeclaration(impl) && ts.isClassLike(impl.parent))
      return canFollowClassMethod(env, impl, callee) ? impl : undefined
    if (
      ts.isMethodDeclaration(impl) &&
      ts.isObjectLiteralExpression(impl.parent) &&
      callee &&
      ts.isPropertyAccessExpression(callee) &&
      isReceiverPropMutated(env, callee.expression, callee.name.text)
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
      isReceiverPropMutated(env, callee.expression, callee.name.text)
    )
      return undefined
    return ts.isPropertyAssignment(decl)
      ? calledFunction(env, decl.initializer, seen)
      : calledSymbol(env, checker.getShorthandAssignmentValueSymbol(decl), seen)
  }
  if (ts.isExportAssignment(decl)) return calledFunction(env, decl.expression, seen)
  if (!ts.isVariableDeclaration(decl) || !(ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) || !decl.initializer)
    return undefined
  return calledFunction(env, decl.initializer, seen)
}

/** Resolves a called expression to its concrete function body when written in source (including IIFEs and asserted const arrows). */
const calledFunction = (
  env: GraphEnv,
  expr: TS.Node,
  seen = new Set<TS.Node>(),
): TS.FunctionLikeDeclaration | undefined => {
  const { ts, checker } = env
  const cur = unwrapAssertions(ts, expr)
  if (!cur) return undefined
  if (isInlineFn(ts, cur)) return cur
  if (!ts.isIdentifier(cur) && !ts.isPropertyAccessExpression(cur)) return undefined
  return calledSymbol(env, checker.getSymbolAtLocation(cur), seen, cur)
}

const asUnfollowedCall = (
  env: GraphEnv,
  node: TS.Node | undefined,
): TS.CallExpression | TS.NewExpression | undefined => {
  const { ts } = env
  if (!node) return undefined
  if (ts.isNewExpression(node)) return node
  if (ts.isCallExpression(node) && !calledFunction(env, node.expression)) return node
  return undefined
}

const walkFunctionReturns = (
  ts: GraphEnv['ts'],
  fn: TS.FunctionLikeDeclaration,
  onReturn: (expr: TS.Expression | undefined, stmt?: TS.ReturnStatement) => void,
): void => {
  if (!fn.body) return
  if (!ts.isBlock(fn.body)) {
    onReturn(fn.body)
    return
  }
  const walk = (node: TS.Node): void => {
    if (ts.isReturnStatement(node)) {
      onReturn(node.expression, node)
      return
    }
    if (ts.isFunctionLike(node)) return
    ts.forEachChild(node, walk)
  }
  ts.forEachChild(fn.body, walk)
}

const returnedExprsOf = (
  env: GraphEnv,
  targetFn: TS.FunctionLikeDeclaration | undefined,
  seen = new Set<TS.Node>(),
): TS.Node[] => {
  const { ts } = env
  if (!targetFn?.body || seen.has(targetFn)) return []
  seen.add(targetFn)
  const out: TS.Node[] = []
  const collect = (expr: TS.Node): void => {
    const { base } = unwrapCallBase(env, expr)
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
      const inner = calledFunction(env, base.expression)
      if (inner) {
        out.push(...returnedExprsOf(env, inner, seen))
        return
      }
    }
    out.push(base)
  }
  walkFunctionReturns(ts, targetFn, (expr) => {
    if (expr) collect(expr)
  })
  return out
}

const stricterMode = <M extends number>(prev: M | undefined, next: M): M =>
  prev === undefined || next > prev ? next : prev

const resolveExprRoot = (env: GraphEnv, expr: TS.Node): AccessRoot | undefined => {
  const { root, segs } = extractAccessSegments(env, expr)
  return resolveAccessRoot(env, root, segs)
}

const propScanScope = (
  ts: GraphEnv['ts'],
  local: boolean,
  ownerFn: TS.Node | undefined,
  decl: TS.Node,
  owner: TS.Node | undefined,
): TS.Node | undefined =>
  local && ownerFn && (ts.isObjectLiteralExpression(decl) || ts.isClassLike(decl))
    ? decl
    : (owner ?? decl.getSourceFile())

const exprTypesOf = (env: GraphEnv, base: TS.Node, awaited: boolean): TS.Type[] => {
  const t = env.checker.getTypeAtLocation(base)
  return awaited ? unwrap(env, t) : [t]
}

const declaredPropsOf = (
  env: GraphEnv,
  rootTypes: readonly TS.Type[],
  props: readonly (string | undefined)[],
): { types: TS.Type[]; opaque: boolean } => {
  const types: TS.Type[] = []
  let opaque = false
  for (const rt of rootTypes) {
    const res = declaredPropTypes(env, rt, props)
    types.push(...res.types)
    if (res.opaque) opaque = true
  }
  return { types, opaque }
}

const isNullOrUndefinedExpr = (env: GraphEnv, cur: TS.Node): boolean =>
  cur.kind === env.ts.SyntaxKind.NullKeyword ||
  (env.ts.isIdentifier(cur) && cur.text === 'undefined' && !symbolOfExpr(env, cur)?.valueDeclaration)

const isTypeWrapper = (
  ts: GraphEnv['ts'],
  node: TS.Node,
): node is TS.AsExpression | TS.TypeAssertion | TS.SatisfiesExpression | TS.NonNullExpression =>
  ts.isAsExpression(node) ||
  ts.isTypeAssertionExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isNonNullExpression(node)

type BindingRootInfo = NonNullable<ReturnType<typeof bindingRootAndPath>>

type MutableVarContext = {
  readonly expression: TS.Node
  readonly symbol: TS.Symbol
  readonly decl: TS.Node
  readonly owner: TS.Node | undefined
  readonly local: boolean
  readonly scanScope: TS.Node | undefined
  readonly scopeFn: TS.Node | undefined
  readonly fromNamespace: boolean
}

type ResolvedPropAccess = {
  readonly expression: TS.Node
  readonly root: TS.Node
  readonly resolved: AccessRoot
  readonly props: readonly (string | undefined)[]
  readonly staticProps: readonly string[] | undefined
  readonly owner: TS.Node | undefined
  readonly local: boolean
  readonly initSource: TS.Node | undefined
  readonly scanScope: TS.Node | undefined
  readonly scopeFn: TS.Node | undefined
}

/**
 * Shared control-flow, scope, helper-inlining, generic type-argument, and variable/property traversal base for
 * `ReturnReader` (handler moves) and `InitialReader` (data-dependent `initial` choices).
 */
abstract class BodyReader<M extends number> {
  protected readonly env: GraphEnv
  protected readonly fn: TS.FunctionLikeDeclaration
  protected readonly visited = new Map<TS.Node, M>()
  protected readonly seenFns: Map<TS.FunctionLikeDeclaration, M>
  protected readonly seenVars = new Map<TS.Node, M>()
  protected readonly seenConsts = new Map<TS.Node, M>()
  protected readonly seenProps = new Map<TS.Node, Map<string, M>>()
  /** Maps each followed generic helper's own type parameters to the concrete call-site type arguments (TS 5.9+); unmapped params fall back to unknown/any. */
  protected readonly substitutedParams = new Map<TS.Type, TS.Type[]>()
  protected readonly unmappedParams = new Set<TS.Type>()
  protected readonly unwrapAwait: boolean = false
  protected readonly strictMissingProp: boolean = false

  constructor(env: GraphEnv, fn: TS.FunctionLikeDeclaration, rootMode: M) {
    this.env = env
    this.fn = fn
    this.seenFns = new Map([[fn, rootMode]])
  }

  protected abstract fail(reason: string | undefined, node: TS.Node): void

  protected isLocalScope(owner: TS.Node | undefined, scopeFn: TS.Node | undefined): boolean {
    return Boolean(
      owner && (owner === scopeFn || isWithin(owner, this.fn) || this.seenFns.has(owner as TS.FunctionLikeDeclaration)),
    )
  }

  protected markSeen<K>(map: Map<K, M>, key: K, mode: M): boolean {
    const prev = map.get(key)
    if (prev !== undefined && mode <= prev) return false
    map.set(key, stricterMode(prev, mode))
    return true
  }

  protected markNestedSeen<K>(outer: Map<K, Map<string, M>>, anchor: K, key: string, mode: M): boolean {
    let inner = outer.get(anchor)
    const prev = inner?.get(key)
    if (prev !== undefined && mode <= prev) return false
    if (!inner) {
      inner = new Map()
      outer.set(anchor, inner)
    }
    inner.set(key, stricterMode(prev, mode))
    return true
  }

  protected markPropSeen(anchor: TS.Node, props: readonly (string | undefined)[], mode: M): boolean {
    return this.markNestedSeen(this.seenProps, anchor, JSON.stringify(props), mode)
  }

  protected recordTypeArgs(callExpr: TS.CallExpression, helper: TS.FunctionLikeDeclaration): void {
    const { checker } = this.env
    const helperSig = checker.getSignatureFromDeclaration(helper)
    const ownParams = helperSig?.getTypeParameters()
    if (!ownParams?.length) return
    const resolvedSig = checker.getResolvedSignature(callExpr)
    const typeArgs = resolvedSig && checker.getTypeArgumentsForResolvedSignature?.(resolvedSig)
    if (resolvedSig?.declaration !== helper || !typeArgs || typeArgs.length !== ownParams.length) {
      for (const tp of ownParams) this.unmappedParams.add(tp)
      return
    }
    for (let i = 0; i < ownParams.length; i++) {
      const tp = ownParams[i]!
      const list = this.substitutedParams.get(tp) ?? []
      list.push(typeArgs[i]!)
      this.substitutedParams.set(tp, list)
    }
  }

  protected substitutedArgs(type: TS.Type): readonly TS.Type[] | undefined {
    return type.flags & this.env.ts.TypeFlags.TypeParameter &&
      !this.unmappedParams.has(type) &&
      this.substitutedParams.has(type)
      ? this.substitutedParams.get(type)
      : undefined
  }

  protected expandTypeParam(
    member: TS.Type,
    seen: Set<TS.Type>,
    each: (arg: TS.Type, nextSeen: Set<TS.Type>) => boolean,
  ): boolean | undefined {
    const args = this.substitutedArgs(member)
    if (!args) return undefined
    if (seen.has(member)) return true
    const nextSeen = new Set(seen)
    nextSeen.add(member)
    return args.every((arg) => each(arg, nextSeen))
  }

  protected gatherFrom(targetFn: TS.FunctionLikeDeclaration, mode: M): void {
    walkFunctionReturns(this.env.ts, targetFn, (expr, stmt) => {
      if (expr) this.visitValue(expr, targetFn, mode)
      else if (stmt) this.onEmptyReturn(stmt, mode)
    })
  }

  protected followHelperCall(
    callExpr: TS.CallExpression,
    helper: TS.FunctionLikeDeclaration,
    _scopeFn: TS.Node | undefined,
    mode: M,
  ): void {
    if (this.shouldRecordTypeArgs(callExpr, helper, mode)) this.recordTypeArgs(callExpr, helper)
    if (this.markSeen(this.seenFns, helper, mode)) this.gatherFrom(helper, mode)
  }

  protected visitAssigned(nodes: readonly TS.Node[], fallbackScope: TS.Node | undefined, mode: M): void {
    for (const node of nodes) this.visitValue(node, enclosingFunction(this.env.ts, node) ?? fallbackScope, mode)
  }

  protected visitPropWrites(
    symbol: TS.Symbol | TS.Node,
    initSource: TS.Node | undefined,
    staticProps: readonly string[],
    scanScope: TS.Node | undefined,
    fallbackScope: TS.Node | undefined,
    mode: M,
  ): number {
    const initValues = initSource ? literalPropsAt(this.env, initSource, staticProps) : []
    const all = [...initValues, ...directPropWrites(this.env, symbol, staticProps, scanScope)]
    this.visitAssigned(all, fallbackScope, mode)
    return all.length
  }

  protected visitValue(expression: TS.Node, scopeFn: TS.Node | undefined, mode: M): void {
    const { ts } = this.env
    if (!this.markSeen(this.visited, expression, mode)) return
    if (ts.isParenthesizedExpression(expression) || (this.unwrapAwait && ts.isAwaitExpression(expression))) {
      this.visitValue(expression.expression, scopeFn, mode)
      return
    }
    if (isObjectFreeze(this.env, expression)) {
      this.visitValue(expression.arguments[0]!, scopeFn, mode)
      return
    }
    if (ts.isConditionalExpression(expression)) {
      this.visitValue(expression.whenTrue, scopeFn, mode)
      this.visitValue(expression.whenFalse, scopeFn, mode)
      return
    }
    if (ts.isBinaryExpression(expression)) {
      const op = expression.operatorToken.kind
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
        this.visitValue(expression.left, scopeFn, this.binaryLeftMode(op, mode))
        this.visitValue(expression.right, scopeFn, mode)
        return
      }
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.CommaToken) {
        if (op === ts.SyntaxKind.AmpersandAmpersandToken) this.onAndLeft(expression.left, mode)
        this.visitValue(expression.right, scopeFn, mode)
        return
      }
    }
    this.onValueNode(expression, mode)
    if (isTypeWrapper(ts, expression)) {
      this.visitValue(expression.expression, scopeFn, mode)
      return
    }
    this.visitAtom(expression, scopeFn, mode)
  }

  protected visitAtom(expression: TS.Node, scopeFn: TS.Node | undefined, mode: M): void {
    const { ts } = this.env
    if (this.onAtom(expression, scopeFn, mode)) return
    if (ts.isCallExpression(expression)) {
      const helper = calledFunction(this.env, expression.expression)
      if (!helper) this.onUnfollowedCall(expression, expression, mode)
      else this.followHelperCall(expression, helper, scopeFn, mode)
      return
    }
    if (ts.isNewExpression(expression)) {
      this.onUnfollowedCall(expression, expression, mode)
      return
    }
    const kept = constOf(this.env, expression)
    if (kept?.initializer) {
      const owner = enclosingFunction(ts, kept)
      this.onConstWithInit(expression, kept, owner, scopeFn)
      if (this.markSeen(this.seenConsts, kept, mode)) this.visitValue(kept.initializer, owner ?? scopeFn, mode)
      return
    }
    if (kept) {
      const sym = resolveAlias(this.env, symbolOfExpr(this.env, expression))
      this.onConstWithoutInit(expression, kept, sym, mode)
      return
    }
    if (ts.isIdentifier(expression)) this.followVar(expression, scopeFn, mode)
    else if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression))
      this.followProp(expression, scopeFn, mode)
    else this.recordLeafType(expression, mode)
  }

  protected followVar(expression: TS.Identifier, scopeFn: TS.Node | undefined, mode: M): void {
    const { ts, checker } = this.env
    const symbol = resolveAlias(this.env, symbolOfExpr(this.env, expression))
    const decl = symbol?.valueDeclaration
    if (!symbol || !decl) {
      this.recordLeafType(expression, mode)
      return
    }
    if (ts.isBindingElement(decl) && !isMutableDecl(this.env, decl)) {
      const info = bindingRootAndPath(this.env, decl)
      if (!info) this.recordLeafType(expression, mode, [checker.getTypeOfSymbolAtLocation(symbol, decl)])
      else this.followConstBinding(expression, symbol, decl, info, scopeFn, mode)
      return
    }
    if (isMutableDecl(this.env, decl)) this.followMutableVar(expression, symbol, decl, scopeFn, mode, false)
    else this.recordLeafType(expression, mode, [checker.getTypeOfSymbolAtLocation(symbol, decl)])
  }

  protected followMutableVar(
    expression: TS.Node,
    symbol: TS.Symbol,
    decl: TS.Node,
    scopeFn: TS.Node | undefined,
    mode: M,
    fromNamespace: boolean,
  ): void {
    const { ts } = this.env
    const owner = enclosingFunction(ts, decl)
    const local = !fromNamespace && this.isLocalScope(owner, scopeFn)
    const scanScope = local ? owner : (owner ?? decl.getSourceFile())
    if (!local && (!scanScope || isAmbientDecl(this.env, decl) || isExportedDecl(this.env, decl))) {
      this.onExternalMutableVar(expression, symbol, decl)
      return
    }
    const { values, opaque } = localAssignments(this.env, symbol, decl, scanScope)
    const ctx: MutableVarContext = { expression, symbol, decl, owner, local, scanScope, scopeFn, fromNamespace }
    if (!this.onMutableAssignments(ctx, values, opaque, mode) || !this.markSeen(this.seenVars, decl, mode)) return
    this.visitAssigned(values, owner ?? scopeFn, mode)
    if (ts.isBindingElement(decl)) this.followMutableBinding(ctx, decl, mode)
  }

  protected followProp(expression: TS.Node, scopeFn: TS.Node | undefined, mode: M): void {
    const { ts } = this.env
    const { root, segs } = extractAccessSegments(this.env, expression)
    const resolved = resolveAccessRoot(this.env, root, segs)
    if (!resolved) {
      this.followNonIdentifierProp(expression, root, segs, scopeFn, mode)
      return
    }
    if (!resolved.segs.length) {
      if (isMutableDecl(this.env, resolved.decl) && isTsSymbol(resolved.symbol))
        this.followMutableVar(expression, resolved.symbol, resolved.decl, scopeFn, mode, true)
      else this.onNamespaceProp(expression, resolved, scopeFn, mode)
      return
    }
    const { symbol, decl, ownerFn, segs: props } = resolved
    const staticProps = asStaticProps(props)
    const owner = ownerFn ?? enclosingFunction(ts, decl)
    const local = this.isLocalScope(owner, scopeFn)
    const initSource = ts.isObjectLiteralExpression(decl) ? decl : initializerOf(ts, decl)
    const scanScope = propScanScope(ts, local, ownerFn, decl, owner)
    const ctx: ResolvedPropAccess = {
      expression,
      root: root!,
      resolved,
      props,
      staticProps,
      owner,
      local,
      initSource,
      scanScope,
      scopeFn,
    }
    if (this.onPropBeforeContainer(ctx, mode)) return
    if (local && staticProps && isUnescapedLocalObject(this.env, symbol, decl, owner, props)) {
      if (!this.shouldVisitUnescapedLocalProp(ctx) || !this.markPropSeen(decl, props, mode)) return
      const initValues = initSource ? literalPropsAt(this.env, initSource, staticProps) : []
      if (!initValues.length) {
        if (this.strictMissingProp) this.fail('missing property', expression)
      } else {
        for (const initExpr of initValues) this.visitValue(initExpr, owner, mode)
      }
      return
    }
    this.followEscapedOrOuterProp(ctx, mode)
  }

  protected binaryLeftMode(_op: TS.SyntaxKind, mode: M): M {
    return mode
  }
  protected onAndLeft(_left: TS.Expression, _mode: M): void {}
  protected onEmptyReturn(_node: TS.ReturnStatement, _mode: M): void {}
  protected onValueNode(_expression: TS.Node, _mode: M): void {}
  protected onAtom(_expression: TS.Node, _scopeFn: TS.Node | undefined, _mode: M): boolean {
    return false
  }
  protected shouldRecordTypeArgs(_callExpr: TS.CallExpression, _helper: TS.FunctionLikeDeclaration, _mode: M): boolean {
    return true
  }
  protected abstract onUnfollowedCall(target: TS.CallExpression | TS.NewExpression, expression: TS.Node, mode: M): void
  protected onConstWithInit(
    _expression: TS.Node,
    _kept: TS.VariableDeclaration,
    _owner: TS.Node | undefined,
    _scopeFn: TS.Node | undefined,
  ): void {}
  protected onConstWithoutInit(
    expression: TS.Node,
    kept: TS.VariableDeclaration,
    sym: TS.Symbol | undefined,
    mode: M,
  ): void {
    this.recordLeafType(expression, mode, [
      sym ? this.env.checker.getTypeOfSymbolAtLocation(sym, kept) : this.env.checker.getTypeAtLocation(expression),
    ])
  }
  protected recordLeafType(_expression: TS.Node, _mode: M, _types?: TS.Type[]): void {}
  protected abstract followConstBinding(
    expression: TS.Identifier,
    symbol: TS.Symbol,
    decl: TS.BindingElement,
    info: BindingRootInfo,
    scopeFn: TS.Node | undefined,
    mode: M,
  ): void
  protected abstract onExternalMutableVar(expression: TS.Node, symbol: TS.Symbol, decl: TS.Node): void
  protected abstract onMutableAssignments(
    ctx: MutableVarContext,
    values: readonly TS.Expression[],
    opaque: boolean,
    mode: M,
  ): boolean
  protected abstract followMutableBinding(ctx: MutableVarContext, decl: TS.BindingElement, mode: M): void
  protected onNamespaceProp(
    _expression: TS.Node,
    _resolved: AccessRoot,
    _scopeFn: TS.Node | undefined,
    _mode: M,
  ): void {}
  protected onPropBeforeContainer(_ctx: ResolvedPropAccess, _mode: M): boolean {
    return false
  }
  protected shouldVisitUnescapedLocalProp(_ctx: ResolvedPropAccess): boolean {
    return true
  }
  protected abstract followNonIdentifierProp(
    expression: TS.Node,
    root: TS.Node | undefined,
    segs: readonly (string | undefined)[],
    scopeFn: TS.Node | undefined,
    mode: M,
  ): void
  protected abstract followEscapedOrOuterProp(ctx: ResolvedPropAccess, mode: M): void
}

const isConstAssertion = (ts: GraphEnv['ts'], node: TS.AsExpression): boolean =>
  ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName) && node.type.typeName.text === 'const'

/** Whether an expression (or its property-access chain) contains a non-`as const` type assertion that could lie about its runtime value. */
const hasUnsafeAssertion = (ts: GraphEnv['ts'], node: TS.Node): boolean => {
  let cur: TS.Node | undefined = node
  while (cur) {
    if (ts.isParenthesizedExpression(cur) || ts.isSatisfiesExpression(cur)) {
      cur = cur.expression
    } else if (ts.isAsExpression(cur)) {
      if (!isConstAssertion(ts, cur)) return true
      cur = cur.expression
    } else if (ts.isTypeAssertionExpression(cur) || ts.isNonNullExpression(cur)) {
      return true
    } else if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
      cur = cur.expression
    } else {
      return false
    }
  }
  return false
}

type ObjectAtInfo =
  | { readonly kind: 'expr'; readonly expr: TS.Expression; readonly overridden: boolean }
  | { readonly kind: 'getter'; readonly getter: TS.GetAccessorDeclaration; readonly overridden: boolean }
  | { readonly kind: 'none' }

const objectAtProp = (env: GraphEnv, obj: TS.ObjectLiteralExpression): ObjectAtInfo => {
  const { ts } = env
  let expr: TS.Expression | undefined
  let getter: TS.GetAccessorDeclaration | undefined
  let overridden = false
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
      const name = staticPropName(env, p.name)
      if (name === 'at') {
        expr = ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer
        getter = undefined
        overridden = false
      } else if (name === undefined && (expr || getter)) {
        overridden = true
      }
    } else if (ts.isGetAccessorDeclaration(p)) {
      const name = staticPropName(env, p.name)
      if (name === 'at') {
        getter = p
        expr = undefined
        overridden = false
      } else if (name === undefined && (expr || getter)) {
        overridden = true
      }
    } else if (expr || getter) {
      overridden = true
    }
  }
  if (expr) return { kind: 'expr', expr, overridden }
  if (getter) return { kind: 'getter', getter, overridden }
  return { kind: 'none' }
}

const RETURN_NORMAL = 0
const RETURN_CHANGE = 1
type ReturnMode = typeof RETURN_NORMAL | typeof RETURN_CHANGE

class ReturnReader extends BodyReader<ReturnMode> {
  readonly #host: ReadWrittenHost
  readonly #answering: boolean
  readonly #returned = new Set<TS.Node>()
  /** Of what is returned: changes an answer comes with, `const`s kept elsewhere, and unfollowed calls/constructors. */
  readonly #changes = new Set<TS.Node>()
  readonly #keptElsewhere = new Set<TS.Node>()
  readonly #unfollowedCalls = new Map<TS.Node, TS.CallExpression | TS.NewExpression>()
  readonly #declaredTypes = new Map<TS.Node, TS.Type[]>()
  protected override readonly unwrapAwait = true

  constructor(fn: TS.FunctionLikeDeclaration, host: ReadWrittenHost) {
    super(host.env, fn, RETURN_NORMAL)
    this.#host = host
    this.#answering = host.table === 'answers'
  }

  protected override fail(reason: string | undefined, node: TS.Node): void {
    const base = `could not statically read moves of ${where(this.#host.path, this.#host.on)}`
    this.#host.markAnywhere(reason ? `${base} (${reason})` : base, node)
  }

  run(): void {
    this.gatherFrom(this.fn, RETURN_NORMAL)
    const { ts, checker } = this.env
    for (const expression of this.#returned) {
      // What a type that is no object says is all there is; any other may be said of a value that is more.
      const mayBeMore = (type: TS.Type): boolean =>
        this.#keptElsewhere.has(expression) && !(type.flags & this.env.flags.tsPrimitive)
      const exprTypes = this.#declaredTypes.get(expression) ?? [checker.getTypeAtLocation(expression)]
      for (const made of exprTypes.flatMap((t) => unwrap(this.env, t))) {
        if (made.flags & ts.TypeFlags.Any) {
          this.fail('returns any', expression)
          continue
        }
        // An answer that comes with a change goes where the change does.
        const nextSym = made.getProperty('next')
        const withChange = Boolean(nextSym && made.getProperty('answer'))
        const change = this.#changes.has(expression)
          ? [made]
          : withChange && nextSym
            ? real(this.env, typeOf(this.env, nextSym))
            : this.#answering
              ? []
              : [made]
        if (!change.length && !withChange && mayBeMore(made)) {
          this.fail('value is declared elsewhere', expression)
        } else if (
          !change.length &&
          !withChange &&
          this.#unfollowedCalls.has(expression) &&
          mayCarryAnswered(this.env, made)
        ) {
          this.#host.markReliedOnCallType()
          if (this.#host.strict) this.#failUnfollowed(expression)
        } else if (
          !change.length &&
          !withChange &&
          this.#declaredTypes.has(expression) &&
          mayCarryAnswered(this.env, made)
        ) {
          this.fail(`type ${checker.typeToString(made)} could not be statically read`, expression)
        }
        for (const each of change) this.#recordChangeMoves(each, mayBeMore, expression)
      }
    }
  }

  #hasAnswerChange(exprType: TS.Type): boolean {
    return unwrap(this.env, exprType).some((made) => Boolean(made.getProperty('next') && made.getProperty('answer')))
  }

  protected override shouldRecordTypeArgs(
    callExpr: TS.CallExpression,
    helper: TS.FunctionLikeDeclaration,
    mode: ReturnMode,
  ): boolean {
    if (!this.#answering || mode === RETURN_CHANGE) return true
    const { checker } = this.env
    const sig = checker.getSignatureFromDeclaration(helper)
    return (
      this.#hasAnswerChange(checker.getTypeAtLocation(callExpr)) ||
      Boolean(sig && this.#hasAnswerChange(checker.getReturnTypeOfSignature(sig)))
    )
  }

  protected override onValueNode(expression: TS.Node, mode: ReturnMode): void {
    this.#returned.add(expression)
    if (mode === RETURN_CHANGE) this.#changes.add(expression)
  }

  protected override onAtom(expression: TS.Node, scopeFn: TS.Node | undefined): boolean {
    if (this.env.ts.isCallExpression(expression) && isAnswered(this.env, expression.expression, this.#host.library)) {
      if (expression.arguments[1]) this.visitValue(expression.arguments[1], scopeFn, RETURN_CHANGE)
      return true
    }
    return false
  }

  protected override onUnfollowedCall(target: TS.CallExpression | TS.NewExpression, expression: TS.Node): void {
    this.#unfollowedCalls.set(expression, target)
  }

  protected override onConstWithInit(
    expression: TS.Node,
    kept: TS.VariableDeclaration,
    owner: TS.Node | undefined,
    scopeFn: TS.Node | undefined,
  ): void {
    const { ts, checker } = this.env
    const sym = resolveAlias(
      this.env,
      ts.isIdentifier(expression) ? symbolOfExpr(this.env, expression) : checker.getSymbolAtLocation(expression),
    )
    const initBase = unwrapAssertions(ts, kept.initializer!)
    const immutablePrimitive = Boolean(initBase && isFreshPrimitive(this.env, initBase))
    if (
      sym &&
      !immutablePrimitive &&
      !(this.isLocalScope(owner, scopeFn) && isUnescapedLocalObject(this.env, sym, kept, owner, []))
    )
      this.#declaredTypes.set(expression, [checker.getTypeOfSymbolAtLocation(sym, kept)])
  }

  protected override onConstWithoutInit(
    expression: TS.Node,
    kept: TS.VariableDeclaration,
    sym: TS.Symbol | undefined,
  ): void {
    // Ambient `declare const` has no initializer in a VariableStatement; a `for (const x of ...)` loop binding is read by its declared symbol type.
    if (kept.parent?.parent && this.env.ts.isVariableStatement(kept.parent.parent)) this.#keptElsewhere.add(expression)
    else if (sym) this.#declaredTypes.set(expression, [this.env.checker.getTypeOfSymbolAtLocation(sym, kept)])
  }

  #hasAnyType(list: readonly TS.Type[]): boolean {
    return list.flatMap((t) => unwrap(this.env, t)).some((m) => Boolean(m.flags & this.env.ts.TypeFlags.Any))
  }

  #mayHideMove(exprType: TS.Type): boolean {
    return unwrap(this.env, exprType).some((made) => {
      const nextSym = made.getProperty('next')
      if (nextSym && made.getProperty('answer'))
        return real(this.env, typeOf(this.env, nextSym)).some((n) => !n.getProperty('at'))
      return !(made.flags & this.env.flags.tsPrimitive) && !made.getProperty('at')
    })
  }

  #propTypesOf(ctx: ResolvedPropAccess): { types: TS.Type[]; opaque: boolean; canHideMove: boolean } {
    const { symbol, decl, ownerFn, segs: props } = ctx.resolved
    const rootType = ownerFn
      ? thisRootType(this.env, ownerFn, decl, ctx.root)
      : this.env.checker.getTypeOfSymbolAtLocation(symbol as TS.Symbol, decl)
    const { types, opaque } = declaredPropTypes(this.env, rootType, props)
    return { types, opaque, canHideMove: opaque || !types.length || types.some((t) => this.#mayHideMove(t)) }
  }

  #followHelperReturnProps(
    expression: TS.Node,
    helper: TS.FunctionLikeDeclaration,
    props: readonly (string | undefined)[],
    staticProps: readonly string[] | undefined,
    mode: ReturnMode,
  ): void {
    const { ts } = this.env
    if (!this.markPropSeen(helper, props, mode)) return
    for (const ret of returnedExprsOf(this.env, helper)) {
      const lit = staticProps ? literalPropsAt(this.env, ret, staticProps) : []
      for (const p of lit) this.visitValue(p, helper, mode)
      const { base: retBase } = unwrapCallBase(this.env, ret)
      if (!retBase) continue
      if (!lit.length && (ts.isCallExpression(retBase) || ts.isNewExpression(retBase))) {
        this.#unfollowedCalls.set(expression, retBase)
        continue
      }
      const retResolved = resolveExprRoot(this.env, retBase)
      if (!retResolved || retResolved.segs.length) continue
      if (staticProps) {
        for (const w of directPropWrites(this.env, retResolved.symbol, staticProps, helper))
          this.visitValue(w, helper, mode)
      }
      if (lit.length) continue
      if (isAmbientDecl(this.env, retResolved.decl)) {
        this.#keptElsewhere.add(expression)
        continue
      }
      const init = initializerOf(ts, retResolved.decl)
      const unfollowed = init && asUnfollowedCall(this.env, unwrapCallBase(this.env, init).base)
      if (unfollowed) this.#unfollowedCalls.set(expression, unfollowed)
    }
  }

  #followContainerProps(
    expression: TS.Node,
    containerExpr: TS.Node,
    props: readonly (string | undefined)[],
    staticProps: readonly string[] | undefined,
    mode: ReturnMode,
    scopeFn: TS.Node | undefined,
    allowLit: boolean,
    seenContainers = new Set<TS.Node>(),
  ): void {
    const { ts } = this.env
    const { base } = unwrapCallBase(this.env, containerExpr)
    if (!base || seenContainers.has(base)) return
    seenContainers.add(base)
    if (ts.isCallExpression(base)) {
      const helper = calledFunction(this.env, base.expression)
      if (!helper) {
        this.#unfollowedCalls.set(expression, base)
        return
      }
      if (this.shouldRecordTypeArgs(base, helper, mode)) this.recordTypeArgs(base, helper)
      this.#followHelperReturnProps(expression, helper, props, staticProps, mode)
      return
    }
    if (ts.isNewExpression(base)) {
      this.#unfollowedCalls.set(expression, base)
      return
    }
    if (allowLit && staticProps) {
      const lits = literalPropsAt(this.env, base, staticProps)
      if (lits.length) {
        for (const p of lits) this.visitValue(p, scopeFn, mode)
        return
      }
    }
    const baseResolved = resolveExprRoot(this.env, base)
    if (!baseResolved) return
    if (isAmbientDecl(this.env, baseResolved.decl)) {
      this.#keptElsewhere.add(expression)
      return
    }
    if (baseResolved.segs.length) return
    const baseInit = initializerOf(ts, baseResolved.decl)
    if (baseInit) {
      this.#followContainerProps(
        expression,
        baseInit,
        props,
        staticProps,
        mode,
        enclosingFunction(ts, baseResolved.decl) ?? scopeFn,
        allowLit,
        seenContainers,
      )
    }
    if (staticProps)
      this.visitAssigned(directPropWrites(this.env, baseResolved.symbol, staticProps, scopeFn), scopeFn, mode)
  }

  protected override followConstBinding(
    expression: TS.Identifier,
    symbol: TS.Symbol,
    decl: TS.BindingElement,
    info: BindingRootInfo,
    scopeFn: TS.Node | undefined,
    mode: ReturnMode,
  ): void {
    const { rootDecl, props, defaults, isRest } = info
    const owner = enclosingFunction(this.env.ts, rootDecl)
    const local = this.isLocalScope(owner, scopeFn)
    const declared = this.env.checker.getTypeOfSymbolAtLocation(symbol, decl)
    const freshAndSafe = Boolean(
      local &&
      !isRest &&
      !defaults.length &&
      rootDecl.initializer &&
      isFreshContainer(this.env, rootDecl.initializer, props) &&
      !isBindingEscaped(this.env, symbol, owner, owner),
    )
    if (!freshAndSafe && !isPrimitiveOnlyType(this.env, declared)) this.#declaredTypes.set(expression, [declared])
    const rootInit = rootDecl.initializer
    if (rootInit) {
      const { base } = unwrapCallBase(this.env, rootInit)
      const unfollowed = asUnfollowedCall(this.env, base)
      if (unfollowed) this.#unfollowedCalls.set(expression, unfollowed)
      else if (base) {
        const baseResolved = resolveExprRoot(this.env, base)
        if (baseResolved && isAmbientDecl(this.env, baseResolved.decl)) this.#keptElsewhere.add(expression)
      }
    }
    if (!this.markSeen(this.seenConsts, decl, mode)) return
    for (const defExpr of defaults) this.visitValue(defExpr, owner ?? scopeFn, mode)
    if (rootInit && !isRest) {
      this.#followContainerProps(
        expression,
        rootInit,
        props,
        asStaticProps(props),
        mode,
        owner ?? scopeFn,
        this.#mayHideMove(declared),
      )
    }
  }

  protected override onExternalMutableVar(expression: TS.Node, symbol: TS.Symbol, decl: TS.Node): void {
    this.#declaredTypes.set(expression, [this.env.checker.getTypeOfSymbolAtLocation(symbol, decl)])
  }

  protected override onMutableAssignments(
    ctx: MutableVarContext,
    values: readonly TS.Expression[],
    opaque: boolean,
  ): boolean {
    const { ts, checker } = this.env
    const { expression, symbol, decl, owner, local, scanScope } = ctx
    const declared = checker.getTypeOfSymbolAtLocation(symbol, decl)
    if (!local) {
      const init = initializerOf(ts, decl)
      const freshInit = Boolean(init && isFreshContainer(this.env, init, []))
      const mutated =
        opaque ||
        values.length > (init ? 1 : 0) ||
        (!isPrimitiveOnlyType(this.env, declared) && (!freshInit || isBindingEscaped(this.env, symbol, scanScope)))
      if (mutated) this.#declaredTypes.set(expression, [declared])
      return false
    }
    const freshInit = Boolean(
      ts.isVariableDeclaration(decl) && decl.initializer && isFreshContainer(this.env, decl.initializer, []),
    )
    const escapedInPlace = ts.isParameter(decl)
      ? !isPrimitiveOnlyType(this.env, declared) &&
        (isBindingEscaped(this.env, symbol, owner, owner) || hasCallOrAwait(this.env, owner))
      : !isPrimitiveOnlyType(this.env, declared) && (!freshInit || isBindingEscaped(this.env, symbol, owner, owner))
    if (opaque || escapedInPlace) this.#declaredTypes.set(expression, [declared])
    return true
  }

  protected override followMutableBinding(ctx: MutableVarContext, decl: TS.BindingElement, mode: ReturnMode): void {
    const { expression, symbol, owner } = ctx
    const mayHide = this.#mayHideMove(this.env.checker.getTypeOfSymbolAtLocation(symbol, decl))
    const info = bindingRootAndPath(this.env, decl)
    if (info?.rootDecl.initializer && !info.isRest)
      this.#followContainerProps(
        expression,
        info.rootDecl.initializer,
        info.props,
        asStaticProps(info.props),
        mode,
        owner,
        mayHide,
      )
    for (const def of paramEnclosingDefaults(this.env, decl))
      this.#followContainerProps(expression, def.initializer, def.props, asStaticProps(def.props), mode, owner, mayHide)
  }

  protected override followNonIdentifierProp(
    expression: TS.Node,
    root: TS.Node | undefined,
    segs: readonly (string | undefined)[],
    scopeFn: TS.Node | undefined,
    mode: ReturnMode,
  ): void {
    const { checker } = this.env
    const { base, awaited } = unwrapCallBase(this.env, root)
    if (!base || !root) return
    const { types, opaque } = declaredPropsOf(this.env, exprTypesOf(this.env, base, awaited), segs)
    this.#followContainerProps(expression, root, segs, asStaticProps(segs), mode, scopeFn, true)
    if (types.length) this.#declaredTypes.set(expression, types)
    const alreadyAny = this.#hasAnyType(types.length ? types : [checker.getTypeAtLocation(expression)])
    if (!alreadyAny && (opaque || !types.length)) this.fail('property type could not be resolved', expression)
  }

  protected override shouldVisitUnescapedLocalProp(ctx: ResolvedPropAccess): boolean {
    return this.#propTypesOf(ctx).canHideMove
  }

  protected override followEscapedOrOuterProp(ctx: ResolvedPropAccess, mode: ReturnMode): void {
    const { checker } = this.env
    const { expression, resolved, props, staticProps, owner, local, initSource, scanScope, scopeFn } = ctx
    const { symbol, decl } = resolved
    const initValues = staticProps && initSource ? literalPropsAt(this.env, initSource, staticProps) : []
    const { types, opaque, canHideMove } = this.#propTypesOf(ctx)
    if (isAmbientDecl(this.env, decl)) this.#keptElsewhere.add(expression)
    if (!initValues.length && initSource) {
      const unfollowed = asUnfollowedCall(this.env, unwrapCallBase(this.env, initSource).base)
      if (unfollowed) this.#unfollowedCalls.set(expression, unfollowed)
    }
    if (types.length) this.#declaredTypes.set(expression, types)
    if (this.#hasAnyType(types.length ? types : [checker.getTypeAtLocation(expression)])) return
    if (opaque || !types.length) this.fail('property type could not be resolved', expression)
    if (!initValues.length && initSource && canHideMove)
      this.#followContainerProps(expression, initSource, props, staticProps, mode, owner ?? scopeFn, false)
    if (!staticProps || !this.markPropSeen(decl, props, mode)) return
    if (local) {
      this.visitAssigned([...initValues, ...directPropWrites(this.env, symbol, staticProps, scanScope)], owner, mode)
      return
    }
    if (!canHideMove) return
    const writes = directPropWrites(this.env, symbol, staticProps, scopeFn)
    if (this.fn !== scopeFn) writes.push(...directPropWrites(this.env, symbol, staticProps, this.fn))
    const outerScope = owner ?? decl.getSourceFile()
    if (outerScope && !isWithin(scopeFn, outerScope))
      writes.push(...directPropWrites(this.env, symbol, staticProps, outerScope))
    this.visitAssigned([...initValues, ...writes], scopeFn, mode)
  }

  #recordAtType(type: TS.Type, expr: TS.Node, seen = new Set<TS.Type>()): void {
    const { checker } = this.env
    const { path, on } = this.#host
    for (const member of real(this.env, type)) {
      if (member.isStringLiteral()) {
        this.#host.addMove(member.value)
        continue
      }
      if (this.expandTypeParam(member, seen, (arg, next) => (this.#recordAtType(arg, expr, next), true)) === undefined)
        this.#host.markAnywhere(
          `dynamic move target in ${where(path, on)} (at is ${checker.typeToString(member)})`,
          expr,
        )
    }
  }

  #recordAtTypes(type: TS.Type, expr: TS.Node, awaited: boolean): void {
    const list = awaited ? unwrap(this.env, type) : [type]
    for (const t of list) this.#recordAtType(t, expr)
  }

  #hasDynamicAtMember(type: TS.Type, awaited: boolean, seen = new Set<TS.Type>()): boolean {
    const list = awaited ? unwrap(this.env, type) : real(this.env, type)
    for (const member of list) {
      if (member.isStringLiteral()) continue
      if (!this.expandTypeParam(member, seen, (arg, next) => !this.#hasDynamicAtMember(arg, false, next))) return true
    }
    return false
  }

  #gatherAtFrom(targetFn: TS.FunctionLikeDeclaration, seen: Set<TS.Node>, awaited = false): void {
    if (!targetFn.body || seen.has(targetFn)) return
    const nextSeen = new Set(seen)
    nextSeen.add(targetFn)
    walkFunctionReturns(this.env.ts, targetFn, (expr) => {
      if (expr) this.#recordAtExpr(expr, targetFn, nextSeen, awaited)
    })
  }

  #recordAtDeclaredProps(
    rootTypes: readonly TS.Type[],
    props: readonly (string | undefined)[],
    expr: TS.Node,
    awaited: boolean,
  ): void {
    const { types, opaque } = declaredPropsOf(this.env, rootTypes, props)
    if (opaque || !types.length) {
      this.fail('property type could not be resolved', expr)
      return
    }
    for (const t of types) this.#recordAtTypes(t, expr, awaited)
  }

  #recordAtRootBaseProps(
    base: TS.Node | undefined,
    rootAwaited: boolean,
    props: readonly (string | undefined)[],
    expr: TS.Node,
    awaited: boolean,
  ): void {
    if (!base) {
      this.fail('property type could not be resolved', expr)
      return
    }
    this.#recordAtDeclaredProps(exprTypesOf(this.env, base, rootAwaited), props, expr, awaited)
  }

  #recordAtCall(expr: TS.CallExpression | TS.NewExpression, seen: Set<TS.Node>, awaited: boolean): void {
    const { ts, checker } = this.env
    const callType = checker.getTypeAtLocation(expr)
    const helper = ts.isCallExpression(expr) ? calledFunction(this.env, expr.expression) : undefined
    if (helper) this.recordTypeArgs(expr as TS.CallExpression, helper)
    if (this.#hasDynamicAtMember(callType, awaited)) {
      this.#recordAtTypes(callType, expr, awaited)
      return
    }
    if (helper) {
      this.#gatherAtFrom(helper, seen, awaited)
      return
    }
    this.#host.markReliedOnCallType()
    if (this.#host.strict) this.fail(`unfollowed call ${callLabel(ts, expr)}`, expr)
    else this.#recordAtTypes(callType, expr, awaited)
  }

  #recordAtConstBinding(
    expr: TS.Identifier,
    symbol: TS.Symbol,
    decl: TS.BindingElement,
    scopeFn: TS.Node | undefined,
    seen: Set<TS.Node>,
    awaited: boolean,
  ): void {
    const { ts, checker } = this.env
    const info = bindingRootAndPath(this.env, decl)
    if (!info) {
      this.#recordAtTypes(checker.getTypeOfSymbolAtLocation(symbol, decl), expr, awaited)
      return
    }
    const owner = enclosingFunction(ts, info.rootDecl) ?? scopeFn
    for (const defExpr of info.defaults) this.#recordAtExpr(defExpr, owner, seen, awaited)
    const rootInit = info.rootDecl.initializer
    const staticProps = !info.isRest ? asStaticProps(info.props) : undefined
    if (rootInit && staticProps) {
      const walked = literalPropsAtAny(this.env, rootInit, staticProps)
      if (walked.complete && walked.nodes.length) {
        for (const node of walked.nodes) this.#recordAtExpr(node, owner, seen, awaited)
        return
      }
      if (hasUnsafeAssertion(ts, rootInit)) {
        const { base, awaited: rootAwaited } = unwrapCallBase(this.env, rootInit)
        this.#recordAtRootBaseProps(base, rootAwaited, info.props, expr, awaited)
        return
      }
    }
    this.#recordAtTypes(checker.getTypeAtLocation(expr), expr, awaited)
  }

  #recordAtIdent(expr: TS.Identifier, scopeFn: TS.Node | undefined, seen: Set<TS.Node>, awaited: boolean): void {
    const { ts, checker } = this.env
    const symbol = resolveAlias(this.env, symbolOfExpr(this.env, expr))
    const decl = symbol?.valueDeclaration
    if (!symbol || !decl) {
      this.#recordAtTypes(checker.getTypeAtLocation(expr), expr, awaited)
      return
    }
    if (ts.isBindingElement(decl) && !isMutableDecl(this.env, decl)) {
      this.#recordAtConstBinding(expr, symbol, decl, scopeFn, seen, awaited)
      return
    }
    if (!isMutableDecl(this.env, decl)) {
      this.#recordAtTypes(checker.getTypeAtLocation(expr), expr, awaited)
      return
    }
    const pInfo = paramBindingPath(this.env, decl)
    if (pInfo) {
      const { values, opaque } = localAssignments(this.env, symbol, decl, pInfo.owner)
      if (opaque || values.length) {
        this.#recordAtTypes(checker.getTypeOfSymbolAtLocation(symbol, decl), expr, awaited)
        for (const v of values) this.#recordAtExpr(v, pInfo.owner, seen, awaited)
      } else {
        this.#recordAtTypes(checker.getTypeAtLocation(expr), expr, awaited)
      }
      return
    }
    const owner = enclosingFunction(ts, decl)
    const local = this.isLocalScope(owner, scopeFn)
    const scanScope = local ? owner : (owner ?? decl.getSourceFile())
    if (!local && (isAmbientDecl(this.env, decl) || isExportedDecl(this.env, decl) || !scanScope)) {
      this.#recordAtTypes(checker.getTypeOfSymbolAtLocation(symbol, decl), expr, awaited)
      return
    }
    const { values, opaque } = localAssignments(this.env, symbol, decl, scanScope)
    if (ts.isBindingElement(decl)) this.#recordAtConstBinding(expr, symbol, decl, scopeFn, seen, awaited)
    else if (opaque || !values.length)
      this.#recordAtTypes(checker.getTypeOfSymbolAtLocation(symbol, decl), expr, awaited)
    for (const v of values) this.#recordAtExpr(v, owner ?? scopeFn, seen, awaited)
  }

  #recordAtUnresolvedProp(
    expr: TS.PropertyAccessExpression | TS.ElementAccessExpression,
    root: TS.Node | undefined,
    segs: readonly (string | undefined)[],
    scopeFn: TS.Node | undefined,
    seen: Set<TS.Node>,
    awaited: boolean,
  ): void {
    const { ts, checker } = this.env
    const { base, awaited: rootAwaited } = unwrapCallBase(this.env, root)
    const staticProps = asStaticProps(segs)
    if (base && staticProps) {
      const walked = literalPropsAtAny(this.env, base, staticProps)
      if (walked.complete && walked.nodes.length) {
        for (const node of walked.nodes) this.#recordAtExpr(node, scopeFn, seen, awaited)
        return
      }
    }
    if (!hasUnsafeAssertion(ts, expr)) {
      this.#recordAtTypes(checker.getTypeAtLocation(expr), expr, awaited)
      return
    }
    this.#recordAtRootBaseProps(base, rootAwaited, segs, expr, awaited)
  }

  #recordAtProp(
    expr: TS.PropertyAccessExpression | TS.ElementAccessExpression,
    scopeFn: TS.Node | undefined,
    seen: Set<TS.Node>,
    awaited: boolean,
  ): void {
    const { ts, checker } = this.env
    const { root, segs } = extractAccessSegments(this.env, expr)
    const resolved = resolveAccessRoot(this.env, root, segs)
    if (!resolved) {
      this.#recordAtUnresolvedProp(expr, root, segs, scopeFn, seen, awaited)
      return
    }
    if (!resolved.segs.length) {
      this.#recordAtTypes(checker.getTypeOfSymbolAtLocation(resolved.symbol as TS.Symbol, resolved.decl), expr, awaited)
      return
    }
    const { symbol, decl, ownerFn, segs: props } = resolved
    const propStatic = asStaticProps(props)
    const owner = ownerFn ?? enclosingFunction(ts, decl)
    const local = this.isLocalScope(owner, scopeFn)
    const initSource = ts.isObjectLiteralExpression(decl) ? decl : initializerOf(ts, decl)
    const scanScope = propScanScope(ts, local, ownerFn, decl, owner)
    if (propStatic && initSource && isPropContainerSafe(this.env, symbol, decl, scanScope, props, true)) {
      const walked = literalPropsAtAny(this.env, initSource, propStatic)
      if (walked.complete && walked.nodes.length) {
        const writes = directPropWrites(this.env, symbol, propStatic, scanScope)
        for (const node of [...walked.nodes, ...writes])
          this.#recordAtExpr(node, enclosingFunction(ts, node) ?? owner ?? scopeFn, seen, awaited)
        return
      }
    }
    if (ts.isBindingElement(decl)) {
      const info = bindingRootAndPath(this.env, decl)
      if (info?.rootDecl.initializer && !info.isRest && hasUnsafeAssertion(ts, info.rootDecl.initializer)) {
        const { base, awaited: rootAwaited } = unwrapCallBase(this.env, info.rootDecl.initializer)
        this.#recordAtRootBaseProps(base, rootAwaited, [...info.props, ...props], expr, awaited)
        return
      }
    }
    const unsafe = hasUnsafeAssertion(ts, expr)
    if (
      !unsafe &&
      ts.isParameter(decl) &&
      local &&
      isTsSymbol(symbol) &&
      !isBindingEscaped(this.env, symbol, owner, owner) &&
      !hasCallOrAwait(this.env, owner)
    ) {
      this.#recordAtTypes(checker.getTypeAtLocation(expr), expr, awaited)
      return
    }
    const rootType = ownerFn
      ? thisRootType(this.env, ownerFn, decl, root!)
      : checker.getTypeOfSymbolAtLocation(symbol as TS.Symbol, decl)
    this.#recordAtDeclaredProps([rootType], props, expr, awaited)
    if (propStatic) {
      const initNodes = initSource ? literalPropsAt(this.env, initSource, propStatic) : []
      const writes = directPropWrites(this.env, symbol, propStatic, scanScope)
      for (const node of [...initNodes, ...writes])
        this.#recordAtExpr(node, enclosingFunction(ts, node) ?? owner ?? scopeFn, seen, awaited)
    }
  }

  #recordAtExpr(expr: TS.Node, scopeFn: TS.Node | undefined, seen = new Set<TS.Node>(), awaited = false): void {
    const { ts, checker } = this.env
    if (seen.has(expr)) return
    const nextSeen = new Set(seen)
    nextSeen.add(expr)
    if (ts.isAwaitExpression(expr)) {
      this.#recordAtExpr(expr.expression, scopeFn, nextSeen, true)
      return
    }
    if (ts.isParenthesizedExpression(expr) || isTypeWrapper(ts, expr)) {
      this.#recordAtExpr(expr.expression, scopeFn, nextSeen, awaited)
      return
    }
    if (ts.isStringLiteralLike(expr)) {
      this.#host.addMove(expr.text)
      return
    }
    if (ts.isConditionalExpression(expr)) {
      this.#recordAtExpr(expr.whenTrue, scopeFn, nextSeen, awaited)
      this.#recordAtExpr(expr.whenFalse, scopeFn, nextSeen, awaited)
      return
    }
    if (ts.isBinaryExpression(expr)) {
      const op = expr.operatorToken.kind
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
        this.#recordAtExpr(expr.left, scopeFn, nextSeen, awaited)
        this.#recordAtExpr(expr.right, scopeFn, nextSeen, awaited)
        return
      }
      if (op === ts.SyntaxKind.CommaToken || op === ts.SyntaxKind.AmpersandAmpersandToken) {
        this.#recordAtExpr(expr.right, scopeFn, nextSeen, awaited)
        return
      }
    }
    if (ts.isCallExpression(expr) || ts.isNewExpression(expr)) {
      this.#recordAtCall(expr, nextSeen, awaited)
      return
    }
    if (ts.isTemplateExpression(expr) && expr.templateSpans.some((s) => hasUnsafeAssertion(ts, s.expression))) {
      this.fail('cast template expression in at', expr)
      return
    }
    const kept = constOf(this.env, expr)
    if (kept?.initializer) {
      this.#recordAtExpr(kept.initializer, enclosingFunction(ts, kept) ?? scopeFn, nextSeen, awaited)
      return
    }
    if (kept) {
      const sym = resolveAlias(
        this.env,
        ts.isIdentifier(expr) ? symbolOfExpr(this.env, expr) : checker.getSymbolAtLocation(expr),
      )
      this.#recordAtTypes(
        sym ? checker.getTypeOfSymbolAtLocation(sym, kept) : checker.getTypeAtLocation(expr),
        expr,
        awaited,
      )
      return
    }
    if (ts.isIdentifier(expr)) {
      this.#recordAtIdent(expr, scopeFn, nextSeen, awaited)
      return
    }
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      this.#recordAtProp(expr, scopeFn, nextSeen, awaited)
      return
    }
    this.#recordAtTypes(checker.getTypeAtLocation(expr), expr, awaited)
  }

  #failUnfollowed(expr: TS.Node): void {
    this.fail(`unfollowed call ${callLabel(this.env.ts, this.#unfollowedCalls.get(expr) ?? expr)}`, expr)
  }

  #recordChangeMoves(
    each: TS.Type,
    mayBeMore: (type: TS.Type) => boolean,
    expr: TS.Node,
    seen = new Set<TS.Type>(),
  ): void {
    const { ts, checker } = this.env
    if (each.flags & ts.TypeFlags.Any) {
      this.fail('returns any', expr)
      return
    }
    const expanded = this.expandTypeParam(each, seen, (arg, next) => {
      for (const sub of unwrap(this.env, arg)) this.#recordChangeMoves(sub, mayBeMore, expr, next)
      return true
    })
    if (expanded !== undefined) return
    if (ts.isObjectLiteralExpression(expr)) {
      const ownAt = objectAtProp(this.env, expr)
      if (ownAt.kind === 'expr') {
        this.#recordAtExpr(ownAt.expr, enclosingFunction(ts, expr))
        if (!ownAt.overridden) return
      } else if (ownAt.kind === 'getter' && ownAt.getter.body) {
        this.#gatherAtFrom(ownAt.getter, new Set())
        if (!ownAt.overridden) return
      }
    }
    const next = each.getProperty('at')
    if (next) {
      this.#recordAtType(typeOf(this.env, next), expr)
      return
    }
    const strIdx = checker.getIndexTypeOfType(each, ts.IndexKind.String)
    const strMembers = strIdx ? stringableMembers(this.env, strIdx) : []
    if (strMembers.length) {
      for (const sm of strMembers) this.#recordAtType(sm, expr)
      return
    }
    if (this.#declaredTypes.has(expr) && isOpaqueLeaf(this.env, each)) {
      this.fail(`type ${checker.typeToString(each)} could not be statically read`, expr)
      return
    }
    if (mayBeMore(each)) {
      this.fail('value is declared elsewhere', expr)
    } else if (this.#unfollowedCalls.has(expr) && !(each.flags & this.env.flags.tsPrimitive)) {
      this.#host.markReliedOnCallType()
      if (this.#host.strict) this.#failUnfollowed(expr)
    }
  }
}

/**
 * Where a handler goes by what its function returns. The type of what it returns may say less than the values do,
 * whether it is given or worked out from them (of two values, one with a move and one that is the same without it, the
 * type worked out is the one without), and a move it leaves out is still made. Each value returned is read for itself:
 * each one a return may be, under a type it is said to be, what a `const` it names was given (in this file or
 * another), what a local mutable variable is assigned (including inside closures), and what a helper function written
 * in source returns. A `const` whose value is not written where it can be read (one only declared) may be more than
 * its type says: it goes where its type says, and anywhere where its type does not say. What a function inside it
 * returns is not what it returns. What one of `answers` returns is its answer, and goes somewhere only as an answer
 * that comes with a change: the change `answered` is given is read as a value returned is.
 */
export const readWritten = (fn: TS.FunctionLikeDeclaration, host: ReadWrittenHost): void => {
  new ReturnReader(fn, host).run()
}

const INITIAL_TRUTHY = 0
const INITIAL_NON_NULLISH = 1
const INITIAL_EXACT = 2
type InitialMode = typeof INITIAL_TRUTHY | typeof INITIAL_NON_NULLISH | typeof INITIAL_EXACT

const literalTruthiness = (env: GraphEnv, m: TS.Type): 'truthy' | 'falsy' | 'unknown' => {
  const { ts, checker } = env
  if (m.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void)) return 'falsy'
  if (m.isStringLiteral()) return m.value === '' ? 'falsy' : 'truthy'
  if (m.isNumberLiteral()) return m.value === 0 || Number.isNaN(m.value) ? 'falsy' : 'truthy'
  if (m.flags & ts.TypeFlags.BigIntLiteral)
    return (m as TS.BigIntLiteralType).value.base10Value === '0' ? 'falsy' : 'truthy'
  if (m.flags & ts.TypeFlags.BooleanLiteral) return checker.typeToString(m) === 'true' ? 'truthy' : 'falsy'
  return 'unknown'
}

const filterInitialMembers = (env: GraphEnv, type: TS.Type, mode: InitialMode): TS.Type[] => {
  const { ts } = env
  return members(type).filter((m) => {
    if (m.flags & ts.TypeFlags.Never) return false
    if (mode === INITIAL_EXACT) return true
    if (mode === INITIAL_NON_NULLISH)
      return !(m.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void))
    return literalTruthiness(env, m) !== 'falsy'
  })
}

type StmtOutcome = 'terminates' | 'fallthrough' | 'break' | 'continue' | 'labeled'

const mergeBranchOutcomes = (a: StmtOutcome, b: StmtOutcome): StmtOutcome => {
  if (a === 'terminates' && b === 'terminates') return 'terminates'
  if (a === 'labeled' || b === 'labeled') return 'labeled'
  if (a === 'continue' || b === 'continue') return 'continue'
  if (a === 'break' || b === 'break') return 'break'
  return 'fallthrough'
}

const stmtOutcome = (ts: GraphEnv['ts'], stmt: TS.Statement): StmtOutcome => {
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return 'terminates'
  if (ts.isBreakStatement(stmt)) return stmt.label ? 'labeled' : 'break'
  if (ts.isContinueStatement(stmt)) return stmt.label ? 'labeled' : 'continue'
  if (ts.isLabeledStatement(stmt)) return stmtOutcome(ts, stmt.statement)
  if (ts.isBlock(stmt)) {
    for (const s of stmt.statements) {
      const out = stmtOutcome(ts, s)
      if (out !== 'fallthrough') return out
    }
    return 'fallthrough'
  }
  if (ts.isIfStatement(stmt)) {
    const thenOut = stmtOutcome(ts, stmt.thenStatement)
    if (!stmt.elseStatement)
      return thenOut === 'labeled' || thenOut === 'continue' || thenOut === 'break' ? thenOut : 'fallthrough'
    return mergeBranchOutcomes(thenOut, stmtOutcome(ts, stmt.elseStatement))
  }
  if (ts.isTryStatement(stmt)) {
    if (stmt.finallyBlock) {
      const finOut = stmtOutcome(ts, stmt.finallyBlock)
      if (finOut !== 'fallthrough') return finOut
    }
    const tryOut = stmtOutcome(ts, stmt.tryBlock)
    return stmt.catchClause ? mergeBranchOutcomes(tryOut, stmtOutcome(ts, stmt.catchClause.block)) : tryOut
  }
  if (
    ts.isWhileStatement(stmt) ||
    ts.isDoStatement(stmt) ||
    ts.isForStatement(stmt) ||
    ts.isForInStatement(stmt) ||
    ts.isForOfStatement(stmt)
  ) {
    return stmtOutcome(ts, stmt.statement) === 'labeled' ? 'labeled' : 'fallthrough'
  }
  if (ts.isSwitchStatement(stmt)) {
    const clauses = stmt.caseBlock.clauses
    let hasDefault = false
    let nextTerminates = false
    let fallsThrough = false
    let hasContinue = false
    for (let i = clauses.length - 1; i >= 0; i--) {
      const clause = clauses[i]!
      if (ts.isDefaultClause(clause)) hasDefault = true
      let out: StmtOutcome = 'fallthrough'
      for (const s of clause.statements) {
        out = stmtOutcome(ts, s)
        if (out !== 'fallthrough') break
      }
      if (out === 'labeled') return 'labeled'
      if (out === 'continue') {
        hasContinue = true
        nextTerminates = false
      } else if (out === 'break') {
        fallsThrough = true
        nextTerminates = false
      } else if (out === 'terminates') {
        nextTerminates = true
      } else if (!nextTerminates) {
        fallsThrough = true
      }
    }
    if (hasContinue) return 'continue'
    return !fallsThrough && hasDefault && nextTerminates ? 'terminates' : 'fallthrough'
  }
  return 'fallthrough'
}

const stripSafeWrappers = (ts: GraphEnv['ts'], node: TS.Node): TS.Node => {
  let cur = node
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    (ts.isAsExpression(cur) && isConstAssertion(ts, cur))
  ) {
    cur = cur.expression
  }
  return cur
}

const hasSpreadUpTo = (ts: GraphEnv['ts'], call: TS.CallExpression, argIndex: number): boolean => {
  const limit = Math.min(call.arguments.length, argIndex + 1)
  for (let i = 0; i < limit; i++) if (ts.isSpreadElement(call.arguments[i]!)) return true
  return false
}

const toStrictSteps = (props: readonly (string | undefined)[]): StrictPropStep[] => props.map((prop) => ({ prop }))

const strictStepsOf = (env: GraphEnv, node: TS.Node, count: number): StrictPropStep[] => {
  const { ts } = env
  const steps: StrictPropStep[] = []
  let cur = unwrapAssertions(ts, node)
  while (cur) {
    if (ts.isPropertyAccessExpression(cur)) {
      steps.push({ prop: cur.name.text, optional: Boolean(cur.questionDotToken), inChain: ts.isOptionalChain(cur) })
      cur = unwrapAssertions(ts, cur.expression)
    } else if (ts.isElementAccessExpression(cur)) {
      steps.push({
        prop: staticElementKey(env, cur.argumentExpression),
        optional: Boolean(cur.questionDotToken),
        inChain: ts.isOptionalChain(cur),
      })
      cur = unwrapAssertions(ts, cur.expression)
    } else break
  }
  return steps.reverse().slice(steps.length - count)
}

type HelperParamRead = {
  readonly owner: TS.FunctionLikeDeclaration
  readonly argIndex: number
  readonly props: readonly StrictPropStep[]
  readonly hasOwnDefault: boolean
  readonly leafHasDefault: boolean
  readonly expr: TS.Node
  readonly mode: InitialMode
}

type KeyHelperParam = {
  readonly owner: TS.FunctionLikeDeclaration
  readonly argIndex: number
  readonly props: readonly StrictPropStep[]
  readonly hasOwnDefault: boolean
}

type DynamicKeyCheck = {
  readonly argExpr: TS.Expression
  readonly keys: ReadonlySet<string>
  readonly isArray: boolean
  readonly expr: TS.Node
  mode: InitialMode
}

type ParamCheck = {
  readonly mode: InitialMode
  readonly type: (t: TS.Type) => boolean
  readonly expr: (arg: TS.Node, seen: Set<TS.Node>) => boolean
}

const MAX_HELPER_PROP_CHAIN = 16

const isAsyncOrGenerator = (ts: GraphEnv['ts'], fn: TS.FunctionLikeDeclaration): boolean =>
  Boolean(
    fn.asteriskToken ||
    (ts.canHaveModifiers(fn) && ts.getModifiers(fn)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)),
  )

const dynamicArgExprs = (env: GraphEnv, node: TS.Node): Array<TS.Expression | undefined> => {
  const { ts } = env
  const args: Array<TS.Expression | undefined> = []
  let cur = unwrapAssertions(ts, node)
  while (cur) {
    if (ts.isPropertyAccessExpression(cur)) {
      args.push(undefined)
      cur = unwrapAssertions(ts, cur.expression)
    } else if (ts.isElementAccessExpression(cur)) {
      args.push(staticElementKey(env, cur.argumentExpression) === undefined ? cur.argumentExpression : undefined)
      cur = unwrapAssertions(ts, cur.expression)
    } else break
  }
  return args.reverse()
}

class InitialReader extends BodyReader<InitialMode> {
  readonly #host: ReadInitialHost
  readonly #emptyReturns = new Map<TS.Node, InitialMode>()
  readonly #falsyChecks = new Map<TS.Node, InitialMode>()
  readonly #toResolve = new Map<TS.Node, { mode: InitialMode; types?: TS.Type[] }>()
  readonly #helperCalls = new Map<
    TS.FunctionLikeDeclaration,
    Array<{ readonly call: TS.CallExpression; readonly scopeFn: TS.Node | undefined }>
  >()
  readonly #helperParamReads: HelperParamRead[] = []
  readonly #seenHelperParamReads = new Map<TS.FunctionLikeDeclaration, Map<string, InitialMode>>()
  readonly #resolvedParamSites = new Map<HelperParamRead, Set<TS.CallExpression>>()
  readonly #dynamicKeyChecks: DynamicKeyCheck[] = []
  protected override readonly strictMissingProp = true

  constructor(fn: TS.FunctionLikeDeclaration, host: ReadInitialHost) {
    super(host.env, fn, INITIAL_EXACT)
    this.#host = host
  }

  protected override fail(reason: string | undefined, node: TS.Node): void {
    const base = `could not statically read ${where(this.#host.path, 'initial')}`
    this.#host.markAny(reason ? `${base} (${reason})` : base, node)
  }

  run(): void {
    const { ts, checker } = this.env
    // Phase 1: gather all returned expressions, calls, bindings, helper-param reads, and generic type arguments.
    this.gatherFrom(this.fn, INITIAL_EXACT)
    this.#drainHelperParamReads()
    // Phase 2: resolve all collected types and control-flow checks once all `substitutedParams` and `#helperCalls` are known.
    for (const [fn, mode] of this.seenFns) {
      if (isAsyncOrGenerator(ts, fn)) this.fail('async or generator function', fn)
      else if (!fn.body) this.fail(undefined, fn)
      else if (mode === INITIAL_EXACT && ts.isBlock(fn.body) && stmtOutcome(ts, fn.body) !== 'terminates')
        this.fail('may return undefined', fn)
    }
    for (const [node, mode] of this.#emptyReturns) {
      if (mode === INITIAL_EXACT) this.fail('empty return', node)
    }
    for (const [lhs, mode] of this.#falsyChecks) {
      if (mode !== INITIAL_TRUTHY && this.#exprMayBeFalsy(lhs, mode)) this.fail('falsy && operand', lhs)
    }
    for (const check of this.#dynamicKeyChecks) {
      if (!this.#keyExprSafe(check.argExpr, check)) this.fail('dynamic key may be missing', check.expr)
    }
    for (const [expr, entry] of this.#toResolve) {
      const types = entry.types ?? [checker.getTypeAtLocation(expr)]
      for (const t of types) this.#recordType(t, expr, entry.mode)
    }
  }

  protected override recordLeafType(expr: TS.Node, mode: InitialMode, types?: TS.Type[]): void {
    const prev = this.#toResolve.get(expr)
    if (!prev) {
      this.#toResolve.set(expr, types ? { mode, types: [...types] } : { mode })
      return
    }
    prev.mode = stricterMode(prev.mode, mode)
    if (types) prev.types = prev.types ? [...prev.types, ...types] : [...types]
  }

  protected override binaryLeftMode(op: TS.SyntaxKind, mode: InitialMode): InitialMode {
    if (op === this.env.ts.SyntaxKind.BarBarToken) return INITIAL_TRUTHY
    return mode === INITIAL_TRUTHY ? INITIAL_TRUTHY : INITIAL_NON_NULLISH
  }

  protected override onAndLeft(left: TS.Expression, mode: InitialMode): void {
    if (mode !== INITIAL_TRUTHY) this.#falsyChecks.set(left, stricterMode(this.#falsyChecks.get(left), mode))
  }

  protected override onEmptyReturn(node: TS.ReturnStatement, mode: InitialMode): void {
    this.#emptyReturns.set(node, stricterMode(this.#emptyReturns.get(node), mode))
  }

  protected override onAtom(expression: TS.Node, _scopeFn: TS.Node | undefined, mode: InitialMode): boolean {
    if (!this.env.ts.isStringLiteralLike(expression)) return false
    if (!(mode === INITIAL_TRUTHY && expression.text === '')) this.#host.addInitial(expression.text, expression)
    return true
  }

  protected override followHelperCall(
    callExpr: TS.CallExpression,
    helper: TS.FunctionLikeDeclaration,
    scopeFn: TS.Node | undefined,
    mode: InitialMode,
  ): void {
    this.#recordHelperCall(helper, callExpr, scopeFn)
    super.followHelperCall(callExpr, helper, scopeFn, mode)
  }

  protected override onUnfollowedCall(
    target: TS.CallExpression | TS.NewExpression,
    expression: TS.Node,
    mode: InitialMode,
  ): void {
    this.#host.markReliedOnCallType()
    if (this.#host.strict) this.fail(`unfollowed call ${callLabel(this.env.ts, target)}`, expression)
    else this.recordLeafType(expression, mode)
  }

  protected override followConstBinding(
    expression: TS.Identifier,
    _symbol: TS.Symbol,
    decl: TS.BindingElement,
    info: BindingRootInfo,
    scopeFn: TS.Node | undefined,
    mode: InitialMode,
  ): void {
    if (this.markSeen(this.seenConsts, decl, mode)) {
      this.#followBindingSource(
        expression,
        info,
        enclosingFunction(this.env.ts, info.rootDecl) ?? scopeFn,
        mode,
        Boolean(decl.initializer),
      )
    }
  }

  protected override onExternalMutableVar(expression: TS.Node): void {
    this.fail('external mutable binding', expression)
  }

  protected override onMutableAssignments(
    ctx: MutableVarContext,
    values: readonly TS.Expression[],
    opaque: boolean,
    mode: InitialMode,
  ): boolean {
    const { ts, checker } = this.env
    const { expression, decl, owner, local, fromNamespace } = ctx
    const pInfo = fromNamespace ? undefined : paramBindingPath(this.env, decl)
    if (pInfo && (pInfo.hasEnclosingDefault || pInfo.isRest)) {
      this.fail(pInfo.isRest ? 'rest parameter binding' : 'parameter default binding', expression)
      return false
    }
    if (opaque || (!local && !values.length && !pInfo && !ts.isBindingElement(decl))) {
      this.fail(local ? 'opaque assignment' : 'opaque outer binding', expression)
      return false
    }
    if (!fromNamespace) {
      if (pInfo && pInfo.owner === this.fn) {
        const { types, opaque: propOpaque } = this.#resolveInitialParamProps(pInfo)
        if (propOpaque) this.fail('property type could not be resolved', expression)
        else if (types.length) this.recordLeafType(expression, mode, types)
      } else if (pInfo) {
        this.#recordHelperParamRead({
          owner: pInfo.owner,
          argIndex: pInfo.argIndex,
          props: toStrictSteps(pInfo.props),
          hasOwnDefault: pInfo.hasOwnDefault,
          leafHasDefault: pInfo.hasOwnDefault,
          expr: expression,
          mode,
        })
      } else if (local && !values.length && !ts.isBindingElement(decl)) {
        this.fail('unassigned variable', expression)
      } else if (ts.isVariableDeclaration(decl) && !decl.initializer) {
        const types = [checker.getTypeAtLocation(expression)]
        if (this.#mayBeUninitialized(decl, expression, owner, local)) types.push(checker.getUndefinedType())
        this.recordLeafType(expression, mode, types)
      }
    }
    return true
  }

  protected override followMutableBinding(ctx: MutableVarContext, decl: TS.BindingElement, mode: InitialMode): void {
    const { expression, owner, scopeFn, fromNamespace } = ctx
    if (!fromNamespace && paramBindingPath(this.env, decl)) return
    const info = bindingRootAndPath(this.env, decl)
    if (info) this.#followBindingSource(expression, info, owner ?? scopeFn, mode, Boolean(decl.initializer))
    else this.fail('opaque binding', expression)
  }

  protected override onNamespaceProp(
    expression: TS.Node,
    resolved: AccessRoot,
    scopeFn: TS.Node | undefined,
    mode: InitialMode,
  ): void {
    const { ts } = this.env
    const init = initializerOf(ts, resolved.decl)
    if (init && !isAmbientDecl(this.env, resolved.decl))
      this.visitValue(init, enclosingFunction(ts, resolved.decl) ?? scopeFn, mode)
    else this.recordLeafType(expression, mode)
  }

  #followParamPropAccess(
    symbol: TS.Symbol | TS.Node,
    decl: TS.Node,
    steps: readonly StrictPropStep[],
    expression: TS.Node,
    mode: InitialMode,
    opts: {
      leafHasDefault?: boolean
      includeExprType?: boolean
      failOnEmpty?: boolean
      castTarget?: TS.Node
      castReason?: string
    } = {},
  ): boolean {
    const { ts, checker } = this.env
    const { leafHasDefault = false, includeExprType = false, failOnEmpty = false, castTarget, castReason } = opts
    const initialParam = this.#unmodifiedParam(symbol, decl, true)
    if (initialParam) {
      if (failOnEmpty && castTarget && hasUnsafeAssertion(ts, castTarget)) {
        this.fail(castReason, expression)
        return true
      }
      const { types, opaque } = this.#resolveInitialParamProps(initialParam, steps, leafHasDefault)
      if (opaque || (failOnEmpty && !types.length)) this.fail('property type could not be resolved', expression)
      else if (types.length)
        this.recordLeafType(
          expression,
          mode,
          includeExprType ? [...types, checker.getTypeAtLocation(expression)] : types,
        )
      return true
    }
    const helperParam = this.#unmodifiedParam(symbol, decl, false)
    if (helperParam) {
      if (castTarget && hasUnsafeAssertion(ts, castTarget)) {
        this.fail(castReason, expression)
        return true
      }
      this.#recordHelperParamRead({
        owner: helperParam.owner,
        argIndex: helperParam.argIndex,
        props: [...toStrictSteps(helperParam.props), ...steps],
        hasOwnDefault: false,
        leafHasDefault,
        expr: expression,
        mode,
      })
      return true
    }
    return false
  }

  protected override onPropBeforeContainer(ctx: ResolvedPropAccess, mode: InitialMode): boolean {
    const { expression, resolved, props, owner, local, initSource } = ctx
    const { symbol, decl } = resolved
    // Frozen kernel state `data` parameter (unreassigned, no defaults): trust its declared property types.
    if (
      this.#followParamPropAccess(symbol, decl, strictStepsOf(this.env, expression, props.length), expression, mode, {
        includeExprType: true,
        failOnEmpty: true,
        castTarget: expression,
        castReason: 'cast property access',
      })
    )
      return true
    if (initSource) {
      const unfollowed = asUnfollowedCall(this.env, unwrapCallBase(this.env, initSource).base)
      if (unfollowed) {
        const containerScope = local ? owner : (owner ?? decl.getSourceFile())
        if (!isPropContainerSafe(this.env, symbol, decl, containerScope, props, false))
          this.fail('escaped mutable object', expression)
        else this.onUnfollowedCall(unfollowed, expression, mode)
        return true
      }
    }
    if (isAmbientDecl(this.env, decl) || isExportedDecl(this.env, decl)) {
      this.fail('external mutable object', expression)
      return true
    }
    return false
  }

  protected override followNonIdentifierProp(
    expression: TS.Node,
    root: TS.Node | undefined,
    segs: readonly (string | undefined)[],
    scopeFn: TS.Node | undefined,
    mode: InitialMode,
  ): void {
    const { base } = unwrapCallBase(this.env, root)
    const unfollowed = asUnfollowedCall(this.env, base)
    if (unfollowed) {
      this.onUnfollowedCall(unfollowed, expression, mode)
      return
    }
    if (base && this.#visitCompleteLiteralWalk(base, segs, expression, scopeFn, mode)) return
    this.fail('untracked property access', expression)
  }

  protected override followEscapedOrOuterProp(ctx: ResolvedPropAccess, mode: InitialMode): void {
    const { expression, resolved, props, staticProps, owner, initSource, scanScope, scopeFn } = ctx
    const { symbol, decl } = resolved
    if (!initSource || !isPropContainerSafe(this.env, symbol, decl, scanScope, props, Boolean(staticProps))) {
      this.fail('escaped mutable object', expression)
      return
    }
    if (staticProps) {
      if (!isFreshContainer(this.env, initSource, staticProps)) {
        this.fail('non-fresh object', expression)
        return
      }
      if (!this.markPropSeen(decl, props, mode)) return
      if (!this.visitPropWrites(symbol, initSource, staticProps, scanScope, owner ?? scopeFn, mode))
        this.fail('missing property', expression)
      return
    }
    // Dynamic property lookup on a safe, unmutated container (e.g. `const table = { x: 'a', y: 'c' as string as 'a' }; return table[d.k]`):
    if (!this.#visitCompleteLiteralWalk(initSource, props, expression, owner ?? scopeFn, mode, decl))
      this.fail('dynamic property access on non-literal container', expression)
  }

  #visitCompleteLiteralWalk(
    container: TS.Node,
    props: readonly (string | undefined)[],
    expression: TS.Node,
    targetScope: TS.Node | undefined,
    mode: InitialMode,
    markDecl?: TS.Node,
  ): boolean {
    const walked = literalPropsAtAny(this.env, container, props)
    if (!walked.complete || !walked.nodes.length) return false
    this.#queueDynamicKeyChecks(props, walked.dynamicKeys, expression, mode)
    if (markDecl && !this.markPropSeen(markDecl, props, mode)) return true
    for (const node of walked.nodes) this.visitValue(node, targetScope, mode)
    return true
  }

  #typeMayBeFalsy(type: TS.Type, mode: InitialMode, seen = new Set<TS.Type>()): boolean {
    const { ts } = this.env
    for (const m of members(type)) {
      if (m.flags & ts.TypeFlags.Never) continue
      if (m.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void)) {
        if (mode === INITIAL_EXACT) return true
        continue
      }
      if (literalTruthiness(this.env, m) === 'truthy') continue
      if (!this.expandTypeParam(m, seen, (arg, next) => !this.#typeMayBeFalsy(arg, mode, next))) return true
    }
    return false
  }

  #paramPropSatisfies(
    symbol: TS.Symbol | TS.Node,
    decl: TS.Node,
    steps: readonly StrictPropStep[],
    check: ParamCheck,
    seen: Set<TS.Node>,
  ): boolean | undefined {
    const initialParam = this.#unmodifiedParam(symbol, decl, true)
    if (initialParam) {
      const { types, opaque } = this.#resolveInitialParamProps(initialParam, steps)
      return !opaque && types.length > 0 && types.every(check.type)
    }
    const helperParam = this.#unmodifiedParam(symbol, decl, false)
    if (helperParam) {
      const props = [...toStrictSteps(helperParam.props), ...steps]
      if (props.length > MAX_HELPER_PROP_CHAIN) return false
      return this.#helperParamSatisfies(
        { owner: helperParam.owner, argIndex: helperParam.argIndex, props, hasOwnDefault: false },
        check,
        seen,
      )
    }
    return undefined
  }

  #helperArgPropsSatisfy(
    arg: TS.Node,
    props: readonly StrictPropStep[],
    check: ParamCheck,
    seen: Set<TS.Node>,
  ): boolean {
    const { ts } = this.env
    if (hasUnsafeAssertion(ts, arg) || seen.has(arg)) return false
    const nextSeen = new Set(seen)
    nextSeen.add(arg)
    const cur = stripSafeWrappers(ts, arg)
    if (ts.isConditionalExpression(cur))
      return (
        this.#helperArgPropsSatisfy(cur.whenTrue, props, check, nextSeen) &&
        this.#helperArgPropsSatisfy(cur.whenFalse, props, check, nextSeen)
      )
    const resolved = resolveExprRoot(this.env, cur)
    if (!resolved) return false
    const combinedProps = [...strictStepsOf(this.env, cur, resolved.segs.length), ...props]
    const matched = this.#paramPropSatisfies(resolved.symbol, resolved.decl, combinedProps, check, nextSeen)
    if (matched !== undefined) return matched
    const kept = constOf(this.env, cur)
    return kept?.initializer ? this.#helperArgPropsSatisfy(kept.initializer, props, check, nextSeen) : false
  }

  #helperParamSatisfies(info: KeyHelperParam, check: ParamCheck, seen: Set<TS.Node>): boolean {
    const { ts } = this.env
    const calls = this.#helperCalls.get(info.owner)
    if (!calls?.length) return false
    for (const { call } of calls) {
      if (hasSpreadUpTo(ts, call, info.argIndex)) return false
      const arg = call.arguments[info.argIndex]
      if (!arg) {
        if (info.props.length === 0 && info.hasOwnDefault) continue
        if (info.props.length > 0 || check.mode === INITIAL_EXACT) return false
        continue
      }
      if (hasUnsafeAssertion(ts, arg)) return false
      const ok =
        info.props.length === 0 ? check.expr(arg, seen) : this.#helperArgPropsSatisfy(arg, info.props, check, seen)
      if (!ok) return false
    }
    return true
  }

  #exprMayBeFalsy(expr: TS.Node, mode: InitialMode, seen = new Set<TS.Node>()): boolean {
    const { ts } = this.env
    if (hasUnsafeAssertion(ts, expr)) return true
    const cur = stripSafeWrappers(ts, expr)
    if (seen.has(cur)) return true
    const nextSeen = new Set(seen)
    nextSeen.add(cur)
    if (ts.isStringLiteralLike(cur)) return cur.text === ''
    if (ts.isNumericLiteral(cur)) {
      const n = Number(cur.text)
      return n === 0 || Number.isNaN(n)
    }
    if (ts.isBigIntLiteral(cur)) {
      try {
        return BigInt(cur.text.slice(0, -1).replaceAll('_', '')) === 0n
      } catch {
        return true
      }
    }
    if (cur.kind === ts.SyntaxKind.TrueKeyword) return false
    if (cur.kind === ts.SyntaxKind.FalseKeyword) return true
    if (isNullOrUndefinedExpr(this.env, cur)) return mode === INITIAL_EXACT
    if (
      ts.isObjectLiteralExpression(cur) ||
      ts.isArrayLiteralExpression(cur) ||
      ts.isArrowFunction(cur) ||
      ts.isFunctionExpression(cur) ||
      ts.isRegularExpressionLiteral(cur)
    )
      return false
    if (ts.isConditionalExpression(cur))
      return this.#exprMayBeFalsy(cur.whenTrue, mode, nextSeen) || this.#exprMayBeFalsy(cur.whenFalse, mode, nextSeen)
    if (ts.isBinaryExpression(cur)) {
      const op = cur.operatorToken.kind
      if (op === ts.SyntaxKind.CommaToken || op === ts.SyntaxKind.BarBarToken)
        return this.#exprMayBeFalsy(cur.right, mode, nextSeen)
      if (op === ts.SyntaxKind.AmpersandAmpersandToken)
        return this.#exprMayBeFalsy(cur.left, mode, nextSeen) || this.#exprMayBeFalsy(cur.right, mode, nextSeen)
      if (op === ts.SyntaxKind.QuestionQuestionToken)
        return (
          this.#exprMayBeFalsy(cur.left, INITIAL_NON_NULLISH, nextSeen) ||
          this.#exprMayBeFalsy(cur.right, mode, nextSeen)
        )
      return true
    }
    const kept = constOf(this.env, cur)
    if (kept?.initializer) return this.#exprMayBeFalsy(kept.initializer, mode, nextSeen)
    if (kept) return true
    const check: ParamCheck = {
      mode,
      type: (t) => !this.#typeMayBeFalsy(t, mode),
      expr: (arg, s) => !this.#exprMayBeFalsy(arg, mode, s),
    }
    if (ts.isIdentifier(cur)) {
      const symbol = resolveAlias(this.env, symbolOfExpr(this.env, cur))
      const decl = symbol?.valueDeclaration
      return !symbol || !decl || !(this.#paramPropSatisfies(symbol, decl, [], check, nextSeen) ?? false)
    }
    if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
      const resolved = resolveExprRoot(this.env, cur)
      if (!resolved || !resolved.segs.length) return true
      const steps = strictStepsOf(this.env, cur, resolved.segs.length)
      return !(this.#paramPropSatisfies(resolved.symbol, resolved.decl, steps, check, nextSeen) ?? false)
    }
    return true
  }

  #recordHelperCall(helper: TS.FunctionLikeDeclaration, call: TS.CallExpression, scopeFn: TS.Node | undefined): void {
    let list = this.#helperCalls.get(helper)
    if (!list) {
      list = []
      this.#helperCalls.set(helper, list)
    }
    if (!list.some((site) => site.call === call)) list.push({ call, scopeFn })
  }

  #recordHelperParamRead(read: HelperParamRead): void {
    if (read.props.length > MAX_HELPER_PROP_CHAIN) {
      this.fail('recursive helper parameter chain', read.expr)
      return
    }
    const key = `${read.argIndex}:${JSON.stringify(read.props)}:${read.hasOwnDefault ? 1 : 0}:${read.leafHasDefault ? 1 : 0}`
    if (this.markNestedSeen(this.#seenHelperParamReads, read.owner, key, read.mode)) this.#helperParamReads.push(read)
  }

  #unmodifiedParam(symbol: TS.Symbol | TS.Node, decl: TS.Node, isRoot: boolean): ParamBindingPath | undefined {
    const info = paramBindingPath(this.env, decl)
    if (!info || (info.owner === this.fn) !== isRoot || info.isRest || info.hasOwnDefault || info.hasEnclosingDefault)
      return undefined
    if (!isTsSymbol(symbol)) return undefined
    const { values, opaque } = localAssignments(this.env, symbol, decl, info.owner)
    return !opaque && values.length === 0 ? info : undefined
  }

  #resolveInitialParamProps(
    pInfo: ParamBindingPath,
    extraSteps: readonly StrictPropStep[] = [],
    stripLeafUndefined = false,
  ): { types: TS.Type[]; opaque: boolean } {
    const { ts, checker } = this.env
    const paramType = checker.getTypeAtLocation(pInfo.param)
    const steps = [...toStrictSteps(pInfo.props), ...extraSteps]
    const res = steps.length
      ? declaredPropTypesStrict(this.env, paramType, steps)
      : { types: [paramType], opaque: false }
    if (res.opaque || !res.types.length) return { types: [], opaque: true }
    const strip = stripLeafUndefined || (extraSteps.length === 0 && pInfo.hasOwnDefault)
    if (!strip) return res
    return {
      types: res.types.flatMap((t) => members(t).filter((m) => !(m.flags & ts.TypeFlags.Undefined))),
      opaque: false,
    }
  }

  #mayBeUninitialized(decl: TS.Node, expr: TS.Node, owner: TS.Node | undefined, local: boolean): boolean {
    const { ts } = this.env
    return (
      !local ||
      Boolean(ts.isVariableDeclaration(decl) && decl.exclamationToken) ||
      !(ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Let) ||
      enclosingFunction(ts, expr) !== owner
    )
  }

  #resolveHelperArgProps(
    arg: TS.Node,
    callScopeFn: TS.Node | undefined,
    read: HelperParamRead,
    seenNodes = new Set<TS.Node>(),
  ): void {
    const { ts } = this.env
    if (hasUnsafeAssertion(ts, arg)) {
      this.fail('cast helper argument', read.expr)
      return
    }
    const cur = stripSafeWrappers(ts, arg)
    if (ts.isConditionalExpression(cur)) {
      this.#resolveHelperArgProps(cur.whenTrue, callScopeFn, read, seenNodes)
      this.#resolveHelperArgProps(cur.whenFalse, callScopeFn, read, seenNodes)
      return
    }
    const resolved = resolveExprRoot(this.env, cur)
    if (!resolved) {
      this.fail('unsafe helper argument', read.expr)
      return
    }
    const combinedProps = [...strictStepsOf(this.env, cur, resolved.segs.length), ...read.props]
    if (
      this.#followParamPropAccess(resolved.symbol, resolved.decl, combinedProps, read.expr, read.mode, {
        leafHasDefault: read.leafHasDefault,
      })
    )
      return
    const kept = constOf(this.env, cur)
    if (kept?.initializer && !seenNodes.has(kept)) {
      const nextSeen = new Set(seenNodes)
      nextSeen.add(kept)
      this.#resolveHelperArgProps(kept.initializer, enclosingFunction(ts, kept) ?? callScopeFn, read, nextSeen)
      return
    }
    this.fail('unsafe helper argument', read.expr)
  }

  #resolveHelperParamAtCall(read: HelperParamRead, call: TS.CallExpression, callScopeFn: TS.Node | undefined): void {
    const { ts } = this.env
    if (hasSpreadUpTo(ts, call, read.argIndex)) {
      this.fail('spread helper argument', read.expr)
      return
    }
    const arg = call.arguments[read.argIndex]
    if (!arg) {
      if (read.props.length === 0 && read.hasOwnDefault) return
      if (read.props.length > 0 || read.mode === INITIAL_EXACT) this.fail('missing helper argument', read.expr)
      return
    }
    if (read.props.length === 0) {
      if (hasUnsafeAssertion(ts, arg)) this.fail('cast helper argument', read.expr)
      else this.visitValue(arg, callScopeFn, read.mode)
      return
    }
    this.#resolveHelperArgProps(arg, callScopeFn, read)
  }

  #drainHelperParamReads(): void {
    let progressed = true
    while (progressed) {
      progressed = false
      for (const read of [...this.#helperParamReads]) {
        const calls = this.#helperCalls.get(read.owner)
        let done = this.#resolvedParamSites.get(read)
        if (!done) {
          done = new Set()
          this.#resolvedParamSites.set(read, done)
          if (!calls?.length) {
            this.fail('uncalled helper parameter', read.expr)
            continue
          }
        }
        if (!calls) continue
        for (const site of calls) {
          if (done.has(site.call)) continue
          done.add(site.call)
          progressed = true
          this.#resolveHelperParamAtCall(read, site.call, site.scopeFn)
        }
      }
    }
  }

  #keyTypeSafe(
    type: TS.Type,
    check: DynamicKeyCheck,
    keyMode: InitialMode = INITIAL_EXACT,
    seen = new Set<TS.Type>(),
  ): boolean {
    const list = filterInitialMembers(this.env, type, keyMode)
    if (!list.length) return keyMode !== INITIAL_EXACT
    const proto = check.isArray ? Array.prototype : Object.prototype
    for (const m of list) {
      if (m.isStringLiteral() || m.isNumberLiteral()) {
        const key = m.isStringLiteral() ? m.value : String(m.value)
        if (!check.keys.has(key) && (check.mode === INITIAL_EXACT || key in proto)) return false
        continue
      }
      if (!this.expandTypeParam(m, seen, (arg, next) => this.#keyTypeSafe(arg, check, keyMode, next))) return false
    }
    return true
  }

  #keyLiteralSafe(key: string, check: DynamicKeyCheck): boolean {
    const proto = check.isArray ? Array.prototype : Object.prototype
    return check.keys.has(key) || (check.mode !== INITIAL_EXACT && !(key in proto))
  }

  #keyParamCheck(check: DynamicKeyCheck, keyMode: InitialMode): ParamCheck {
    return {
      mode: keyMode,
      type: (t) => this.#keyTypeSafe(t, check, keyMode),
      expr: (arg, s) => this.#keyExprSafe(arg, check, keyMode, s),
    }
  }

  #keyBinarySafe(cur: TS.BinaryExpression, check: DynamicKeyCheck, keyMode: InitialMode, seen: Set<TS.Node>): boolean {
    const { ts } = this.env
    const op = cur.operatorToken.kind
    if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
      return (
        this.#keyExprSafe(cur.left, check, this.binaryLeftMode(op, keyMode), seen) &&
        this.#keyExprSafe(cur.right, check, keyMode, seen)
      )
    }
    if (op === ts.SyntaxKind.CommaToken) return this.#keyExprSafe(cur.right, check, keyMode, seen)
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      if (keyMode !== INITIAL_TRUTHY && this.#exprMayBeFalsy(cur.left, keyMode)) return false
      return this.#keyExprSafe(cur.right, check, keyMode, seen)
    }
    return false
  }

  #keyConstBindingSafe(
    decl: TS.BindingElement,
    check: DynamicKeyCheck,
    keyMode: InitialMode,
    seen: Set<TS.Node>,
  ): boolean {
    const info = bindingRootAndPath(this.env, decl)
    if (!info || info.isRest || !info.rootDecl.initializer) return false
    if (!info.defaults.every((d) => this.#keyExprSafe(d, check, keyMode, seen))) return false
    const { base } = unwrapCallBase(this.env, info.rootDecl.initializer)
    const baseResolved = base ? resolveExprRoot(this.env, base) : undefined
    const initialParam = baseResolved ? this.#unmodifiedParam(baseResolved.symbol, baseResolved.decl, true) : undefined
    if (baseResolved && initialParam) {
      const baseSteps = base ? strictStepsOf(this.env, base, baseResolved.segs.length) : []
      const { types, opaque } = this.#resolveInitialParamProps(
        initialParam,
        [...baseSteps, ...toStrictSteps(info.props)],
        Boolean(decl.initializer),
      )
      return (
        !opaque &&
        (types.length > 0 || Boolean(decl.initializer)) &&
        types.every((t) => this.#keyTypeSafe(t, check, keyMode))
      )
    }
    const staticProps = asStaticProps(info.props)
    if (staticProps && isFreshContainer(this.env, info.rootDecl.initializer, staticProps)) {
      const lits = literalPropsAt(this.env, info.rootDecl.initializer, staticProps)
      return lits.length > 0 && lits.every((l) => this.#keyExprSafe(l, check, keyMode, seen))
    }
    return false
  }

  #keyIdentSafe(cur: TS.Identifier, check: DynamicKeyCheck, keyMode: InitialMode, seen: Set<TS.Node>): boolean {
    const { ts, checker } = this.env
    const symbol = resolveAlias(this.env, symbolOfExpr(this.env, cur))
    const decl = symbol?.valueDeclaration
    if (!symbol || !decl) return false
    const pInfo = paramBindingPath(this.env, decl)
    if (pInfo) {
      if (pInfo.hasEnclosingDefault || pInfo.isRest) return false
      const { values, opaque } = localAssignments(this.env, symbol, decl, pInfo.owner)
      if (opaque) return false
      const paramCheck = this.#keyParamCheck(check, keyMode)
      if (pInfo.owner === this.fn) {
        const { types, opaque: propOpaque } = this.#resolveInitialParamProps(pInfo)
        if (propOpaque || !types.every(paramCheck.type)) return false
      } else if (
        !this.#helperParamSatisfies(
          {
            owner: pInfo.owner,
            argIndex: pInfo.argIndex,
            props: toStrictSteps(pInfo.props),
            hasOwnDefault: pInfo.hasOwnDefault,
          },
          paramCheck,
          seen,
        )
      ) {
        return false
      }
      return values.every((v) => this.#keyExprSafe(v, check, keyMode, seen))
    }
    if (ts.isBindingElement(decl) && !isMutableDecl(this.env, decl))
      return this.#keyConstBindingSafe(decl, check, keyMode, seen)
    if (isMutableDecl(this.env, decl)) {
      const owner = enclosingFunction(ts, decl)
      const scanScope = owner ?? decl.getSourceFile()
      if (!scanScope || isAmbientDecl(this.env, decl) || isExportedDecl(this.env, decl) || ts.isBindingElement(decl))
        return false
      const { values, opaque } = localAssignments(this.env, symbol, decl, scanScope)
      if (opaque || !values.length) return false
      if (ts.isVariableDeclaration(decl) && !decl.initializer) {
        const local = this.isLocalScope(owner, enclosingFunction(ts, cur))
        if (
          this.#mayBeUninitialized(decl, cur, owner, local) &&
          !this.#keyTypeSafe(checker.getUndefinedType(), check, keyMode)
        )
          return false
        if (!this.#keyTypeSafe(checker.getTypeAtLocation(cur), check, keyMode)) return false
      }
      return values.every((v) => this.#keyExprSafe(v, check, keyMode, seen))
    }
    return this.#keyTypeSafe(checker.getTypeOfSymbolAtLocation(symbol, decl), check, keyMode)
  }

  #keyExprSafe(
    expr: TS.Node,
    check: DynamicKeyCheck,
    keyMode: InitialMode = INITIAL_EXACT,
    seen = new Set<TS.Node>(),
  ): boolean {
    const { ts, checker } = this.env
    const cur = unwrapAssertions(ts, expr)
    if (!cur || seen.has(cur)) return false
    const nextSeen = new Set(seen)
    nextSeen.add(cur)
    if (ts.isStringLiteralLike(cur))
      return (keyMode === INITIAL_TRUTHY && cur.text === '') || this.#keyLiteralSafe(cur.text, check)
    if (ts.isNumericLiteral(cur))
      return (keyMode === INITIAL_TRUTHY && Number(cur.text) === 0) || this.#keyLiteralSafe(cur.text, check)
    if (isNullOrUndefinedExpr(this.env, cur)) return keyMode !== INITIAL_EXACT
    if (ts.isConditionalExpression(cur))
      return (
        this.#keyExprSafe(cur.whenTrue, check, keyMode, nextSeen) &&
        this.#keyExprSafe(cur.whenFalse, check, keyMode, nextSeen)
      )
    if (ts.isBinaryExpression(cur)) return this.#keyBinarySafe(cur, check, keyMode, nextSeen)
    const kept = constOf(this.env, cur)
    if (kept?.initializer) return this.#keyExprSafe(kept.initializer, check, keyMode, nextSeen)
    if (kept) {
      if (!isAmbientDecl(this.env, kept)) return false
      const sym = resolveAlias(this.env, symbolOfExpr(this.env, cur))
      const t = sym ? checker.getTypeOfSymbolAtLocation(sym, kept) : checker.getTypeAtLocation(cur)
      return this.#keyTypeSafe(t, check, keyMode)
    }
    if (ts.isIdentifier(cur)) return this.#keyIdentSafe(cur, check, keyMode, nextSeen)
    if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
      if (hasUnsafeAssertion(ts, cur)) return false
      const resolved = resolveExprRoot(this.env, cur)
      if (!resolved || !resolved.segs.length) return false
      const steps = strictStepsOf(this.env, cur, resolved.segs.length)
      return (
        this.#paramPropSatisfies(
          resolved.symbol,
          resolved.decl,
          steps,
          this.#keyParamCheck(check, keyMode),
          nextSeen,
        ) ?? false
      )
    }
    return false
  }

  #recordType(type: TS.Type, expr: TS.Node, mode: InitialMode, seen = new Set<TS.Type>()): void {
    const { checker } = this.env
    const list = filterInitialMembers(this.env, type, mode)
    if (!list.length) {
      if (mode === INITIAL_EXACT) this.fail(`returns ${checker.typeToString(type)}`, expr)
      return
    }
    for (const member of list) {
      if (member.isStringLiteral()) {
        this.#host.addInitial(member.value)
        continue
      }
      if (
        this.expandTypeParam(member, seen, (arg, next) => (this.#recordType(arg, expr, mode, next), true)) === undefined
      )
        this.fail(`returns ${checker.typeToString(member)}`, expr)
    }
  }

  #followBindingSource(
    expression: TS.Node,
    info: BindingRootInfo,
    owner: TS.Node | undefined,
    mode: InitialMode,
    leafHasDefault = false,
  ): void {
    const { ts } = this.env
    const rootInit = info.rootDecl.initializer
    if (!rootInit) {
      this.fail('uninitialized binding', expression)
      return
    }
    const { base } = unwrapCallBase(this.env, rootInit)
    const unfollowed = asUnfollowedCall(this.env, base)
    if (unfollowed) {
      this.onUnfollowedCall(unfollowed, expression, mode)
      return
    }
    for (const defExpr of info.defaults) this.visitValue(defExpr, owner, mode)
    if (info.isRest) {
      this.fail('rest binding', expression)
      return
    }
    const baseResolved = base ? resolveExprRoot(this.env, base) : undefined
    if (baseResolved) {
      const baseSteps = base ? strictStepsOf(this.env, base, baseResolved.segs.length) : []
      if (
        this.#followParamPropAccess(
          baseResolved.symbol,
          baseResolved.decl,
          [...baseSteps, ...toStrictSteps(info.props)],
          expression,
          mode,
          { leafHasDefault, includeExprType: true, castTarget: rootInit, castReason: 'cast binding source' },
        )
      )
        return
    }
    const staticProps = asStaticProps(info.props)
    if (staticProps && isFreshContainer(this.env, rootInit, staticProps)) {
      const lits = literalPropsAt(this.env, rootInit, staticProps)
      if (lits.length) {
        for (const lit of lits) this.visitValue(lit, owner, mode)
        return
      }
    }
    if (baseResolved) {
      const fullProps = [...baseResolved.segs, ...info.props]
      const fullStatic = asStaticProps(fullProps)
      const srcOwner = baseResolved.ownerFn ?? enclosingFunction(ts, baseResolved.decl)
      const srcScope = srcOwner ?? baseResolved.decl.getSourceFile()
      const srcInit = ts.isObjectLiteralExpression(baseResolved.decl)
        ? baseResolved.decl
        : initializerOf(ts, baseResolved.decl)
      if (
        srcInit &&
        fullStatic &&
        isPropContainerSafe(this.env, baseResolved.symbol, baseResolved.decl, srcScope, fullProps, true) &&
        isFreshContainer(this.env, srcInit, fullStatic)
      ) {
        this.visitPropWrites(baseResolved.symbol, srcInit, fullStatic, srcScope, srcOwner, mode)
        return
      }
    }
    this.fail('unsafe binding source', expression)
  }

  #queueDynamicKeyChecks(
    props: readonly (string | undefined)[],
    dynamicKeys: readonly (DynamicKeyInfo | undefined)[],
    expr: TS.Node,
    mode: InitialMode,
  ): void {
    const allArgs = dynamicArgExprs(this.env, expr)
    const argExprs = allArgs.slice(allArgs.length - props.length)
    const steps = strictStepsOf(this.env, expr, props.length)
    const unsafe = hasUnsafeAssertion(this.env.ts, expr)
    for (let i = 0; i < props.length; i++) {
      const argExpr = argExprs[i]
      const info = dynamicKeys[i]
      if (props[i] !== undefined || !argExpr || !info) continue
      const midChain = i < props.length - 1
      const safeOptional =
        !unsafe && Boolean(steps[i + 1]?.optional) && steps.slice(i + 2).every((s) => Boolean(s.inChain))
      const checkMode = midChain && !safeOptional ? INITIAL_EXACT : mode
      this.#dynamicKeyChecks.push({ argExpr, keys: info.keys, isArray: info.isArray, expr, mode: checkMode })
    }
  }
}

/** Soundly reads every initial child state name a function `initial` can return from its written AST and types. */
export const readInitialWritten = (fn: TS.FunctionLikeDeclaration, host: ReadInitialHost): void => {
  new InitialReader(fn, host).run()
}
