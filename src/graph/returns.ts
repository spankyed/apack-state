// Return-value move reader and helper-function follower for `@apackdev/state/graph`.
import type * as TS from 'typescript'
import {
  bindingRootAndPath,
  canFollowClassMethod,
  directPropWrites,
  extractAccessSegments,
  isAmbientDecl,
  isBindingEscaped,
  isExportedDecl,
  isFreshContainer,
  isFreshPrimitive,
  isMutableDecl,
  isReceiverPropMutated,
  isUnescapedLocalObject,
  literalPropsAt,
  localAssignments,
  resolveAccessRoot,
  thisRootType,
  hasCallOrAwait,
} from './escape.ts'
import {
  constOf,
  declaredPropTypes,
  enclosingFunction,
  isAnswered,
  isInlineFn,
  isObjectFreeze,
  isOpaqueLeaf,
  isPrimitiveOnlyType,
  isTsSymbol,
  isWithin,
  mayCarryAnswered,
  real,
  resolveAlias,
  shown,
  stringableMembers,
  symbolOfExpr,
  typeOf,
  unwrap,
  unwrapAssertions,
  unwrapCallBase,
  where,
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

/** Resolves a symbol to its concrete function body when written in source (functions, overloads, const arrows, unmutated object methods, concrete class methods, default exports). */
export const calledSymbol = (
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
      isReceiverPropMutated(env, callee.expression)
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
      isReceiverPropMutated(env, callee.expression)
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
export const calledFunction = (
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
  const walkBody = (node: TS.Node): void => {
    if (ts.isReturnStatement(node)) {
      if (node.expression) collect(node.expression)
      return
    }
    if (ts.isFunctionLike(node)) return
    ts.forEachChild(node, walkBody)
  }
  if (ts.isBlock(targetFn.body)) ts.forEachChild(targetFn.body, walkBody)
  else collect(targetFn.body)
  return out
}

class ReturnReader {
  readonly #host: ReadWrittenHost
  readonly #env: GraphEnv
  readonly #fn: TS.FunctionLikeDeclaration
  readonly #answering: boolean
  readonly #returned = new Set<TS.Node>()
  /** Of what is returned: changes an answer comes with, `const`s kept elsewhere, and unfollowed calls/constructors. */
  readonly #changes = new Set<TS.Node>()
  readonly #keptElsewhere = new Set<TS.Node>()
  readonly #unfollowedCalls = new Map<TS.Node, TS.CallExpression | TS.NewExpression>()
  readonly #declaredTypes = new Map<TS.Node, TS.Type[]>()
  readonly #seenFns: readonly [Set<TS.Node>, Set<TS.Node>]
  readonly #seenVars: readonly [Set<TS.Node>, Set<TS.Node>] = [new Set(), new Set()]
  readonly #seenConsts: readonly [Set<TS.Node>, Set<TS.Node>] = [new Set(), new Set()]
  readonly #seenProps: readonly [Map<TS.Node, Set<string>>, Map<TS.Node, Set<string>>] = [new Map(), new Map()]
  /** Maps each followed generic helper's own type parameters to the concrete call-site type arguments (TS 5.9+); unmapped params fall back to `markAnywhere()`. */
  readonly #substitutedParams = new Map<TS.Type, TS.Type[]>()
  readonly #unmappedParams = new Set<TS.Type>()

  constructor(fn: TS.FunctionLikeDeclaration, host: ReadWrittenHost) {
    this.#host = host
    this.#env = host.env
    this.#fn = fn
    this.#answering = host.table === 'answers'
    this.#seenFns = [new Set([fn]), new Set()]
  }

  run(): void {
    this.#gatherFrom(this.#fn, false)
    const { ts, checker } = this.#env
    const { path, on } = this.#host
    for (const expression of this.#returned) {
      // What a type that is no object says is all there is; any other may be said of a value that is more.
      const mayBeMore = (type: TS.Type): boolean =>
        this.#keptElsewhere.has(expression) && !(type.flags & this.#env.flags.tsPrimitive)
      const exprTypes = this.#declaredTypes.get(expression) ?? [checker.getTypeAtLocation(expression)]
      for (const made of exprTypes.flatMap((t) => unwrap(this.#env, t))) {
        if (made.flags & ts.TypeFlags.Any) {
          this.#host.markAnywhere(`could not statically read moves of ${where(path, on)} (returns any)`, expression)
          continue
        }
        // An answer that comes with a change goes where the change does.
        const nextSym = made.getProperty('next')
        const withChange = Boolean(nextSym && made.getProperty('answer'))
        const change = this.#changes.has(expression)
          ? [made]
          : withChange && nextSym
            ? real(this.#env, typeOf(this.#env, nextSym))
            : this.#answering
              ? []
              : [made]
        if (!change.length && !withChange && mayBeMore(made)) {
          this.#host.markAnywhere(
            `could not statically read moves of ${where(path, on)} (value is declared elsewhere)`,
            expression,
          )
        } else if (
          !change.length &&
          !withChange &&
          this.#unfollowedCalls.has(expression) &&
          mayCarryAnswered(this.#env, made)
        ) {
          this.#host.markReliedOnCallType()
          if (this.#host.strict) this.#host.markAnywhere(this.#unfollowedReason(expression), expression)
        } else if (
          !change.length &&
          !withChange &&
          this.#declaredTypes.has(expression) &&
          mayCarryAnswered(this.#env, made)
        ) {
          this.#host.markAnywhere(
            `could not statically read moves of ${where(path, on)} (type ${checker.typeToString(made)} could not be statically read)`,
            expression,
          )
        }
        for (const each of change) this.#recordChangeMoves(each, mayBeMore, expression)
      }
    }
  }

  #hasAnswerChange(exprType: TS.Type): boolean {
    return unwrap(this.#env, exprType).some((made) => Boolean(made.getProperty('next') && made.getProperty('answer')))
  }

  #recordTypeArgs(callExpr: TS.CallExpression, helper: TS.FunctionLikeDeclaration, isChange: boolean): void {
    const { checker } = this.#env
    const helperSig = checker.getSignatureFromDeclaration(helper)
    const ownParams = helperSig?.getTypeParameters()
    if (!ownParams?.length) return
    if (
      this.#answering &&
      !isChange &&
      !this.#hasAnswerChange(checker.getTypeAtLocation(callExpr)) &&
      !this.#hasAnswerChange(checker.getReturnTypeOfSignature(helperSig!))
    )
      return
    const resolvedSig = checker.getResolvedSignature(callExpr)
    const typeArgs = resolvedSig && checker.getTypeArgumentsForResolvedSignature?.(resolvedSig)
    if (resolvedSig?.declaration !== helper || !typeArgs || typeArgs.length !== ownParams.length) {
      for (const tp of ownParams) this.#unmappedParams.add(tp)
      return
    }
    for (let i = 0; i < ownParams.length; i++) {
      const tp = ownParams[i]!
      const list = this.#substitutedParams.get(tp) ?? []
      list.push(typeArgs[i]!)
      this.#substitutedParams.set(tp, list)
    }
  }

  #isLocalScope(owner: TS.Node | undefined, scopeFn: TS.Node | undefined): boolean {
    return Boolean(
      owner &&
      (owner === scopeFn || isWithin(owner, this.#fn) || this.#seenFns[0].has(owner) || this.#seenFns[1].has(owner)),
    )
  }

  #markPropSeen(anchor: TS.Node, props: readonly (string | undefined)[], change: boolean): boolean {
    const bucket = this.#seenProps[change ? 1 : 0]
    const key = JSON.stringify(props)
    let seenForAnchor = bucket.get(anchor)
    if (seenForAnchor?.has(key)) return false
    if (!seenForAnchor) {
      seenForAnchor = new Set()
      bucket.set(anchor, seenForAnchor)
    }
    seenForAnchor.add(key)
    return true
  }

  #hasAnyType(list: readonly TS.Type[]): boolean {
    return list.flatMap((t) => unwrap(this.#env, t)).some((m) => Boolean(m.flags & this.#env.ts.TypeFlags.Any))
  }

  #mayHideMove(exprType: TS.Type): boolean {
    return unwrap(this.#env, exprType).some((made) => {
      const nextSym = made.getProperty('next')
      if (nextSym && made.getProperty('answer'))
        return real(this.#env, typeOf(this.#env, nextSym)).some((n) => !n.getProperty('at'))
      return !(made.flags & this.#env.flags.tsPrimitive) && !made.getProperty('at')
    })
  }

  #gatherFrom(targetFn: TS.FunctionLikeDeclaration, change: boolean): void {
    const { ts } = this.#env
    if (!targetFn.body) return
    const gather = (node: TS.Node): void => {
      if (ts.isReturnStatement(node)) {
        if (node.expression) this.#value(node.expression, change, targetFn)
        return
      }
      if (ts.isFunctionLike(node)) return
      ts.forEachChild(node, gather)
    }
    if (ts.isBlock(targetFn.body)) ts.forEachChild(targetFn.body, gather)
    else this.#value(targetFn.body, change, targetFn)
  }

  #value(expression: TS.Node, change: boolean, scopeFn: TS.Node | undefined): void {
    const { ts, checker } = this.#env
    if (this.#returned.has(expression) && (!change || this.#changes.has(expression))) return
    if (ts.isParenthesizedExpression(expression) || ts.isAwaitExpression(expression)) {
      this.#value(expression.expression, change, scopeFn)
      return
    }
    if (isObjectFreeze(this.#env, expression)) {
      this.#value(expression.arguments[0]!, change, scopeFn)
      return
    }
    if (ts.isConditionalExpression(expression)) {
      this.#value(expression.whenTrue, change, scopeFn)
      this.#value(expression.whenFalse, change, scopeFn)
      return
    }
    if (
      ts.isBinaryExpression(expression) &&
      (expression.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        expression.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      this.#value(expression.left, change, scopeFn)
      this.#value(expression.right, change, scopeFn)
      return
    }
    // What is left of `&&` is given back only when it is nothing, and what is left of a comma never.
    if (
      ts.isBinaryExpression(expression) &&
      (expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        expression.operatorToken.kind === ts.SyntaxKind.CommaToken)
    ) {
      this.#value(expression.right, change, scopeFn)
      return
    }
    this.#returned.add(expression)
    if (change) this.#changes.add(expression)
    if (
      ts.isAsExpression(expression) ||
      ts.isTypeAssertionExpression(expression) ||
      ts.isSatisfiesExpression(expression) ||
      ts.isNonNullExpression(expression)
    ) {
      this.#value(expression.expression, change, scopeFn)
      return
    }
    if (ts.isCallExpression(expression)) {
      this.#followCall(expression, change, scopeFn)
      return
    }
    if (ts.isNewExpression(expression)) {
      this.#unfollowedCalls.set(expression, expression)
      return
    }
    const kept = constOf(this.#env, expression)
    if (kept?.initializer) {
      this.#followConst(expression, kept, change, scopeFn)
      return
    }
    // Ambient `declare const` has no initializer in a VariableStatement; a `for (const x of ...)` loop binding is read by its declared symbol type.
    if (kept && kept.parent?.parent && ts.isVariableStatement(kept.parent.parent)) {
      this.#keptElsewhere.add(expression)
      return
    }
    if (kept) {
      const sym = resolveAlias(this.#env, symbolOfExpr(this.#env, expression))
      if (sym) this.#declaredTypes.set(expression, [checker.getTypeOfSymbolAtLocation(sym, kept)])
      return
    }
    if (ts.isIdentifier(expression)) this.#followVar(expression, change, scopeFn)
    else if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression))
      this.#followMutableProp(expression, change, scopeFn)
  }

  #followConst(expression: TS.Node, kept: TS.VariableDeclaration, change: boolean, scopeFn: TS.Node | undefined): void {
    const { ts, checker } = this.#env
    const sym = resolveAlias(
      this.#env,
      ts.isIdentifier(expression) ? symbolOfExpr(this.#env, expression) : checker.getSymbolAtLocation(expression),
    )
    const owner = enclosingFunction(ts, kept)
    const local = this.#isLocalScope(owner, scopeFn)
    const initBase = unwrapAssertions(ts, kept.initializer)
    const immutablePrimitive = Boolean(initBase && isFreshPrimitive(this.#env, initBase))
    if (sym && !immutablePrimitive && !(local && isUnescapedLocalObject(this.#env, sym, kept, owner, [])))
      this.#declaredTypes.set(expression, [checker.getTypeOfSymbolAtLocation(sym, kept)])
    const bucket = this.#seenConsts[change ? 1 : 0]
    if (bucket.has(kept)) return
    bucket.add(kept)
    this.#value(kept.initializer!, change, owner ?? scopeFn)
  }

  #followCall(expression: TS.CallExpression, change: boolean, scopeFn: TS.Node | undefined): void {
    if (isAnswered(this.#env, expression.expression, this.#host.library)) {
      if (expression.arguments[1]) this.#value(expression.arguments[1], true, scopeFn)
      return
    }
    const helper = calledFunction(this.#env, expression.expression)
    if (!helper) {
      this.#unfollowedCalls.set(expression, expression)
      return
    }
    this.#recordTypeArgs(expression, helper, change)
    const bucket = this.#seenFns[change ? 1 : 0]
    if (bucket.has(helper)) return
    bucket.add(helper)
    this.#gatherFrom(helper, change)
  }

  #followOuterVar(expression: TS.Node, symbol: TS.Symbol, decl: TS.Node, owner?: TS.Node): void {
    const { ts, checker } = this.#env
    const declared = checker.getTypeOfSymbolAtLocation(symbol, decl)
    const outerScope = owner ?? decl.getSourceFile()
    if (isAmbientDecl(this.#env, decl) || isExportedDecl(this.#env, decl) || !outerScope) {
      this.#declaredTypes.set(expression, [declared])
      return
    }
    const init = initializerOf(ts, decl)
    const { values, opaque } = localAssignments(this.#env, symbol, decl, outerScope)
    const freshInit = Boolean(init && isFreshContainer(this.#env, init, []))
    const mutated =
      opaque ||
      values.length > (init ? 1 : 0) ||
      (!isPrimitiveOnlyType(this.#env, declared) && (!freshInit || isBindingEscaped(this.#env, symbol, outerScope)))
    if (mutated) this.#declaredTypes.set(expression, [declared])
  }

  #followHelperReturnProps(
    expression: TS.Node,
    helper: TS.FunctionLikeDeclaration,
    props: readonly (string | undefined)[],
    staticProps: readonly string[] | undefined,
    change: boolean,
  ): void {
    const { ts } = this.#env
    if (!this.#markPropSeen(helper, props, change)) return
    for (const ret of returnedExprsOf(this.#env, helper)) {
      const lit = staticProps ? literalPropsAt(this.#env, ret, staticProps) : []
      for (const p of lit) this.#value(p, change, helper)
      const { base: retBase } = unwrapCallBase(this.#env, ret)
      if (!retBase) continue
      if (!lit.length && (ts.isCallExpression(retBase) || ts.isNewExpression(retBase))) {
        this.#unfollowedCalls.set(expression, retBase)
        continue
      }
      const retSegs = extractAccessSegments(this.#env, retBase)
      const retResolved = resolveAccessRoot(this.#env, retSegs.root, retSegs.segs)
      if (!retResolved || retResolved.segs.length) continue
      if (staticProps) {
        for (const w of directPropWrites(this.#env, retResolved.symbol, staticProps, helper))
          this.#value(w, change, helper)
      }
      if (lit.length) continue
      if (isAmbientDecl(this.#env, retResolved.decl)) {
        this.#keptElsewhere.add(expression)
        continue
      }
      const init = initializerOf(ts, retResolved.decl)
      if (!init) continue
      const { base: initBase } = unwrapCallBase(this.#env, init)
      if (
        initBase &&
        ((ts.isCallExpression(initBase) && !calledFunction(this.#env, initBase.expression)) ||
          ts.isNewExpression(initBase))
      )
        this.#unfollowedCalls.set(expression, initBase)
    }
  }

  #followContainerProps(
    expression: TS.Node,
    containerExpr: TS.Node,
    props: readonly (string | undefined)[],
    staticProps: readonly string[] | undefined,
    change: boolean,
    scopeFn: TS.Node | undefined,
    allowLit: boolean,
    seenContainers = new Set<TS.Node>(),
  ): void {
    const { ts } = this.#env
    const { base } = unwrapCallBase(this.#env, containerExpr)
    if (!base || seenContainers.has(base)) return
    seenContainers.add(base)
    if (ts.isCallExpression(base)) {
      const helper = calledFunction(this.#env, base.expression)
      if (!helper) {
        this.#unfollowedCalls.set(expression, base)
        return
      }
      this.#recordTypeArgs(base, helper, change)
      this.#followHelperReturnProps(expression, helper, props, staticProps, change)
      return
    }
    if (ts.isNewExpression(base)) {
      this.#unfollowedCalls.set(expression, base)
      return
    }
    if (allowLit && staticProps) {
      const lits = literalPropsAt(this.#env, base, staticProps)
      if (lits.length) {
        for (const p of lits) this.#value(p, change, scopeFn)
        return
      }
    }
    const baseSegs = extractAccessSegments(this.#env, base)
    const baseResolved = resolveAccessRoot(this.#env, baseSegs.root, baseSegs.segs)
    if (!baseResolved) return
    if (isAmbientDecl(this.#env, baseResolved.decl)) {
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
        change,
        enclosingFunction(ts, baseResolved.decl) ?? scopeFn,
        allowLit,
        seenContainers,
      )
    }
    if (staticProps) {
      for (const w of directPropWrites(this.#env, baseResolved.symbol, staticProps, scopeFn))
        this.#value(w, change, enclosingFunction(ts, w) ?? scopeFn)
    }
  }

  #followConstBinding(
    expression: TS.Node,
    symbol: TS.Symbol,
    decl: TS.BindingElement,
    change: boolean,
    scopeFn: TS.Node | undefined,
  ): void {
    const { ts, checker } = this.#env
    const info = bindingRootAndPath(this.#env, decl)
    if (!info) return
    const { rootDecl, props, defaults, isRest } = info
    const owner = enclosingFunction(ts, rootDecl)
    const local = this.#isLocalScope(owner, scopeFn)
    const declared = checker.getTypeOfSymbolAtLocation(symbol, decl)
    const staticProps = !isRest && props.every((s): s is string => s !== undefined) ? props : undefined
    const freshAndSafe = Boolean(
      local &&
      !isRest &&
      !defaults.length &&
      rootDecl.initializer &&
      isFreshContainer(this.#env, rootDecl.initializer, props) &&
      !isBindingEscaped(this.#env, symbol, owner, owner),
    )
    if (!freshAndSafe && !isPrimitiveOnlyType(this.#env, declared)) this.#declaredTypes.set(expression, [declared])
    const rootInit = rootDecl.initializer
    if (rootInit) {
      const { base } = unwrapCallBase(this.#env, rootInit)
      if (
        base &&
        ((ts.isCallExpression(base) && !calledFunction(this.#env, base.expression)) || ts.isNewExpression(base))
      )
        this.#unfollowedCalls.set(expression, base)
      else if (base) {
        const baseSegs = extractAccessSegments(this.#env, base)
        const baseResolved = resolveAccessRoot(this.#env, baseSegs.root, baseSegs.segs)
        if (baseResolved && isAmbientDecl(this.#env, baseResolved.decl)) this.#keptElsewhere.add(expression)
      }
    }
    const bucket = this.#seenConsts[change ? 1 : 0]
    if (bucket.has(decl)) return
    bucket.add(decl)
    for (const defExpr of defaults) this.#value(defExpr, change, owner ?? scopeFn)
    if (rootInit && !isRest) {
      this.#followContainerProps(
        expression,
        rootInit,
        props,
        staticProps,
        change,
        owner ?? scopeFn,
        this.#mayHideMove(declared),
      )
    }
  }

  #followMutableVar(
    expression: TS.Node,
    symbol: TS.Symbol,
    decl: TS.Node,
    change: boolean,
    scopeFn: TS.Node | undefined,
  ): void {
    const { ts, checker } = this.#env
    const owner = enclosingFunction(ts, decl)
    if (!this.#isLocalScope(owner, scopeFn)) {
      this.#followOuterVar(expression, symbol, decl, owner)
      return
    }
    const declared = checker.getTypeOfSymbolAtLocation(symbol, decl)
    const { values, opaque } = localAssignments(this.#env, symbol, decl, owner)
    const freshInit = Boolean(
      ts.isVariableDeclaration(decl) && decl.initializer && isFreshContainer(this.#env, decl.initializer, []),
    )
    const escapedInPlace = ts.isParameter(decl)
      ? !isPrimitiveOnlyType(this.#env, declared) &&
        (isBindingEscaped(this.#env, symbol, owner, owner) || hasCallOrAwait(this.#env, owner))
      : !isPrimitiveOnlyType(this.#env, declared) && (!freshInit || isBindingEscaped(this.#env, symbol, owner, owner))
    if (opaque || escapedInPlace) this.#declaredTypes.set(expression, [declared])
    const bucket = this.#seenVars[change ? 1 : 0]
    if (bucket.has(decl)) return
    bucket.add(decl)
    for (const assigned of values) this.#value(assigned, change, owner)
    if (ts.isBindingElement(decl)) {
      const info = bindingRootAndPath(this.#env, decl)
      if (info?.rootDecl.initializer && !info.isRest) {
        const staticProps = info.props.every((s): s is string => s !== undefined) ? info.props : undefined
        this.#followContainerProps(
          expression,
          info.rootDecl.initializer,
          info.props,
          staticProps,
          change,
          owner,
          this.#mayHideMove(declared),
        )
      }
    }
  }

  #followVar(expression: TS.Identifier, change: boolean, scopeFn: TS.Node | undefined): void {
    const { ts } = this.#env
    const symbol = resolveAlias(this.#env, symbolOfExpr(this.#env, expression))
    const decl = symbol?.valueDeclaration
    if (!symbol || !decl) return
    if (ts.isBindingElement(decl) && !isMutableDecl(this.#env, decl))
      this.#followConstBinding(expression, symbol, decl, change, scopeFn)
    else if (isMutableDecl(this.#env, decl)) this.#followMutableVar(expression, symbol, decl, change, scopeFn)
  }

  #followNonIdentifierProp(
    expression: TS.Node,
    root: TS.Node | undefined,
    segs: readonly (string | undefined)[],
    change: boolean,
    scopeFn: TS.Node | undefined,
  ): void {
    const { checker } = this.#env
    const { path, on } = this.#host
    const { base, awaited } = unwrapCallBase(this.#env, root)
    if (!base || !root) return
    const staticSegs = segs.every((s): s is string => s !== undefined) ? segs : undefined
    const rootTypes = awaited ? unwrap(this.#env, checker.getTypeAtLocation(base)) : [checker.getTypeAtLocation(base)]
    const types: TS.Type[] = []
    let opaque = false
    for (const rt of rootTypes) {
      const res = declaredPropTypes(this.#env, rt, segs)
      types.push(...res.types)
      if (res.opaque) opaque = true
    }
    this.#followContainerProps(expression, root, segs, staticSegs, change, scopeFn, true)
    if (types.length) this.#declaredTypes.set(expression, types)
    const alreadyAny = types.length
      ? this.#hasAnyType(types)
      : this.#hasAnyType([checker.getTypeAtLocation(expression)])
    if (alreadyAny) return
    if (opaque || !types.length) {
      this.#host.markAnywhere(
        `could not statically read moves of ${where(path, on)} (property type could not be resolved)`,
        expression,
      )
    }
  }

  #followMutableProp(expression: TS.Node, change: boolean, scopeFn: TS.Node | undefined): void {
    const { ts, checker } = this.#env
    const { path, on } = this.#host
    const { root, segs } = extractAccessSegments(this.#env, expression)
    const resolved = resolveAccessRoot(this.#env, root, segs)
    if (!resolved) {
      this.#followNonIdentifierProp(expression, root, segs, change, scopeFn)
      return
    }
    if (!resolved.segs.length) {
      if (isMutableDecl(this.#env, resolved.decl) && isTsSymbol(resolved.symbol))
        this.#followOuterVar(expression, resolved.symbol, resolved.decl)
      return
    }
    const props = resolved.segs
    const staticProps = props.every((s): s is string => s !== undefined) ? props : undefined
    const { symbol, decl, ownerFn } = resolved
    const owner = ownerFn ?? enclosingFunction(ts, decl)
    const local = this.#isLocalScope(owner, scopeFn)
    const initSource = ts.isObjectLiteralExpression(decl) ? decl : initializerOf(ts, decl)
    const initValues = staticProps && initSource ? literalPropsAt(this.#env, initSource, staticProps) : []
    const rootType = ownerFn
      ? thisRootType(this.#env, ownerFn, decl, root!)
      : checker.getTypeOfSymbolAtLocation(symbol as TS.Symbol, decl)
    const { types, opaque } = declaredPropTypes(this.#env, rootType, props)
    const canHideMove = opaque || !types.length || types.some((t) => this.#mayHideMove(t))
    if (isAmbientDecl(this.#env, decl)) this.#keptElsewhere.add(expression)
    if (!initValues.length && initSource) {
      const { base: initBase } = unwrapCallBase(this.#env, initSource)
      if (
        initBase &&
        ((ts.isCallExpression(initBase) && !calledFunction(this.#env, initBase.expression)) ||
          ts.isNewExpression(initBase))
      )
        this.#unfollowedCalls.set(expression, initBase)
    }
    if (local && isUnescapedLocalObject(this.#env, symbol, decl, owner, props)) {
      if (initValues.length && canHideMove && this.#markPropSeen(decl, props, change)) {
        for (const initExpr of initValues) this.#value(initExpr, change, owner)
      }
      return
    }
    if (types.length) this.#declaredTypes.set(expression, types)
    const alreadyAny = types.length
      ? this.#hasAnyType(types)
      : this.#hasAnyType([checker.getTypeAtLocation(expression)])
    if (alreadyAny) return
    if (opaque || !types.length) {
      this.#host.markAnywhere(
        `could not statically read moves of ${where(path, on)} (property type could not be resolved)`,
        expression,
      )
    }
    if (!initValues.length && initSource && canHideMove)
      this.#followContainerProps(expression, initSource, props, staticProps, change, owner ?? scopeFn, false)
    if (!staticProps || !this.#markPropSeen(decl, props, change)) return
    if (local) {
      const scanScope = ownerFn && (ts.isObjectLiteralExpression(decl) || ts.isClassLike(decl)) ? decl : owner
      const writes = directPropWrites(this.#env, symbol, staticProps, scanScope)
      for (const assigned of [...initValues, ...writes])
        this.#value(assigned, change, enclosingFunction(ts, assigned) ?? owner)
      return
    }
    if (!canHideMove) return
    const writes = directPropWrites(this.#env, symbol, staticProps, scopeFn)
    if (this.#fn !== scopeFn) writes.push(...directPropWrites(this.#env, symbol, staticProps, this.#fn))
    const outerScope = owner ?? decl.getSourceFile()
    if (outerScope && !isWithin(scopeFn, outerScope))
      writes.push(...directPropWrites(this.#env, symbol, staticProps, outerScope))
    for (const assigned of [...initValues, ...writes])
      this.#value(assigned, change, enclosingFunction(ts, assigned) ?? scopeFn)
  }

  #recordAtType(type: TS.Type, expr: TS.Node, seen = new Set<TS.Type>()): void {
    const { ts, checker } = this.#env
    const { path, on } = this.#host
    for (const member of real(this.#env, type)) {
      if (member.isStringLiteral()) {
        this.#host.addMove(member.value)
      } else if (
        member.flags & ts.TypeFlags.TypeParameter &&
        !this.#unmappedParams.has(member) &&
        this.#substitutedParams.has(member)
      ) {
        if (seen.has(member)) continue
        seen.add(member)
        for (const arg of this.#substitutedParams.get(member)!) this.#recordAtType(arg, expr, seen)
      } else {
        this.#host.markAnywhere(
          `dynamic move target in ${where(path, on)} (at is ${checker.typeToString(member)})`,
          expr,
        )
      }
    }
  }

  #unfollowedReason(expr: TS.Node): string {
    const { ts } = this.#env
    const { path, on } = this.#host
    const target = this.#unfollowedCalls.get(expr) ?? expr
    const label =
      ts.isNewExpression(target) || ts.isCallExpression(target)
        ? ts.isNewExpression(target)
          ? `new ${shown(target.expression)}`
          : shown(target.expression)
        : shown(target)
    return `could not statically read moves of ${where(path, on)} (unfollowed call ${label})`
  }

  #recordChangeMoves(
    each: TS.Type,
    mayBeMore: (type: TS.Type) => boolean,
    expr: TS.Node,
    seen = new Set<TS.Type>(),
  ): void {
    const { ts, checker } = this.#env
    const { path, on } = this.#host
    if (each.flags & ts.TypeFlags.Any) {
      this.#host.markAnywhere(`could not statically read moves of ${where(path, on)} (returns any)`, expr)
      return
    }
    if (
      each.flags & ts.TypeFlags.TypeParameter &&
      !this.#unmappedParams.has(each) &&
      this.#substitutedParams.has(each)
    ) {
      if (seen.has(each)) return
      seen.add(each)
      for (const arg of this.#substitutedParams.get(each)!) {
        for (const sub of unwrap(this.#env, arg)) this.#recordChangeMoves(sub, mayBeMore, expr, seen)
      }
      return
    }
    const next = each.getProperty('at')
    if (next) {
      this.#recordAtType(typeOf(this.#env, next), expr)
      return
    }
    const strIdx = checker.getIndexTypeOfType(each, ts.IndexKind.String)
    const strMembers = strIdx ? stringableMembers(this.#env, strIdx) : []
    if (strMembers.length) {
      for (const sm of strMembers) this.#recordAtType(sm, expr)
      return
    }
    if (this.#declaredTypes.has(expr) && isOpaqueLeaf(this.#env, each)) {
      this.#host.markAnywhere(
        `could not statically read moves of ${where(path, on)} (type ${checker.typeToString(each)} could not be statically read)`,
        expr,
      )
      return
    }
    if (mayBeMore(each)) {
      this.#host.markAnywhere(
        `could not statically read moves of ${where(path, on)} (value is declared elsewhere)`,
        expr,
      )
    } else if (this.#unfollowedCalls.has(expr) && !(each.flags & this.#env.flags.tsPrimitive)) {
      this.#host.markReliedOnCallType()
      if (this.#host.strict) this.#host.markAnywhere(this.#unfollowedReason(expr), expr)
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
