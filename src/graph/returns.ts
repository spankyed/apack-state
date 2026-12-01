// Return-value move reader, function-initial reader, and helper-function follower for `@apackdev/state/graph`.
import type * as TS from 'typescript'
import {
  bindingRootAndPath,
  canFollowClassMethod,
  directPropWrites,
  extractAccessSegments,
  hasCallOrAwait,
  hasDirectEval,
  isAmbientDecl,
  isBindingEscaped,
  isExportedDecl,
  isFreshContainer,
  isFreshPrimitive,
  isHeldElsewhere,
  isMutableDecl,
  isPropContainerSafe,
  isReceiverPropMutated,
  isSafeParamArg,
  isUnescapedLocalObject,
  isWrittenThrough,
  isWrittenPast,
  isWrittenUnread,
  isWriteTarget,
  literalPropsAt,
  literalPropsAtAny,
  localAssignments,
  paramBindingPath,
  paramEnclosingDefaults,
  propWritesAlong,
  resolveAccessRoot,
  thisRootType,
  type AccessRoot,
  type DynamicKeyInfo,
  type ParamBindingPath,
  type PropWrite,
} from './escape.ts'
import {
  constOf,
  declaredPropTypes,
  declaredPropTypesStrict,
  enclosingFunction,
  isDeclName,
  isAnswered,
  isInlineFn,
  isNonComputedProtoProp,
  isObjectFreeze,
  isOpaqueLeaf,
  isPrimitiveOnlyType,
  isStateDefinitionCall,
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
  unwrapParens,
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
  /** What is read, in a finding: `initial` where nothing else is said. */
  readonly what?: string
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
      : ts.isTaggedTemplateExpression(target)
        ? `${shown(target.tag)}\`\``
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

/** A call that is not read where it returns: of a function not followed, a constructor, or a template's tag. */
type Unfollowed = TS.CallExpression | TS.NewExpression | TS.TaggedTemplateExpression

const asUnfollowedCall = (env: GraphEnv, node: TS.Node | undefined): Unfollowed | undefined => {
  const { ts } = env
  if (!node) return undefined
  if (ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) return node
  if (ts.isCallExpression(node) && !calledFunction(env, node.expression)) return node
  return undefined
}

/** What a function returns, with the function each is written in and the calls of helpers it returns through. */
type Returned = {
  readonly exprs: Array<{ readonly expr: TS.Node; readonly fn: TS.FunctionLikeDeclaration }>
  readonly calls: Array<{ readonly call: TS.CallExpression; readonly helper: TS.FunctionLikeDeclaration }>
}

/** What `targetFn` returns, through the calls of helpers it returns: each is what that helper returns. */
const returnedExprsOf = (
  env: GraphEnv,
  targetFn: TS.FunctionLikeDeclaration | undefined,
  seen = new Set<TS.Node>(),
  returned: Returned = { exprs: [], calls: [] },
): Returned => {
  const { ts } = env
  if (!targetFn?.body || seen.has(targetFn)) return returned
  seen.add(targetFn)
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
        returned.calls.push({ call: base, helper: inner })
        returnedExprsOf(env, inner, seen, returned)
        return
      }
    }
    returned.exprs.push({ expr: base, fn: targetFn })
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
  return returned
}

const stricterMode = <M extends number>(prev: M | undefined, next: M): M =>
  prev === undefined || next > prev ? next : prev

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
  /** Grows each time a type parameter is given a type it had not been given, or is found unmapped. */
  protected substitutions = 0
  protected readonly unwrapAwait: boolean = false

  constructor(env: GraphEnv, fn: TS.FunctionLikeDeclaration, rootMode: M) {
    this.env = env
    this.fn = fn
    this.seenFns = new Map([[fn, rootMode]])
  }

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

  protected markPropSeen(anchor: TS.Node, props: readonly (string | undefined)[], mode: M): boolean {
    const key = JSON.stringify(props)
    let seenForAnchor = this.seenProps.get(anchor)
    const prev = seenForAnchor?.get(key)
    if (prev !== undefined && mode <= prev) return false
    if (!seenForAnchor) {
      seenForAnchor = new Map()
      this.seenProps.set(anchor, seenForAnchor)
    }
    seenForAnchor.set(key, stricterMode(prev, mode))
    return true
  }

  protected recordTypeArgs(callExpr: TS.CallExpression, helper: TS.FunctionLikeDeclaration): void {
    const { checker } = this.env
    const helperSig = checker.getSignatureFromDeclaration(helper)
    const ownParams = helperSig?.getTypeParameters()
    if (!ownParams?.length) return
    const resolvedSig = checker.getResolvedSignature(callExpr)
    const typeArgs = resolvedSig && checker.getTypeArgumentsForResolvedSignature?.(resolvedSig)
    if (resolvedSig?.declaration !== helper || !typeArgs || typeArgs.length !== ownParams.length) {
      for (const tp of ownParams) {
        if (this.unmappedParams.has(tp)) continue
        this.unmappedParams.add(tp)
        this.substitutions++
      }
      return
    }
    for (let i = 0; i < ownParams.length; i++) {
      const tp = ownParams[i]!
      const list = this.substitutedParams.get(tp) ?? []
      if (list.includes(typeArgs[i]!)) continue
      list.push(typeArgs[i]!)
      this.substitutedParams.set(tp, list)
      this.substitutions++
    }
  }

  protected substitutedArgs(type: TS.Type): readonly TS.Type[] | undefined {
    return type.flags & this.env.ts.TypeFlags.TypeParameter &&
      !this.unmappedParams.has(type) &&
      this.substitutedParams.has(type)
      ? this.substitutedParams.get(type)
      : undefined
  }

  protected gatherFrom(targetFn: TS.FunctionLikeDeclaration, mode: M): void {
    const { ts } = this.env
    if (!targetFn.body) return
    const gather = (node: TS.Node): void => {
      if (ts.isReturnStatement(node)) {
        if (node.expression) this.visitValue(node.expression, targetFn, mode)
        else this.onEmptyReturn(node, mode)
        return
      }
      if (ts.isFunctionLike(node)) return
      ts.forEachChild(node, gather)
    }
    if (ts.isBlock(targetFn.body)) ts.forEachChild(targetFn.body, gather)
    else this.visitValue(targetFn.body, targetFn, mode)
  }

  protected followHelperCall(callExpr: TS.CallExpression, mode: M, recordArgs = true): boolean {
    const helper = calledFunction(this.env, callExpr.expression)
    if (!helper) return false
    if (recordArgs) this.recordTypeArgs(callExpr, helper)
    if (this.markSeen(this.seenFns, helper, mode)) this.gatherFrom(helper, mode)
    return true
  }

  protected visitAssigned(nodes: readonly TS.Node[], fallbackScope: TS.Node | undefined, mode: M): void {
    for (const node of nodes) this.visitValue(node, enclosingFunction(this.env.ts, node) ?? fallbackScope, mode)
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
      // An assignment is what it assigns.
      if (op === ts.SyntaxKind.EqualsToken) {
        this.visitValue(expression.right, scopeFn, mode)
        return
      }
    }
    this.onValueNode(expression, mode)
    if (
      ts.isAsExpression(expression) ||
      ts.isTypeAssertionExpression(expression) ||
      ts.isSatisfiesExpression(expression) ||
      ts.isNonNullExpression(expression)
    ) {
      this.visitValue(expression.expression, scopeFn, mode)
      return
    }
    this.visitAtom(expression, scopeFn, mode)
  }

  protected binaryLeftMode(_op: TS.SyntaxKind, mode: M): M {
    return mode
  }
  protected onAndLeft(_left: TS.Expression, _mode: M): void {}
  protected onEmptyReturn(_node: TS.ReturnStatement, _mode: M): void {}
  protected onValueNode(_expression: TS.Node, _mode: M): void {}
  protected abstract visitAtom(expression: TS.Node, scopeFn: TS.Node | undefined, mode: M): void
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

type ObjectAtInfo = (
  | { readonly kind: 'expr'; readonly expr: TS.Expression; readonly overridden: boolean }
  | { readonly kind: 'getter'; readonly getter: TS.GetAccessorDeclaration; readonly overridden: boolean }
  | { readonly kind: 'none' }
) & {
  /** What is written after the last `at` the object names, under a name not known until it runs: any may be `at`. */
  readonly unnamed: readonly TS.Expression[]
  readonly unnamedGetters: readonly TS.GetAccessorDeclaration[]
  /** What it spreads after the last `at` it names, each of which may carry one. */
  readonly spreads: readonly TS.Expression[]
}

const objectAtProp = (env: GraphEnv, obj: TS.ObjectLiteralExpression): ObjectAtInfo => {
  const { ts } = env
  let expr: TS.Expression | undefined
  let getter: TS.GetAccessorDeclaration | undefined
  let overridden = false
  let unnamed: TS.Expression[] = []
  let unnamedGetters: TS.GetAccessorDeclaration[] = []
  let spreads: TS.Expression[] = []
  // What it inherits (`__proto__:`) is where its `at` comes from where it names none of its own.
  const inherits: TS.Expression[] = []
  const named = (): void => {
    overridden = false
    unnamed = []
    unnamedGetters = []
    spreads = []
  }
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p) && isNonComputedProtoProp(env, p)) {
      inherits.push(p.initializer)
    } else if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
      const name = staticPropName(env, p.name)
      if (name === 'at') {
        expr = ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer
        getter = undefined
        named()
      } else if (name === undefined) {
        if (expr || getter) overridden = true
        if (ts.isPropertyAssignment(p)) unnamed.push(p.initializer)
      }
    } else if (ts.isGetAccessorDeclaration(p)) {
      const name = staticPropName(env, p.name)
      if (name === 'at') {
        getter = p
        expr = undefined
        named()
      } else if (name === undefined) {
        if (expr || getter) overridden = true
        unnamedGetters.push(p)
      }
    } else {
      if (expr || getter) overridden = true
      if (ts.isSpreadAssignment(p)) spreads.push(p.expression)
    }
  }
  const rest = { unnamed, unnamedGetters, spreads }
  if (expr) return { kind: 'expr', expr, overridden, ...rest }
  if (getter) return { kind: 'getter', getter, overridden, ...rest }
  return { kind: 'none', ...rest, spreads: [...spreads, ...inherits] }
}

/** Where a helper was followed from: the call, and the function it was written in. */
type HelperSite = { readonly call: TS.CallExpression; readonly scopeFn: TS.Node | undefined }

/**
 * What is under one of a helper's parameters, along `props`, read at each call of the helper: `at` of it, or it as a
 * value returned (in `mode`). What a call passes may be other than the parameter's type says (`mayDifferFromType`).
 */
type ParamRead = {
  readonly argIndex: number
  readonly props: readonly (string | undefined)[]
  readonly report: TS.Node
  readonly reading: { readonly at: true; readonly awaited: boolean } | { readonly at: false; readonly mode: number }
  readonly done: Set<TS.CallExpression>
}

/**
 * The one judgement both readers make of a value: whether what runs there may be other than what its type says, and
 * if so the form that may make it so, named for the finding. It is an allowlist. A value is what its type says only
 * in a form read here as one:
 *
 * - a literal (a string, a template with nothing in it, a number, a bigint, a regular expression, `true`, `false`,
 *   `null`), the global `undefined`, `void` of anything, and a function written out;
 * - what is in brackets, `satisfies` a type, or is said to be `as const`, where that value is;
 * - either side of `?:`, `&&`, `||`, `??` or `,`, where each is;
 * - a template whose every `${}` is;
 * - an object written out whose every value and spread is, with no accessor and no `__proto__:`, which sets what it
 *   inherits rather than a property of its own;
 * - an array written out whose every element and spread is;
 * - a name of a `const` that is given a value here (not only declared) that is, and, where that value is an object
 *   or array, nothing writes into, nothing outside this file can reach, and no name other than its own is given.
 *
 * Every other form may be other than its type says: a cast, `any`, any call, `new` or tagged template (one followed
 * is read where it returns, not here), `this`, a property, a binding that is not a `const`, and any construct not
 * named above, including JavaScript written after this was. A form left out costs precision, never soundness.
 */
const differsFromType = (env: GraphEnv, node: TS.Node, seen = new Set<TS.Node>()): string | undefined => {
  const { ts, checker } = env
  if (seen.has(node)) return undefined
  seen.add(node)
  if (ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node))
    return differsFromType(env, node.expression, seen)
  if (ts.isAsExpression(node))
    return isConstAssertion(ts, node) ? differsFromType(env, node.expression, seen) : 'a type it is said to be'
  if (ts.isTypeAssertionExpression(node)) return 'a type it is said to be'
  if (ts.isNonNullExpression(node)) return 'a non-null assertion'
  if (
    ts.isStringLiteralLike(node) ||
    ts.isNumericLiteral(node) ||
    ts.isBigIntLiteral(node) ||
    ts.isRegularExpressionLiteral(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isVoidExpression(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword
  )
    return undefined
  if (ts.isIdentifier(node) && node.text === 'undefined' && !symbolOfExpr(env, node)?.valueDeclaration) return undefined
  if (ts.isExpression(node) && checker.getTypeAtLocation(node).flags & ts.TypeFlags.Any) return 'any'
  if (ts.isConditionalExpression(node))
    return differsFromType(env, node.whenTrue, seen) ?? differsFromType(env, node.whenFalse, seen)
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind
    if (
      op === ts.SyntaxKind.QuestionQuestionToken ||
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.AmpersandAmpersandToken ||
      op === ts.SyntaxKind.CommaToken
    )
      return differsFromType(env, node.left, seen) ?? differsFromType(env, node.right, seen)
    if (op === ts.SyntaxKind.EqualsToken) return differsFromType(env, node.right, seen)
    return 'an operator'
  }
  if (ts.isTemplateExpression(node)) {
    for (const span of node.templateSpans) {
      const why = differsFromType(env, span.expression, seen)
      if (why) return why
    }
    return undefined
  }
  if (ts.isObjectLiteralExpression(node)) {
    for (const p of node.properties) {
      if (ts.isPropertyAssignment(p)) {
        if (isNonComputedProtoProp(env, p)) return 'a __proto__ it inherits from'
        const why = differsFromType(env, p.initializer, seen)
        if (why) return why
      } else if (ts.isShorthandPropertyAssignment(p)) {
        const why = differsFromType(env, p.name, seen)
        if (why) return why
      } else if (ts.isSpreadAssignment(p)) {
        const why = differsFromType(env, p.expression, seen)
        if (why) return why
      } else if (!ts.isMethodDeclaration(p)) {
        return 'an accessor'
      }
    }
    return undefined
  }
  if (ts.isArrayLiteralExpression(node)) {
    for (const e of node.elements) {
      const why = differsFromType(env, ts.isSpreadElement(e) ? e.expression : e, seen)
      if (why) return why
    }
    return undefined
  }
  if (ts.isOmittedExpression(node)) return undefined
  if (ts.isIdentifier(node)) {
    const symbol = resolveAlias(env, symbolOfExpr(env, node))
    const kept = constOf(env, node)
    if (kept) return constDiffers(env, kept, symbol, seen)
    const decl = symbol?.valueDeclaration
    if (symbol && decl && ts.isBindingElement(decl) && !isMutableDecl(env, decl))
      return constBindingDiffers(env, symbol, decl, seen)
    return 'a binding that is not a const'
  }
  // What is along a value that is what its type says is what its type says there, under a key that is.
  if (ts.isPropertyAccessExpression(node)) return differsFromType(env, node.expression, seen)
  if (ts.isElementAccessExpression(node))
    return differsFromType(env, node.expression, seen) ?? differsFromType(env, node.argumentExpression, seen)
  return formOf(ts, node)
}

/**
 * What a `const` declared without its value (`declare const`, or given each value of a loop) holds: what its type says
 * is all there is to read of it, and is relied on as the type of a call not followed is.
 */
const DECLARED_ONLY = 'a const declared without its value'

/** `differsFromType` of what a `const` holds wherever it is read by its name. */
const constDiffers = (
  env: GraphEnv,
  kept: TS.VariableDeclaration,
  symbol: TS.Symbol | undefined,
  seen: Set<TS.Node>,
): string | undefined => {
  const { ts, checker } = env
  if (!kept.initializer || isAmbientDecl(env, kept)) return DECLARED_ONLY
  const why = differsFromType(env, kept.initializer, seen)
  if (why) return why
  if (!symbol || isPrimitiveOnlyType(env, checker.getTypeOfSymbolAtLocation(symbol, kept))) return undefined
  return (
    elsewhereDiffers(env, symbol, kept, seen) ??
    objectDiffers(env, symbol, enclosingFunction(ts, kept) ?? kept.getSourceFile(), seen)
  )
}

/**
 * Why what a binding another file can reach holds may be other than what is read of it where it is declared: each
 * other file of the program that writes into it, or gives it to another name, through its name.
 */
const elsewhereDiffers = (env: GraphEnv, symbol: TS.Symbol, decl: TS.Node, seen: Set<TS.Node>): string | undefined => {
  if (!isExportedDecl(env, decl)) return undefined
  // One a namespace exports is a property of the namespace's object, read under names this does not follow.
  for (let cur: TS.Node | undefined = decl.parent; cur; cur = cur.parent)
    if (env.ts.isModuleDeclaration(cur)) return 'an object a namespace holds'
  const own = decl.getSourceFile()
  for (const file of env.program.getSourceFiles()) {
    if (file === own || file.isDeclarationFile) continue
    if (isWrittenThrough(env, symbol, file)) return 'an object another file writes into'
    if (isHeldElsewhere(env, symbol, file, (ref) => givesNothingKept(env, ref, seen)))
      return 'an object another file gives another name'
  }
  return undefined
}

/**
 * `differsFromType` of a name a `const` destructures: what is along its path in what the `const` is given, or its
 * default, where each is, and, where it holds an object, nothing writes into it and no other name holds it.
 */
const constBindingDiffers = (
  env: GraphEnv,
  symbol: TS.Symbol,
  decl: TS.BindingElement,
  seen: Set<TS.Node>,
): string | undefined => {
  const { ts, checker } = env
  const info = bindingRootAndPath(env, decl)
  if (!info) return 'a binding that is not a const'
  const init = info.rootDecl.initializer
  if (!init || isAmbientDecl(env, info.rootDecl)) return DECLARED_ONLY
  for (const given of [...info.defaults, init]) {
    const why = differsFromType(env, given, seen)
    if (why) return why
  }
  if (isPrimitiveOnlyType(env, checker.getTypeOfSymbolAtLocation(symbol, decl))) return undefined
  return (
    elsewhereDiffers(env, symbol, info.rootDecl, seen) ??
    objectDiffers(env, symbol, enclosingFunction(ts, info.rootDecl) ?? info.rootDecl.getSourceFile(), seen)
  )
}

/**
 * Why an object a binding holds may be other than what it was given: something writes into it through the binding,
 * or another name holds it (and may write into it), in `scope`, where all that can see the binding is.
 */
const objectDiffers = (
  env: GraphEnv,
  symbol: TS.Symbol,
  scope: TS.Node | undefined,
  seen: Set<TS.Node>,
): string | undefined => {
  if (isWrittenThrough(env, symbol, scope)) return 'an object written into'
  if (isHeldElsewhere(env, symbol, scope, (ref) => givesNothingKept(env, ref, seen)))
    return 'an object another name is given'
  return undefined
}

/**
 * Whether a use of a name gives what it holds to nothing that keeps it or writes into it: a spread of it into an object
 * or array written out, every value it copies no object or what it is spread into a `const` nothing else differs in; a
 * destructuring of it into bindings each holding no object or one nothing writes into and no other name holds; or an
 * argument of a helper that is followed, whose parameter it is nothing writes into and no other name holds.
 */
const givesNothingKept = (env: GraphEnv, ref: TS.Node, seen: Set<TS.Node>): boolean => {
  const { ts, checker, flags } = env
  // What it holds, or a part of it, as it is passed on: inside an object or array written out, or as either of two
  // values chosen between.
  let cur: TS.Node = ref
  for (let p = cur.parent as TS.Node | undefined; p; p = cur.parent as TS.Node | undefined) {
    if (
      ts.isParenthesizedExpression(p) ||
      ts.isSatisfiesExpression(p) ||
      ts.isAsExpression(p) ||
      ts.isTypeAssertionExpression(p) ||
      ts.isNonNullExpression(p) ||
      ts.isArrayLiteralExpression(p) ||
      ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === cur) ||
      (ts.isConditionalExpression(p) && p.condition !== cur) ||
      (ts.isBinaryExpression(p) &&
        (flags.logicalOps.has(p.operatorToken.kind) ||
          (p.operatorToken.kind === ts.SyntaxKind.CommaToken && p.right === cur)))
    )
      cur = p
    else if (
      (ts.isPropertyAssignment(p) && p.initializer === cur) ||
      (ts.isShorthandPropertyAssignment(p) && p.name === cur)
    )
      cur = p.parent
    else break
  }
  const p = cur.parent as TS.Node | undefined
  if (!p) return false
  // What is written there is written into what it holds; a part that is no object shares nothing, and one only looked
  // at is given to nothing.
  if (isWriteTarget(env, cur)) return false
  if (ts.isExpression(cur) && isPrimitiveOnlyType(env, checker.getTypeAtLocation(cur))) return true
  if (
    ts.isExpressionStatement(p) ||
    ts.isVoidExpression(p) ||
    ts.isTypeOfExpression(p) ||
    (ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) ||
    (ts.isBinaryExpression(p) && flags.safeCompareOps.has(p.operatorToken.kind)) ||
    ((ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p) || ts.isSwitchStatement(p)) &&
      p.expression === cur) ||
    (ts.isConditionalExpression(p) && p.condition === cur)
  )
    return true
  if ((ts.isSpreadAssignment(p) || ts.isSpreadElement(p)) && p.expression === cur) {
    if (copiesNoObject(env, cur, p.parent as TS.Expression)) return true
    return givesNothingKept(env, p.parent, seen)
  }
  // Given to a binding, as its value, its default or what is assigned to it: what that binding does with it.
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && p.initializer === cur) {
    const scope = enclosingFunction(ts, p) ?? p.getSourceFile()
    if (ts.isIdentifier(p.name)) return keepsNothing(env, p, scope, seen)
    return leavesOf(ts, p.name).every((leaf) => keepsNothing(env, leaf, scope, seen))
  }
  // What a loop goes through is given to the name it gives each value.
  if (ts.isForOfStatement(p) && p.expression === cur) {
    const list = p.initializer
    if (!ts.isVariableDeclarationList(list) || list.declarations.length !== 1) return false
    const each = list.declarations[0]!
    const scope = enclosingFunction(ts, p) ?? p.getSourceFile()
    if (ts.isIdentifier(each.name)) return keepsNothing(env, each, scope, seen)
    return leavesOf(ts, each.name).every((leaf) => keepsNothing(env, leaf, scope, seen))
  }
  if (ts.isBinaryExpression(p) && p.right === cur && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const target = unwrapParens(ts, p.left)
    // Written along a binding: what holds it there is the binding, which nothing may write into past it.
    if (target && (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target))) {
      const { root, segs } = extractAccessSegments(env, target)
      const holder = resolveAccessRoot(env, root, segs)
      if (!holder || holder.ownerFn || !isTsSymbol(holder.symbol) || isAmbientDecl(env, holder.decl)) return false
      if (isExportedDecl(env, holder.decl)) return false
      const scope = enclosingFunction(ts, holder.decl) ?? holder.decl.getSourceFile()
      return (
        !isWrittenPast(env, holder.symbol, holder.segs, scope) &&
        !isHeldElsewhere(env, holder.symbol, scope, (ref) => givesNothingKept(env, ref, seen))
      )
    }
    const decl =
      target && ts.isIdentifier(target) ? resolveAlias(env, symbolOfExpr(env, target))?.valueDeclaration : undefined
    if (!decl || !(ts.isVariableDeclaration(decl) || ts.isParameter(decl) || ts.isBindingElement(decl))) return false
    if (!ts.isIdentifier(decl.name) || isExportedDecl(env, decl)) return false
    return keepsNothing(env, decl, enclosingFunction(ts, decl) ?? decl.getSourceFile(), seen)
  }
  if (ts.isCallExpression(p) && p.arguments.includes(cur as TS.Expression)) {
    const index = p.arguments.indexOf(cur as TS.Expression)
    if (p.arguments.slice(0, index).some((a) => ts.isSpreadElement(a))) return false
    const helper = calledFunction(env, p.expression)
    // What `answered` is given goes where the answer it makes does, to the kernel that reads it.
    if (helper && isLibraryAnswered(env, helper)) return givesNothingKept(env, p, seen)
    if (!helper?.body || usesArguments(env, helper)) return false
    const first = helper.parameters[0]
    const param =
      helper.parameters[index + (first && ts.isIdentifier(first.name) && first.name.text === 'this' ? 1 : 0)]
    if (!param || param.dotDotDotToken) return false
    if (ts.isIdentifier(param.name)) return keepsNothing(env, param, helper, seen)
    return leavesOf(ts, param.name).every((leaf) => keepsNothing(env, leaf, helper, seen))
  }
  // What a function the kernel calls returns is the kernel's to read, which keeps none of it; what a helper returns
  // is what each call of it gives on.
  if ((ts.isReturnStatement(p) && p.expression === cur) || (ts.isArrowFunction(p) && p.body === cur)) {
    const fn = ts.isArrowFunction(p) ? p : enclosingFunction(ts, p)
    return Boolean(fn && callsKeepNothing(env, fn, seen))
  }
  return false
}

/**
 * Whether every call of a helper gives what it returns to nothing that keeps it: a function declared, or a `const`
 * given one written out, that no other file reaches and whose name is only called, given to the kernel in a state
 * definition, or given to a `const` of which the same holds.
 */
const callsKeepNothing = (env: GraphEnv, fn: TS.Node, seen: Set<TS.Node>): boolean => {
  const { ts } = env
  if (seen.has(fn)) return true
  seen.add(fn)
  // The function as it is used: itself, in brackets, said to be of a type.
  let used: TS.Node = fn
  while (
    ts.isParenthesizedExpression(used.parent) ||
    ts.isSatisfiesExpression(used.parent) ||
    ts.isAsExpression(used.parent) ||
    ts.isTypeAssertionExpression(used.parent)
  )
    used = used.parent
  const p = used.parent
  if (ts.isFunctionDeclaration(fn)) return Boolean(fn.name) && namedCallsKeepNothing(env, fn, fn.name!, seen)
  if (ts.isCallExpression(p) && p.expression === used) return givesNothingKept(env, p, seen)
  if (ts.isVariableDeclaration(p) && p.initializer === used && ts.isIdentifier(p.name) && constOf(env, p.name))
    return namedCallsKeepNothing(env, p, p.name, seen)
  // A file's default export is used by the name each file that imports it gives it.
  if (ts.isExportAssignment(p) && p.expression === used && !p.isExportEquals) {
    const file = env.checker.getSymbolAtLocation(p.getSourceFile())
    const exported = file && env.checker.getExportsOfModule(file).find((e) => e.name === 'default')
    return Boolean(exported) && namedCallsKeepNothing(env, p, undefined, seen, exported)
  }
  if (isKernelCalled(env, used)) return true
  // A function an object written out holds under a name is what is called by that name on what holds the object.
  const member = ts.isMethodDeclaration(fn)
    ? fn
    : (ts.isPropertyAssignment(p) && p.initializer === used) || (ts.isShorthandPropertyAssignment(p) && p.name === used)
      ? p
      : undefined
  const name = member && staticPropName(env, member.name)
  return Boolean(member && name !== undefined && memberCallsKeepNothing(env, member.parent, name!, seen))
}

/** `callsKeepNothing` of a function under a name of its own: each use of the name. */
const namedCallsKeepNothing = (
  env: GraphEnv,
  holder: TS.FunctionDeclaration | TS.VariableDeclaration | TS.ExportAssignment,
  name: TS.Identifier | undefined,
  seen: Set<TS.Node>,
  symbol = name && env.checker.getSymbolAtLocation(name),
): boolean => {
  const { ts } = env
  // Where its name can be used: the function it is in, or else its file, and every other file where it is exported.
  const scopes: TS.Node[] = isExportedDecl(env, holder)
    ? env.program.getSourceFiles().filter((file) => !file.isDeclarationFile)
    : [enclosingFunction(ts, holder) ?? holder.getSourceFile()]
  let kept = false
  const walk = (node: TS.Node): void => {
    if (kept) return
    if (
      ts.isIdentifier(node) &&
      node !== name &&
      !isDeclName(ts, node) &&
      !ts.isImportSpecifier(node.parent) &&
      !ts.isExportSpecifier(node.parent) &&
      !ts.isImportClause(node.parent) &&
      resolveAlias(env, symbolOfExpr(env, node)) === symbol
    ) {
      kept = !callsKeepNothing(env, node, seen)
      return
    }
    ts.forEachChild(node, walk)
  }
  for (const scope of scopes) {
    const root = ts.isSourceFile(scope) ? scope : (scope as TS.FunctionLikeDeclaration).body
    if (root) walk(root)
  }
  return !kept
}

/**
 * `callsKeepNothing` of a function an object written out holds under `name`: the object is a `const`'s that no other
 * file reaches, each use of which is a call of `name` on it, or a read of some other name of it.
 */
const memberCallsKeepNothing = (env: GraphEnv, obj: TS.Node, name: string, seen: Set<TS.Node>): boolean => {
  const { ts, checker } = env
  let held: TS.Node = obj
  while (ts.isParenthesizedExpression(held.parent) || ts.isSatisfiesExpression(held.parent)) held = held.parent
  const decl = held.parent
  if (!decl || !ts.isVariableDeclaration(decl) || decl.initializer !== held || !ts.isIdentifier(decl.name)) return false
  if (!constOf(env, decl.name) || isExportedDecl(env, decl)) return false
  const symbol = checker.getSymbolAtLocation(decl.name)
  const scope = enclosingFunction(ts, decl) ?? decl.getSourceFile()
  let kept = false
  const walk = (node: TS.Node): void => {
    if (kept) return
    if (
      ts.isIdentifier(node) &&
      node !== decl.name &&
      !isDeclName(ts, node) &&
      resolveAlias(env, symbolOfExpr(env, node)) === symbol
    ) {
      let used: TS.Node = node
      while (ts.isParenthesizedExpression(used.parent)) used = used.parent
      const access = used.parent
      const key =
        ts.isPropertyAccessExpression(access) && access.expression === used
          ? access.name.text
          : ts.isElementAccessExpression(access) && access.expression === used
            ? staticElementKey(env, access.argumentExpression)
            : null
      if (key === null || key === undefined) kept = true
      else if (key === name) {
        let callee: TS.Node = access
        while (ts.isParenthesizedExpression(callee.parent)) callee = callee.parent
        const call = callee.parent
        kept = !ts.isCallExpression(call) || call.expression !== callee || !givesNothingKept(env, call, seen)
      }
      return
    }
    ts.forEachChild(node, walk)
  }
  const root = ts.isSourceFile(scope) ? scope : (scope as TS.FunctionLikeDeclaration).body
  if (root) walk(root)
  return !kept
}

/** Whether a function is this package's `answered`: declared so in the file that also declares `state` and `forNet`. */
const isLibraryAnswered = (env: GraphEnv, fn: TS.FunctionLikeDeclaration): boolean => {
  const { ts, checker } = env
  if (!ts.isFunctionDeclaration(fn) || fn.name?.text !== 'answered') return false
  const file = checker.getSymbolAtLocation(fn.getSourceFile())
  const exported = file ? checker.getExportsOfModule(file).map((e) => e.name) : []
  return ['answered', 'state', 'forNet'].every((name) => exported.includes(name))
}

/** The names a destructuring pattern binds, however deep. */
const leavesOf = (ts: GraphEnv['ts'], pattern: TS.BindingPattern): TS.BindingElement[] => {
  const leaves: TS.BindingElement[] = []
  for (const e of pattern.elements) {
    if (ts.isOmittedExpression(e)) continue
    if (ts.isIdentifier(e.name)) leaves.push(e)
    else leaves.push(...leavesOf(ts, e.name))
  }
  return leaves
}

/**
 * Whether a function is written in a state definition, where only the kernel calls it: a function or method written
 * as a property of the object a state-definition call is given, or of one written inside it, or of one given to a
 * helper the kernel passes such a function (a table's `single`).
 */
const isKernelCalled = (env: GraphEnv, fn: TS.Node): boolean => {
  const { ts } = env
  let cur: TS.Node = fn
  for (;;) {
    const p = cur.parent as TS.Node | undefined
    if (!p) return false
    if (ts.isParenthesizedExpression(p) || ts.isSatisfiesExpression(p)) cur = p
    else if (
      (ts.isPropertyAssignment(p) && p.initializer === cur) ||
      (ts.isShorthandPropertyAssignment(p) && p.name === cur)
    )
      cur = p.parent
    else if (ts.isMethodDeclaration(cur) && ts.isObjectLiteralExpression(p)) cur = p
    else if (ts.isObjectLiteralExpression(cur) && ts.isCallExpression(p) && p.arguments.includes(cur)) {
      if (p.arguments[0] === cur && isStateDefinitionCall(env, p)) return true
      // Or of one given to a helper the kernel passes a function it calls, such as a table's `single`.
      const callee = unwrapParens(ts, p.expression)
      const decl = callee && ts.isIdentifier(callee) ? symbolOfExpr(env, callee)?.valueDeclaration : undefined
      const owner = decl && paramBindingPath(env, decl)?.owner
      return Boolean(owner && isKernelCalled(env, owner))
    } else return false
  }
}

/** Whether a binding holds no object, or one that nothing writes into through it and no other name holds in `scope`. */
const keepsNothing = (
  env: GraphEnv,
  binding: TS.BindingElement | TS.ParameterDeclaration | TS.VariableDeclaration,
  scope: TS.Node,
  seen: Set<TS.Node>,
): boolean => {
  const { checker } = env
  const symbol = checker.getSymbolAtLocation(binding.name)
  if (!symbol) return false
  if (isPrimitiveOnlyType(env, checker.getTypeOfSymbolAtLocation(symbol, binding))) return true
  if (seen.has(binding)) return true
  seen.add(binding)
  return !objectDiffers(env, symbol, scope, seen)
}

/** Whether a function reads its arguments through `arguments`, under which any of them may be kept. */
const usesArguments = (env: GraphEnv, fn: TS.FunctionLikeDeclaration): boolean => {
  const { ts } = env
  let found = false
  const walk = (node: TS.Node): void => {
    if (found) return
    if (ts.isIdentifier(node) && node.text === 'arguments' && !isDeclName(ts, node)) {
      found = true
      return
    }
    if (ts.isFunctionLike(node) && !ts.isArrowFunction(node)) return
    ts.forEachChild(node, walk)
  }
  if (fn.body) ts.forEachChild(fn.body, walk)
  return found
}

/** Whether every value a spread copies is no object, so that the copy shares nothing it holds. */
const copiesNoObject = (env: GraphEnv, spread: TS.Node, into: TS.Expression): boolean => {
  const { ts, checker } = env
  return members(checker.getTypeAtLocation(spread)).every((m) => {
    if (!(m.flags & ts.TypeFlags.Object) || m.getCallSignatures().length || m.getConstructSignatures().length)
      return false
    if (checker.isArrayType(m) || checker.isTupleType(m))
      return (
        ts.isArrayLiteralExpression(into) &&
        checker.getTypeArguments(m as TS.TypeReference).every((t) => isPrimitiveOnlyType(env, t))
      )
    return (
      checker.getPropertiesOfType(m).every((prop) => isPrimitiveOnlyType(env, checker.getTypeOfSymbol(prop))) &&
      checker.getIndexInfosOfType(m).every((info) => isPrimitiveOnlyType(env, info.type))
    )
  })
}

/**
 * Why what is along a path under a binding may be other than what is read of it there: what the binding was given,
 * and each assignment through its own name along the path, in the scope that can see it. `this` may be any object a
 * function is called on; the arguments the kernel passes the function read (`readerFn`) are what their types say;
 * and any other binding may be written where it is not read, from another file or by a name other than its own.
 */
const containerDiffers = (env: GraphEnv, root: AccessRoot, readerFn: TS.Node): string | undefined => {
  const { ts } = env
  const { symbol, decl } = root
  if (!isTsSymbol(symbol)) return 'this'
  // What the kernel passes is what its type says: its data is frozen, and so is all of the scope but the event, which
  // is read as any other binding is, since whatever it is given to may write into it.
  const kernelGiven = paramBindingPath(env, decl)
  if (kernelGiven?.owner === readerFn && kernelGiven.argIndex > 0) return undefined
  if (isAmbientDecl(env, decl)) return DECLARED_ONLY
  const elsewhere = elsewhereDiffers(env, symbol, decl, new Set())
  if (elsewhere) return elsewhere
  if (ts.isClassLike(decl) && hasThis(ts, decl)) return 'a class its own code may write through this'
  const scope = enclosingFunction(ts, decl) ?? decl.getSourceFile()
  if (isMutableDecl(env, decl) && localAssignments(env, symbol, decl, scope).opaque)
    return 'a binding written where it is not read'
  if (isWrittenUnread(env, symbol, scope)) return 'an object written where it is not read'
  if (isHeldElsewhere(env, symbol, scope, (ref) => givesNothingKept(env, ref, new Set())))
    return 'an object another name is given'
  return undefined
}

/** Whether `this` is written anywhere in a class, where it may be the class itself. */
const hasThis = (ts: GraphEnv['ts'], node: TS.Node): boolean =>
  node.kind === ts.SyntaxKind.ThisKeyword || Boolean(ts.forEachChild(node, (child) => hasThis(ts, child) || undefined))

/** What a form is called in a finding, where it is read no further. */
const formOf = (ts: GraphEnv['ts'], node: TS.Node): string => {
  if (ts.isCallExpression(node)) return 'a call'
  if (ts.isNewExpression(node)) return 'a new expression'
  if (ts.isTaggedTemplateExpression(node)) return 'a tagged template'
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return 'a property'
  if (node.kind === ts.SyntaxKind.ThisKeyword) return 'this'
  if (ts.isAwaitExpression(node)) return 'await'
  if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node) || ts.isTypeOfExpression(node))
    return 'an operator'
  return `a form not read (${ts.SyntaxKind[node.kind]})`
}

/** Whether a form makes no object whatever its parts hold, and so no change, whatever its type was worked out to be. */
const isAlwaysPrimitive = (ts: GraphEnv['ts'], node: TS.Node): boolean => {
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind
    return !(
      (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment) ||
      op === ts.SyntaxKind.QuestionQuestionToken ||
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.AmpersandAmpersandToken ||
      op === ts.SyntaxKind.CommaToken
    )
  }
  return (
    ts.isStringLiteralLike(node) ||
    ts.isNumericLiteral(node) ||
    ts.isBigIntLiteral(node) ||
    ts.isTemplateExpression(node) ||
    ts.isPrefixUnaryExpression(node) ||
    ts.isPostfixUnaryExpression(node) ||
    ts.isTypeOfExpression(node) ||
    ts.isVoidExpression(node) ||
    ts.isDeleteExpression(node) ||
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword
  )
}

/** Whether a value written here may be other than its type says (`differsFromType`). */
const mayDifferFromType = (env: GraphEnv, node: TS.Node): boolean => differsFromType(env, node) !== undefined

/** `literalPropsAtAny`, where a spread of a value that is what its type says is read by the type it is spread into. */
const literalPropsAtAnyTyped = (
  env: GraphEnv,
  expr: TS.Node,
  props: readonly (string | undefined)[],
): ReturnType<typeof literalPropsAtAny> =>
  literalPropsAtAny(env, expr, props, (spread) => !mayDifferFromType(env, spread))

/** A value `at` is read from by where it was written, not only by what type it is said to have. */
type AtAccess = {
  readonly report: TS.Node
  readonly root: TS.Node | undefined
  readonly segs: readonly (string | undefined)[]
  /** Whether a type the value is said to be, rather than the one it was made with, is on the way to it. */
  readonly unsafe: boolean
  /** What type the value is said to have where it is read. */
  readonly typesAt: () => { types: TS.Type[]; opaque: boolean }
}

const hasSpreadUpTo = (ts: GraphEnv['ts'], call: TS.CallExpression, argIndex: number): boolean => {
  const limit = Math.min(call.arguments.length, argIndex + 1)
  for (let i = 0; i < limit; i++) if (ts.isSpreadElement(call.arguments[i]!)) return true
  return false
}

const MAX_HELPER_PROP_CHAIN = 16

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

const RETURN_NORMAL = 0
const RETURN_CHANGE = 1
type ReturnMode = typeof RETURN_NORMAL | typeof RETURN_CHANGE

class ReturnReader extends BodyReader<ReturnMode> {
  readonly #host: ReadWrittenHost
  readonly #answering: boolean
  readonly #returned = new Set<TS.Node>()
  readonly #extraReturned: Array<{
    readonly node: TS.Node
    readonly types: readonly TS.Type[]
    readonly mode: ReturnMode
  }> = []
  /** Of what is returned: changes an answer comes with, `const`s kept elsewhere, and unfollowed calls/constructors. */
  readonly #changes = new Set<TS.Node>()
  readonly #keptElsewhere = new Set<TS.Node>()
  readonly #unfollowedCalls = new Map<TS.Node, Unfollowed>()
  readonly #declaredTypes = new Map<TS.Node, TS.Type[]>()
  /**
   * Of what is returned, each value every source of which was read where it was written: what a helper followed
   * returns, an object written out, a binding nothing writes into but where it is read, the kernel's own arguments.
   * Any other is read by its type alone, which says where it goes only where `differsFromType` says it can be nothing
   * else.
   */
  readonly #read = new Set<TS.Node>()
  readonly #pendingBindings = new Set<TS.Node>()
  /** Each helper followed and the calls it was followed from, where what its parameters hold is written. */
  readonly #helperCalls = new Map<TS.FunctionLikeDeclaration, HelperSite[]>()
  readonly #paramReads = new Map<TS.FunctionLikeDeclaration, Map<string, ParamRead>>()
  /** Whether all a helper returns along a path was read, by the path, once it has been read. */
  readonly #helperPropsRead = new Map<TS.FunctionLikeDeclaration, Map<string, boolean>>()
  /**
   * Each reading of `at` made, by what it was made from. Made again from the same, it reads what it read the first
   * time, so it is made once, however many ways lead to it: a helper two calls in another reach is read once, not once
   * for each. What a generic helper's type parameters are given is read in it too, and a type one is newly given makes
   * each reading again.
   */
  readonly #atReads = new Set<string>()
  #atReadsWith = 0
  readonly #nodeIds = new Map<TS.Node, number>()
  protected override readonly unwrapAwait = true

  constructor(fn: TS.FunctionLikeDeclaration, host: ReadWrittenHost) {
    super(host.env, fn, RETURN_NORMAL)
    this.#host = host
    this.#answering = host.table === 'answers'
  }

  #nodeId(node: TS.Node | undefined): number {
    if (!node) return -1
    let id = this.#nodeIds.get(node)
    if (id === undefined) {
      id = this.#nodeIds.size
      this.#nodeIds.set(node, id)
    }
    return id
  }

  /** Whether this reading of `at` is one not made before. */
  #firstAtRead(
    kind: string,
    nodes: readonly (TS.Node | undefined)[],
    props: readonly (string | undefined)[],
    awaited: boolean,
  ): boolean {
    if (this.#atReadsWith !== this.substitutions) {
      this.#atReads.clear()
      this.#atReadsWith = this.substitutions
    }
    const key = `${kind}:${nodes.map((n) => this.#nodeId(n)).join(',')}:${awaited ? 1 : 0}:${JSON.stringify(props)}`
    if (this.#atReads.has(key)) return false
    this.#atReads.add(key)
    return true
  }

  /** What may be other than what is read fails, and what is declared without its value is relied on. */
  #differs(why: string, node: TS.Node): void {
    if (why !== DECLARED_ONLY) {
      this.#fail(why, node)
      return
    }
    this.#host.markReliedOnCallType()
    if (this.#host.strict) this.#fail(why, node)
  }

  #fail(reason: string, node: TS.Node): void {
    this.#host.markAnywhere(
      `could not statically read moves of ${where(this.#host.path, this.#host.on)} (${reason})`,
      node,
    )
  }

  #hasVisibleDirectEval(decl: TS.Node, owner: TS.Node | undefined, scopeFn: TS.Node | undefined): boolean {
    const evalScope = owner ?? decl.getSourceFile()
    if (hasDirectEval(this.env, evalScope)) return true
    if (scopeFn && !isWithin(scopeFn, evalScope) && hasDirectEval(this.env, scopeFn)) return true
    return !isWithin(this.fn, evalScope) && hasDirectEval(this.env, this.fn)
  }

  #processReturned(expression: TS.Node, exprTypes: readonly TS.Type[], isChange: boolean, fromDeclared: boolean): void {
    const { ts, checker } = this.env
    // What a type that is no object says is all there is; any other may be said of a value that is more.
    const mayBeMore = (type: TS.Type): boolean =>
      this.#keptElsewhere.has(expression) && !(type.flags & this.env.flags.tsPrimitive)
    for (const made of exprTypes.flatMap((t) => unwrap(this.env, t))) {
      if (made.flags & ts.TypeFlags.Any) {
        this.#fail('returns any', expression)
        continue
      }
      // An answer that comes with a change goes where the change does.
      const nextSym = made.getProperty('next')
      const withChange = Boolean(nextSym && made.getProperty('answer'))
      const change = isChange
        ? [made]
        : withChange && nextSym
          ? real(this.env, typeOf(this.env, nextSym))
          : this.#answering
            ? []
            : [made]
      if (!change.length && !withChange && mayBeMore(made)) {
        this.#fail('value is declared elsewhere', expression)
      } else if (
        this.#unfollowedCalls.has(expression) &&
        (change.length || withChange || mayCarryAnswered(this.env, made))
      ) {
        // What a call not followed returns is what its type says only where the type is all that is read, and a
        // change it makes is read nowhere else.
        this.#host.markReliedOnCallType()
        if (this.#host.strict) this.#failUnfollowed(expression)
      } else if (!change.length && !withChange && fromDeclared && mayCarryAnswered(this.env, made)) {
        this.#fail(`type ${checker.typeToString(made)} could not be statically read`, expression)
      }
      for (const each of change) this.#recordChangeMoves(each, mayBeMore, expression, fromDeclared)
    }
  }

  run(): void {
    this.gatherFrom(this.fn, RETURN_NORMAL)
    const { checker } = this.env
    // Read as it grows: a call found while reading `at` may pass a helper's parameter a value that is then returned.
    const processed = new Set<TS.Node>()
    let extraIdx = 0
    let progressed = true
    while (progressed) {
      progressed = false
      for (const expression of [...this.#returned]) {
        if (processed.has(expression)) continue
        processed.add(expression)
        progressed = true
        const exprTypes = this.#declaredTypes.get(expression) ?? [checker.getTypeAtLocation(expression)]
        this.#processReturned(expression, exprTypes, this.#changes.has(expression), this.#declaredTypes.has(expression))
      }
      while (extraIdx < this.#extraReturned.length) {
        const entry = this.#extraReturned[extraIdx++]!
        progressed = true
        this.#processReturned(entry.node, entry.types, entry.mode === RETURN_CHANGE, true)
      }
    }
    for (const [owner, reads] of this.#paramReads) {
      if (this.#helperCalls.get(owner)?.length) continue
      for (const read of reads.values()) this.#fail('uncalled helper parameter', read.report)
    }
    const { ts } = this.env
    for (const expression of this.#returned) {
      if (this.#read.has(expression) || this.#unfollowedCalls.has(expression) || isAlwaysPrimitive(ts, expression))
        continue
      // A value of type `any` is said to be one where it is returned.
      if (this.env.checker.getTypeAtLocation(expression).flags & ts.TypeFlags.Any) continue
      // A value said to be of a type is read as what is under it, which is read for itself.
      if (
        ts.isAsExpression(expression) ||
        ts.isTypeAssertionExpression(expression) ||
        ts.isSatisfiesExpression(expression) ||
        ts.isNonNullExpression(expression)
      )
        continue
      const why = differsFromType(this.env, expression)
      if (why) this.#differs(why, expression)
    }
  }

  #recordHelperCall(helper: TS.FunctionLikeDeclaration, call: TS.CallExpression, scopeFn: TS.Node | undefined): void {
    let sites = this.#helperCalls.get(helper)
    if (!sites) {
      sites = []
      this.#helperCalls.set(helper, sites)
    }
    if (sites.some((site) => site.call === call)) return
    const site = { call, scopeFn }
    sites.push(site)
    for (const read of this.#paramReads.get(helper)?.values() ?? []) this.#readParamAtCall(read, site)
  }

  /**
   * What is under a helper's parameter, along `props`, is also what each call of the helper passes there, read as it
   * was written where it may be other than the parameter's type says, and each call found later is read too. `at` is
   * also what a default of the parameter gives (a value returned reads its defaults as the parameter's values).
   */
  #readParam(
    pInfo: ParamBindingPath,
    decl: TS.Node,
    props: readonly (string | undefined)[],
    report: TS.Node,
    reading: ParamRead['reading'],
  ): void {
    const { ts } = this.env
    if (pInfo.isRest) {
      this.#fail('rest parameter binding', report)
      return
    }
    const full = [...pInfo.props, ...props]
    if (full.length > MAX_HELPER_PROP_CHAIN) {
      this.#fail('recursive helper parameter chain', report)
      return
    }
    if (reading.at) {
      const defaults = [
        ...(initializerOf(ts, decl) ? [{ initializer: initializerOf(ts, decl)!, props: [] }] : []),
        ...paramEnclosingDefaults(this.env, decl),
      ]
      for (const def of defaults)
        if (mayDifferFromType(this.env, def.initializer))
          this.#recordAtPath(def.initializer, [...def.props, ...props], report, pInfo.owner, new Set(), reading.awaited)
    }
    const key = `${pInfo.argIndex}:${JSON.stringify(full)}:${reading.at ? `at${reading.awaited ? 1 : 0}` : reading.mode}`
    let reads = this.#paramReads.get(pInfo.owner)
    if (!reads) {
      reads = new Map()
      this.#paramReads.set(pInfo.owner, reads)
    }
    if (reads.has(key)) return
    const read: ParamRead = { argIndex: pInfo.argIndex, props: full, report, reading, done: new Set() }
    reads.set(key, read)
    for (const site of this.#helperCalls.get(pInfo.owner) ?? []) this.#readParamAtCall(read, site)
  }

  #tryReadSafeHandlerParamArg(arg: TS.Node, read: ParamRead): boolean {
    const { ts, checker } = this.env
    if (hasUnsafeAssertion(ts, arg)) return false
    const cur = stripSafeWrappers(ts, arg)
    const { root, segs } = extractAccessSegments(this.env, cur)
    const resolved = resolveAccessRoot(this.env, root, segs)
    if (!resolved || !root || !isTsSymbol(resolved.symbol)) return false
    const pInfo = paramBindingPath(this.env, resolved.decl)
    if (!pInfo || pInfo.isRest || pInfo.hasOwnDefault || pInfo.hasEnclosingDefault) return false
    const { values, opaque, unchecked } = localAssignments(this.env, resolved.symbol, resolved.decl, pInfo.owner)
    if (unchecked || opaque || values.length > 0) return false
    if (!isSafeParamArg(this.env, resolved.symbol, pInfo.owner, root)) return false
    if (pInfo.owner !== this.fn) {
      this.#readParam(pInfo, resolved.decl, [...resolved.segs, ...read.props], read.report, read.reading)
      return true
    }
    const paramType = checker.getTypeAtLocation(pInfo.param)
    const fullProps = [...pInfo.props, ...resolved.segs, ...read.props]
    const { types, opaque: propOpaque } = declaredPropTypes(this.env, paramType, fullProps)
    if (propOpaque || !types.length) {
      this.#fail('property type could not be resolved', read.report)
      return true
    }
    const mode = read.reading.at ? RETURN_NORMAL : (read.reading.mode as ReturnMode)
    this.#extraReturned.push({ node: read.report, types, mode })
    return true
  }

  #readParamAtCall(read: ParamRead, site: HelperSite): void {
    if (read.done.has(site.call)) return
    read.done.add(site.call)
    if (hasSpreadUpTo(this.env.ts, site.call, read.argIndex)) {
      this.#fail('spread helper argument', read.report)
      return
    }
    const arg = site.call.arguments[read.argIndex]
    if (!arg || !mayDifferFromType(this.env, arg)) return
    const { reading } = read
    if (reading.at) {
      this.#recordAtPath(arg, read.props, read.report, site.scopeFn, new Set(), reading.awaited)
      return
    }
    const mode = reading.mode as ReturnMode
    if (!read.props.length) {
      this.visitValue(arg, site.scopeFn, mode)
      return
    }
    if (this.#tryReadSafeHandlerParamArg(arg, read)) return
    if (!this.#followContainerProps(read.report, arg, read.props, mode, site.scopeFn, false))
      this.#fail('helper argument could not be read', read.report)
  }

  /** `at` of what is found along `props` from `base`, read where it was written. */
  #recordAtPath(
    base: TS.Node,
    props: readonly (string | undefined)[],
    report: TS.Node,
    scopeFn: TS.Node | undefined,
    seen: Set<TS.Node>,
    awaited: boolean,
  ): void {
    const { ts, checker } = this.env
    if (!props.length) {
      this.#recordAtExpr(base, scopeFn, seen, awaited)
      return
    }
    const cur = unwrapAssertions(ts, base)
    if (!cur || seen.has(cur)) return
    if (!this.#firstAtRead('path', [base, report, scopeFn], props, awaited)) return
    const nextSeen = new Set(seen)
    nextSeen.add(cur)
    if (ts.isConditionalExpression(cur)) {
      this.#recordAtPath(cur.whenTrue, props, report, scopeFn, nextSeen, awaited)
      this.#recordAtPath(cur.whenFalse, props, report, scopeFn, nextSeen, awaited)
      return
    }
    if (ts.isBinaryExpression(cur)) {
      const op = cur.operatorToken.kind
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
        this.#recordAtPath(cur.left, props, report, scopeFn, nextSeen, awaited)
        this.#recordAtPath(cur.right, props, report, scopeFn, nextSeen, awaited)
        return
      }
      if (op === ts.SyntaxKind.CommaToken || op === ts.SyntaxKind.AmpersandAmpersandToken) {
        this.#recordAtPath(cur.right, props, report, scopeFn, nextSeen, awaited)
        return
      }
    }
    const { root, segs } = extractAccessSegments(this.env, base)
    this.#recordAtAccess(
      {
        report,
        root,
        segs: [...segs, ...props],
        unsafe: hasUnsafeAssertion(ts, base),
        typesAt: () => declaredPropTypes(this.env, checker.getTypeAtLocation(base), props),
      },
      scopeFn,
      nextSeen,
      awaited,
    )
  }

  #hasAnswerChange(exprType: TS.Type): boolean {
    return unwrap(this.env, exprType).some((made) => Boolean(made.getProperty('next') && made.getProperty('answer')))
  }

  #shouldRecordTypeArgs(callExpr: TS.CallExpression, helper: TS.FunctionLikeDeclaration, mode: ReturnMode): boolean {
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

  protected override visitAtom(expression: TS.Node, scopeFn: TS.Node | undefined, mode: ReturnMode): void {
    const { ts, checker } = this.env
    if (ts.isCallExpression(expression)) {
      if (isAnswered(this.env, expression.expression, this.#host.library)) {
        this.#read.add(expression)
        if (expression.arguments[1]) this.visitValue(expression.arguments[1], scopeFn, RETURN_CHANGE)
        return
      }
      const helper = calledFunction(this.env, expression.expression)
      if (!helper) {
        this.#unfollowedCalls.set(expression, expression)
        return
      }
      this.#read.add(expression)
      this.#recordHelperCall(helper, expression, scopeFn)
      this.followHelperCall(expression, mode, this.#shouldRecordTypeArgs(expression, helper, mode))
      return
    }
    if (ts.isNewExpression(expression) || ts.isTaggedTemplateExpression(expression)) {
      this.#unfollowedCalls.set(expression, expression)
      return
    }
    // What an object spreads after the last `at` it names is where its `at` comes from, as if it were returned.
    if (ts.isObjectLiteralExpression(expression)) {
      this.#read.add(expression)
      for (const spread of objectAtProp(this.env, expression).spreads) this.visitValue(spread, scopeFn, mode)
      return
    }
    const kept = constOf(this.env, expression)
    if (kept?.initializer) {
      const sym = resolveAlias(
        this.env,
        ts.isIdentifier(expression) ? symbolOfExpr(this.env, expression) : checker.getSymbolAtLocation(expression),
      )
      const owner = enclosingFunction(ts, kept)
      const initBase = unwrapAssertions(ts, kept.initializer)
      const immutablePrimitive = Boolean(initBase && isFreshPrimitive(this.env, initBase))
      if (!immutablePrimitive && this.#hasVisibleDirectEval(kept, owner, scopeFn))
        this.#fail('binding written by a direct eval', expression)
      // What it was given is read, and what is written into it through its name; what else may be written into it
      // is not.
      if (immutablePrimitive || (sym && !containerDiffers(this.env, { symbol: sym, decl: kept, segs: [] }, this.fn)))
        this.#read.add(expression)
      if (
        sym &&
        !immutablePrimitive &&
        !(this.isLocalScope(owner, scopeFn) && isUnescapedLocalObject(this.env, sym, kept, owner, []))
      )
        this.#declaredTypes.set(expression, [checker.getTypeOfSymbolAtLocation(sym, kept)])
      if (!this.markSeen(this.seenConsts, kept, mode)) return
      this.visitValue(kept.initializer, owner ?? scopeFn, mode)
      if (sym && !immutablePrimitive)
        this.#readWritesPast(
          this.#writesAlong(sym, kept, [], owner, scopeFn, this.isLocalScope(owner, scopeFn)),
          expression,
          mode,
        )
      return
    }
    // Ambient `declare const` has no initializer in a VariableStatement; a `for (const x of ...)` loop binding is read by its declared symbol type.
    if (kept && kept.parent?.parent && ts.isVariableStatement(kept.parent.parent)) {
      this.#keptElsewhere.add(expression)
      return
    }
    if (kept) {
      const sym = resolveAlias(this.env, symbolOfExpr(this.env, expression))
      if (sym) {
        const declared = checker.getTypeOfSymbolAtLocation(sym, kept)
        if (
          !isPrimitiveOnlyType(this.env, declared) &&
          this.#hasVisibleDirectEval(kept, enclosingFunction(ts, kept), scopeFn)
        )
          this.#fail('binding written by a direct eval', expression)
        this.#declaredTypes.set(expression, [declared])
      }
      return
    }
    if (ts.isIdentifier(expression)) this.#followVar(expression, scopeFn, mode)
    else if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression))
      this.#followProp(expression, scopeFn, mode)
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

  #followOuterVar(
    expression: TS.Node,
    symbol: TS.Symbol,
    decl: TS.Node,
    scopeFn: TS.Node | undefined,
    mode: ReturnMode,
    owner?: TS.Node,
  ): void {
    const { ts, checker } = this.env
    const declared = checker.getTypeOfSymbolAtLocation(symbol, decl)
    const outerScope = owner ?? decl.getSourceFile()
    if (outerScope && hasDirectEval(this.env, outerScope)) this.#fail('binding written by a direct eval', expression)
    if (!isPrimitiveOnlyType(this.env, declared))
      this.#readWritesPast(this.#writesAlong(symbol, decl, [], owner, scopeFn, false), expression, mode)
    if (isAmbientDecl(this.env, decl) || isExportedDecl(this.env, decl) || !outerScope) {
      this.#declaredTypes.set(expression, [declared])
      return
    }
    const init = initializerOf(ts, decl)
    const { values, opaque, unchecked } = localAssignments(this.env, symbol, decl, outerScope)
    if (unchecked) this.#fail('binding written by a direct eval', expression)
    const freshInit = Boolean(init && isFreshContainer(this.env, init, []))
    const mutated =
      opaque ||
      values.length > (init ? 1 : 0) ||
      (!isPrimitiveOnlyType(this.env, declared) && (!freshInit || isBindingEscaped(this.env, symbol, outerScope)))
    if (mutated) this.#declaredTypes.set(expression, [declared])
    // Each value it is given is read, where nothing writes into what it holds some other way.
    if (!opaque && !unchecked && !containerDiffers(this.env, { symbol, decl, segs: [] }, this.fn)) {
      this.#read.add(expression)
      if (this.markSeen(this.seenVars, decl, mode)) this.visitAssigned(values, outerScope, mode)
    }
  }

  /**
   * What a followed helper returns, along `props`, read where it was written; whether every value it returns was.
   * Read again by the same path, it says what it said the first time (and, while it is being read, that it was).
   */
  #followHelperReturnProps(
    expression: TS.Node,
    helper: TS.FunctionLikeDeclaration,
    props: readonly (string | undefined)[],
    mode: ReturnMode,
  ): boolean {
    const { ts } = this.env
    const key = JSON.stringify(props)
    let readFor = this.#helperPropsRead.get(helper)
    if (!readFor) {
      readFor = new Map()
      this.#helperPropsRead.set(helper, readFor)
    }
    if (!this.markPropSeen(helper, props, mode)) return readFor.get(key) ?? true
    const returned = returnedExprsOf(this.env, helper)
    // What a helper it returns through is passed there is what that helper's parameters hold.
    for (const { call, helper: inner } of returned.calls)
      this.#recordHelperCall(inner, call, enclosingFunction(ts, call))
    let read = true
    for (const { expr: ret, fn } of returned.exprs)
      if (!this.#followContainerProps(expression, ret, props, mode, fn, true)) read = false
    readFor.set(key, read)
    return read
  }

  /**
   * What is along `props` in a container, read where it was written: what a helper returns there, what an object or
   * array written out holds there, what the binding it is holds there and has written there after, and what is passed
   * to a helper's parameter there. Whether every value it may hold there was read; a call not followed is relied on
   * instead, and a binding something writes into some other way fails.
   */
  #followContainerProps(
    expression: TS.Node,
    containerExpr: TS.Node,
    props: readonly (string | undefined)[],
    mode: ReturnMode,
    scopeFn: TS.Node | undefined,
    allowLit: boolean,
    seenContainers = new Set<TS.Node>(),
  ): boolean {
    const { ts } = this.env
    const { base } = unwrapCallBase(this.env, containerExpr)
    if (!base) return false
    if (seenContainers.has(base)) return true
    seenContainers.add(base)
    if (ts.isCallExpression(base)) {
      const helper = calledFunction(this.env, base.expression)
      if (!helper) {
        this.#unfollowedCalls.set(expression, base)
        return true
      }
      this.#recordHelperCall(helper, base, scopeFn)
      if (this.#shouldRecordTypeArgs(base, helper, mode)) this.recordTypeArgs(base, helper)
      return this.#followHelperReturnProps(expression, helper, props, mode)
    }
    if (ts.isNewExpression(base) || ts.isTaggedTemplateExpression(base)) {
      this.#unfollowedCalls.set(expression, base)
      return true
    }
    const follow = (node: TS.Node, rest: readonly (string | undefined)[]): boolean =>
      this.#followContainerProps(expression, node, rest, mode, scopeFn, allowLit, seenContainers)
    if (ts.isConditionalExpression(base))
      return [follow(base.whenTrue, props), follow(base.whenFalse, props)].every(Boolean)
    if (!props.length) {
      // Where the type it is read by says where it goes, only what may be other than that type is read.
      if (allowLit || mayDifferFromType(this.env, base)) this.visitValue(base, scopeFn, mode)
      return true
    }
    // A step at a time through what is written out: under the name looked for (or, for a name not known until it
    // runs, any), what it is given, what it spreads and what it inherits may each be what is there.
    const [head, ...rest] = props
    if (ts.isObjectLiteralExpression(base)) {
      let read = true
      for (const p of base.properties) {
        if (ts.isSpreadAssignment(p)) {
          if (!follow(p.expression, props)) read = false
        } else if (ts.isPropertyAssignment(p) && isNonComputedProtoProp(this.env, p)) {
          if (!follow(p.initializer, props)) read = false
        } else if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
          const name = staticPropName(this.env, p.name)
          if (head === undefined || name === undefined || name === head)
            if (!follow(ts.isPropertyAssignment(p) ? p.initializer : p.name, rest)) read = false
        } else {
          const name = p.name ? staticPropName(this.env, p.name) : undefined
          if (head === undefined || name === undefined || name === head) read = false
        }
      }
      return read
    }
    if (ts.isArrayLiteralExpression(base)) {
      if (head !== undefined && !/^\d+$/.test(head)) return false
      const index = head === undefined ? -1 : Number(head)
      const spreadBefore = base.elements.some((e, i) => ts.isSpreadElement(e) && (index < 0 || i <= index))
      let read = true
      base.elements.forEach((e, i) => {
        if (ts.isOmittedExpression(e) || (index >= 0 && !spreadBefore && i !== index)) return
        if (!(ts.isSpreadElement(e) ? follow(e.expression, [undefined, ...rest]) : follow(e, rest))) read = false
      })
      return read
    }
    const baseSegs = extractAccessSegments(this.env, base)
    const resolved = resolveAccessRoot(this.env, baseSegs.root, baseSegs.segs)
    // What is along a value that is what its type says is what its type says there.
    if (!resolved) return !differsFromType(this.env, base)
    const { symbol, decl } = resolved
    const fullProps = [...resolved.segs, ...props]
    const pInfo = resolved.ownerFn ? undefined : paramBindingPath(this.env, decl)
    const differs = containerDiffers(this.env, resolved, this.fn)
    if (pInfo?.owner === this.fn) {
      if (differs) this.#differs(differs, expression)
      return true
    }
    if (differs) this.#differs(differs, expression)
    // What is declared without its value is relied on by its type, as a call not followed is.
    if (differs === DECLARED_ONLY) return true
    if (pInfo) {
      this.#readParam(pInfo, decl, fullProps, expression, { at: false, mode })
      return true
    }
    if (!isTsSymbol(symbol)) return false
    const scope = enclosingFunction(ts, decl) ?? decl.getSourceFile()
    let read = true
    const given = isMutableDecl(this.env, decl)
      ? localAssignments(this.env, symbol, decl, scope).values
      : [initializerOf(ts, decl)].filter((v): v is TS.Expression => v !== undefined)
    if (!given.length) read = false
    for (const value of given)
      if (
        !this.#followContainerProps(
          expression,
          value,
          fullProps,
          mode,
          enclosingFunction(ts, value) ?? scopeFn,
          allowLit,
          seenContainers,
        )
      )
        read = false
    this.visitAssigned(directPropWrites(this.env, symbol, fullProps, scope), scope, mode)
    return read
  }

  #followConstBinding(
    expression: TS.Identifier,
    symbol: TS.Symbol,
    decl: TS.BindingElement,
    scopeFn: TS.Node | undefined,
    mode: ReturnMode,
  ): void {
    const { ts, checker } = this.env
    const info = bindingRootAndPath(this.env, decl)
    if (!info) return
    const { rootDecl, props, defaults, isRest } = info
    const owner = enclosingFunction(ts, rootDecl)
    if (this.#hasVisibleDirectEval(rootDecl, owner, scopeFn)) this.#fail('binding written by a direct eval', expression)
    const local = this.isLocalScope(owner, scopeFn)
    const declared = checker.getTypeOfSymbolAtLocation(symbol, decl)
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
        const baseSegs = extractAccessSegments(this.env, base)
        const baseResolved = resolveAccessRoot(this.env, baseSegs.root, baseSegs.segs)
        if (baseResolved && isAmbientDecl(this.env, baseResolved.decl)) this.#keptElsewhere.add(expression)
      }
    }
    if (!this.markSeen(this.seenConsts, decl, mode)) return
    for (const defExpr of defaults) this.visitValue(defExpr, owner ?? scopeFn, mode)
    // What it holds is what is along its path in what it destructures, where that was all read and nothing writes
    // into what it holds or holds it under another name.
    if (
      rootInit &&
      !isRest &&
      this.#followContainerProps(expression, rootInit, props, mode, owner ?? scopeFn, this.#mayHideMove(declared)) &&
      (isPrimitiveOnlyType(this.env, declared) ||
        !objectDiffers(this.env, symbol, owner ?? rootDecl.getSourceFile(), new Set()))
    )
      this.#read.add(expression)
  }

  #followVar(expression: TS.Identifier, scopeFn: TS.Node | undefined, mode: ReturnMode): void {
    const { ts, checker } = this.env
    const symbol = resolveAlias(this.env, symbolOfExpr(this.env, expression))
    const decl = symbol?.valueDeclaration
    if (!symbol || !decl) return
    if (ts.isBindingElement(decl) && !isMutableDecl(this.env, decl)) {
      this.#followConstBinding(expression, symbol, decl, scopeFn, mode)
      return
    }
    if (!isMutableDecl(this.env, decl)) return
    // A helper's parameter holds what each call passes it, which may be other than its type says, wherever it is read.
    const pInfo = paramBindingPath(this.env, decl)
    if (pInfo && pInfo.owner !== this.fn) this.#readParam(pInfo, decl, [], expression, { at: false, mode })
    const owner = enclosingFunction(ts, decl)
    if (!this.isLocalScope(owner, scopeFn)) {
      this.#followOuterVar(expression, symbol, decl, scopeFn, mode, owner)
      return
    }
    const declared = checker.getTypeOfSymbolAtLocation(symbol, decl)
    const { values, opaque, unchecked } = localAssignments(this.env, symbol, decl, owner)
    if (unchecked) this.#fail('binding written by a direct eval', expression)
    const freshInit = Boolean(
      ts.isVariableDeclaration(decl) && decl.initializer && isFreshContainer(this.env, decl.initializer, []),
    )
    const escapedInPlace = ts.isParameter(decl)
      ? !isPrimitiveOnlyType(this.env, declared) &&
        (isBindingEscaped(this.env, symbol, owner, owner) || hasCallOrAwait(this.env, owner))
      : !isPrimitiveOnlyType(this.env, declared) && (!freshInit || isBindingEscaped(this.env, symbol, owner, owner))
    if (opaque || escapedInPlace) this.#declaredTypes.set(expression, [declared])
    // What the kernel passes the handler, and each value the binding is given, are read; what may be written into
    // what it holds some other way is not.
    const bindingRead = !ts.isBindingElement(decl) || Boolean(pInfo)
    if (
      !opaque &&
      !unchecked &&
      (pInfo?.owner === this.fn || !containerDiffers(this.env, { symbol, decl, segs: [] }, this.fn))
    ) {
      // A name a `let` destructures holds what is along its path in what it destructures, read below.
      if (bindingRead) this.#read.add(expression)
      else this.#pendingBindings.add(expression)
    }
    if (!this.markSeen(this.seenVars, decl, mode)) return
    for (const assigned of values) this.visitValue(assigned, owner, mode)
    if (!isPrimitiveOnlyType(this.env, declared))
      this.#readWritesPast(this.#writesAlong(symbol, decl, [], owner, scopeFn, true), expression, mode)
    if (ts.isBindingElement(decl)) {
      const info = bindingRootAndPath(this.env, decl)
      if (
        info?.rootDecl.initializer &&
        !info.isRest &&
        this.#followContainerProps(
          expression,
          info.rootDecl.initializer,
          info.props,
          mode,
          owner,
          this.#mayHideMove(declared),
        ) &&
        this.#pendingBindings.has(expression)
      )
        this.#read.add(expression)
      for (const def of paramEnclosingDefaults(this.env, decl)) {
        this.#followContainerProps(expression, def.initializer, def.props, mode, owner, this.#mayHideMove(declared))
      }
    }
  }

  #followNonIdentifierProp(
    expression: TS.Node,
    root: TS.Node | undefined,
    segs: readonly (string | undefined)[],
    scopeFn: TS.Node | undefined,
    mode: ReturnMode,
  ): void {
    const { checker } = this.env
    const { base, awaited } = unwrapCallBase(this.env, root)
    if (!base || !root) return
    const rootTypes = awaited ? unwrap(this.env, checker.getTypeAtLocation(base)) : [checker.getTypeAtLocation(base)]
    const types: TS.Type[] = []
    let opaque = false
    for (const rt of rootTypes) {
      const res = declaredPropTypes(this.env, rt, segs)
      types.push(...res.types)
      if (res.opaque) opaque = true
    }
    if (this.#followContainerProps(expression, root, segs, mode, scopeFn, true)) this.#read.add(expression)
    if (types.length) this.#declaredTypes.set(expression, types)
    const alreadyAny = this.#hasAnyType(types.length ? types : [checker.getTypeAtLocation(expression)])
    if (!alreadyAny && (opaque || !types.length)) this.#fail('property type could not be resolved', expression)
  }

  #followProp(expression: TS.Node, scopeFn: TS.Node | undefined, mode: ReturnMode): void {
    const { ts, checker } = this.env
    const { root, segs } = extractAccessSegments(this.env, expression)
    const resolved = resolveAccessRoot(this.env, root, segs)
    if (!resolved) {
      this.#followNonIdentifierProp(expression, root, segs, scopeFn, mode)
      return
    }
    if (!resolved.segs.length) {
      if (isMutableDecl(this.env, resolved.decl) && isTsSymbol(resolved.symbol))
        this.#followOuterVar(expression, resolved.symbol, resolved.decl, scopeFn, mode)
      return
    }
    const { symbol, decl, ownerFn, segs: props } = resolved
    const staticProps = asStaticProps(props)
    const owner = ownerFn ?? enclosingFunction(ts, decl)
    const local = this.isLocalScope(owner, scopeFn)
    if (this.#hasVisibleDirectEval(decl, owner, scopeFn)) this.#fail('binding written by a direct eval', expression)
    // What may be written into it some other way is not read: what is, is read still, to list where it may go. A
    // value of type `any` is said so already.
    const differs = containerDiffers(this.env, resolved, this.fn)
    if (differs && !(checker.getTypeAtLocation(expression).flags & ts.TypeFlags.Any)) this.#differs(differs, expression)
    const pInfo = ownerFn ? undefined : paramBindingPath(this.env, decl)
    if (pInfo && pInfo.owner !== this.fn) this.#readParam(pInfo, decl, props, expression, { at: false, mode })
    const initSource = ts.isObjectLiteralExpression(decl) ? decl : initializerOf(ts, decl)
    if (initSource && literalPropsAtAnyTyped(this.env, initSource, props).opaque)
      this.#fail('property on non-literal container could not be read', expression)
    // What else a binding is given is read along `props` as what it is given first is.
    const given: TS.Node[] = []
    if (isMutableDecl(this.env, decl) && isTsSymbol(symbol) && !ownerFn && !pInfo) {
      const assignScope = owner ?? decl.getSourceFile()
      const { values, unchecked } = localAssignments(this.env, symbol, decl, assignScope)
      if (unchecked) this.#fail('binding written by a direct eval', expression)
      if (values.some((v) => literalPropsAtAnyTyped(this.env, v, props).opaque))
        this.#fail('property on non-literal container could not be read', expression)
      given.push(...values.filter((v) => v !== initSource))
    }
    const initWalk = initSource ? literalPropsAtAnyTyped(this.env, initSource, props) : undefined
    const initValues = staticProps && initWalk?.complete ? initWalk.nodes : []
    const rootType = ownerFn
      ? thisRootType(this.env, ownerFn, decl, root!)
      : checker.getTypeOfSymbolAtLocation(symbol as TS.Symbol, decl)
    const { types, opaque } = declaredPropTypes(this.env, rootType, props)
    const canHideMove = opaque || !types.length || types.some((t) => this.#mayHideMove(t))
    // What may be other than the type it is read by says is read as written, whatever that type says.
    const mayDiffer = (node: TS.Node): boolean => canHideMove || mayDifferFromType(this.env, node)
    if (isAmbientDecl(this.env, decl)) this.#keptElsewhere.add(expression)
    if (!initValues.length && initSource) {
      const unfollowed = asUnfollowedCall(this.env, unwrapCallBase(this.env, initSource).base)
      if (unfollowed) this.#unfollowedCalls.set(expression, unfollowed)
    }
    // What is along a parameter is what each call passes there, or the kernel does.
    if (pInfo) this.#read.add(expression)
    if (local && isUnescapedLocalObject(this.env, symbol, decl, owner, props)) {
      this.#read.add(expression)
      if (initValues.length && this.markPropSeen(decl, props, mode))
        for (const initExpr of initValues.filter(mayDiffer)) this.visitValue(initExpr, owner, mode)
      return
    }
    if (types.length) this.#declaredTypes.set(expression, types)
    if (this.#hasAnyType(types.length ? types : [checker.getTypeAtLocation(expression)])) return
    if (opaque || !types.length) this.#fail('property type could not be resolved', expression)
    // What is along a binding is what is along each value it is given, and what is written there after.
    let read = Boolean(pInfo || initSource || given.length)
    if (initSource && !initWalk?.complete)
      read = this.#followContainerProps(expression, initSource, props, mode, owner ?? scopeFn, false)
    for (const value of given)
      if (!this.#followContainerProps(expression, value, props, mode, enclosingFunction(ts, value), false)) read = false
    if (read) this.#read.add(expression)
    if (!this.markPropSeen(decl, props, mode)) return
    const writes = this.#writesAlong(symbol, decl, props, owner, scopeFn, local, ownerFn)
    this.#readWritesPast(writes, expression, mode)
    const written = writes.flatMap((w) => (w.past.length ? [] : [w.value]))
    if (!staticProps) {
      // Looked up by a key not known until it runs: any value the object is written with may be the one.
      const initNodes = initSource ? literalPropsAtAnyTyped(this.env, initSource, props).nodes : []
      this.visitAssigned([...initNodes, ...written].filter(mayDiffer), owner ?? scopeFn, mode)
      return
    }
    if (local) {
      this.visitAssigned([...initValues, ...written], owner, mode)
      return
    }
    this.visitAssigned([...initValues, ...written].filter(mayDiffer), scopeFn, mode)
  }

  /**
   * What is written through `symbol` along `props` where it can be: in the function it is local to, or else anywhere
   * in the scope it is declared in, and in the function it is read in and the handler where those are outside it.
   */
  #writesAlong(
    symbol: TS.Symbol | TS.Node,
    decl: TS.Node,
    props: readonly (string | undefined)[],
    owner: TS.Node | undefined,
    scopeFn: TS.Node | undefined,
    local: boolean,
    ownerFn?: TS.Node,
  ): PropWrite[] {
    const { ts } = this.env
    if (local) {
      const scanScope = ownerFn && (ts.isObjectLiteralExpression(decl) || ts.isClassLike(decl)) ? decl : owner
      return propWritesAlong(this.env, symbol, props, scanScope)
    }
    const outerScope = owner ?? decl.getSourceFile()
    const writes = propWritesAlong(this.env, symbol, props, outerScope)
    for (const scope of new Set([scopeFn, this.fn]))
      if (scope && !isWithin(scope, outerScope)) writes.push(...propWritesAlong(this.env, symbol, props, scope))
    return writes
  }

  /**
   * A value returned whole goes where its `at` says, and what is written to its `at` after it is made is where it may
   * go. A change written into it some other way is not read.
   */
  #readWritesPast(writes: readonly PropWrite[], report: TS.Node, mode: ReturnMode): void {
    for (const { value, past } of writes) {
      if (!past.length) continue
      const [first, ...more] = past
      if (!more.length && (first === 'at' || first === undefined)) {
        if (!this.#answering || mode === RETURN_CHANGE) this.#recordAtExpr(value, enclosingFunction(this.env.ts, value))
      } else if (first === 'next' || first === undefined) {
        this.#fail('a change written into what is returned', report)
      }
    }
  }

  #recordAtType(type: TS.Type, expr: TS.Node, seen = new Set<TS.Type>()): void {
    const { checker } = this.env
    const { path, on } = this.#host
    for (const member of real(this.env, type)) {
      if (member.isStringLiteral()) {
        this.#host.addMove(member.value)
        continue
      }
      const args = this.substitutedArgs(member)
      if (args) {
        if (seen.has(member)) continue
        seen.add(member)
        for (const arg of args) this.#recordAtType(arg, expr, seen)
      } else {
        this.#host.markAnywhere(
          `dynamic move target in ${where(path, on)} (at is ${checker.typeToString(member)})`,
          expr,
        )
      }
    }
  }

  /**
   * `at` read by a type alone, which says where it goes only where `why`, the reason what is there may be other than
   * the type says, is nothing, or where the type says itself that it may go anywhere.
   */
  #recordAtByType(type: TS.Type, expr: TS.Node, awaited: boolean, why: string | undefined): void {
    if (why && !this.#hasDynamicAtMember(type, awaited)) {
      this.#differs(why, expr)
      if (why !== DECLARED_ONLY || this.#host.strict) return
    }
    this.#recordAtTypes(type, expr, awaited)
  }

  #recordAtTypes(type: TS.Type, expr: TS.Node, awaited: boolean): void {
    const list = awaited ? unwrap(this.env, type) : [type]
    for (const t of list) this.#recordAtType(t, expr)
  }

  #hasDynamicAtMember(type: TS.Type, awaited: boolean, seen = new Set<TS.Type>()): boolean {
    const list = awaited ? unwrap(this.env, type) : real(this.env, type)
    for (const member of list) {
      if (member.isStringLiteral()) continue
      const args = this.substitutedArgs(member)
      if (!args) return true
      if (seen.has(member)) continue
      seen.add(member)
      if (args.some((arg) => this.#hasDynamicAtMember(arg, false, seen))) return true
    }
    return false
  }

  #gatherAtFrom(targetFn: TS.FunctionLikeDeclaration, seen: Set<TS.Node>, awaited = false): void {
    const { ts } = this.env
    if (!targetFn.body || seen.has(targetFn)) return
    if (!this.#firstAtRead('gather', [targetFn], [], awaited)) return
    const nextSeen = new Set(seen)
    nextSeen.add(targetFn)
    const walk = (node: TS.Node): void => {
      if (ts.isReturnStatement(node)) {
        if (node.expression) this.#recordAtExpr(node.expression, targetFn, nextSeen, awaited)
        return
      }
      if (ts.isFunctionLike(node)) return
      ts.forEachChild(node, walk)
    }
    if (ts.isBlock(targetFn.body)) ts.forEachChild(targetFn.body, walk)
    else this.#recordAtExpr(targetFn.body, targetFn, nextSeen, awaited)
  }

  #recordAtDeclaredProps(
    rootTypes: readonly TS.Type[],
    props: readonly (string | undefined)[],
    expr: TS.Node,
    awaited: boolean,
  ): void {
    const types: TS.Type[] = []
    let opaque = false
    for (const rt of rootTypes) {
      const res = declaredPropTypes(this.env, rt, props)
      types.push(...res.types)
      if (res.opaque) opaque = true
    }
    if (opaque || !types.length) {
      this.#fail('property type could not be resolved', expr)
      return
    }
    for (const t of types) this.#recordAtTypes(t, expr, awaited)
  }

  #recordAtCall(expr: Unfollowed, scopeFn: TS.Node | undefined, seen: Set<TS.Node>, awaited: boolean): void {
    const { ts, checker } = this.env
    const callType = checker.getTypeAtLocation(expr)
    if (ts.isCallExpression(expr)) {
      const helper = calledFunction(this.env, expr.expression)
      if (helper) {
        this.#recordHelperCall(helper, expr, scopeFn)
        this.recordTypeArgs(expr, helper)
        if (this.#hasDynamicAtMember(callType, awaited)) {
          this.#recordAtTypes(callType, expr, awaited)
          return
        }
        this.#gatherAtFrom(helper, seen, awaited)
        return
      }
    }
    if (this.#hasDynamicAtMember(callType, awaited)) {
      this.#recordAtTypes(callType, expr, awaited)
      return
    }
    this.#host.markReliedOnCallType()
    if (this.#host.strict) this.#fail(`unfollowed call ${callLabel(ts, expr)}`, expr)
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
    const rootInit = info?.rootDecl.initializer
    if (!info || !rootInit) {
      this.#recordAtByType(
        checker.getTypeOfSymbolAtLocation(symbol, decl),
        expr,
        awaited,
        differsFromType(this.env, expr) ?? 'a binding given its value where it is not read',
      )
      return
    }
    const declOwner = enclosingFunction(ts, info.rootDecl)
    if (this.#hasVisibleDirectEval(info.rootDecl, declOwner, scopeFn))
      this.#fail('binding written by a direct eval', expr)
    const owner = declOwner ?? scopeFn
    for (const defExpr of info.defaults) this.#recordAtExpr(defExpr, owner, seen, awaited)
    // What it holds is what is along its path in what is destructured, read where that was written.
    const staticProps = !info.isRest ? asStaticProps(info.props) : undefined
    if (staticProps) {
      const walked = literalPropsAtAnyTyped(this.env, rootInit, staticProps)
      if (walked.opaque) {
        this.#fail('property on non-literal container could not be read', expr)
        return
      }
      if (walked.complete && walked.nodes.length) {
        for (const node of walked.nodes) this.#recordAtExpr(node, owner, seen, awaited)
        return
      }
    }
    if (info.isRest) {
      this.#recordAtByType(checker.getTypeAtLocation(expr), expr, awaited, differsFromType(this.env, expr))
      return
    }
    const { awaited: rootAwaited } = unwrapCallBase(this.env, rootInit)
    this.#recordAtPath(rootInit, info.props, expr, owner, seen, awaited || rootAwaited)
  }

  #recordAtIdent(expr: TS.Identifier, scopeFn: TS.Node | undefined, seen: Set<TS.Node>, awaited: boolean): void {
    const { ts, checker } = this.env
    const symbol = resolveAlias(this.env, symbolOfExpr(this.env, expr))
    const decl = symbol?.valueDeclaration
    if (!symbol || !decl) {
      this.#recordAtByType(checker.getTypeAtLocation(expr), expr, awaited, differsFromType(this.env, expr))
      return
    }
    if (ts.isBindingElement(decl) && !isMutableDecl(this.env, decl)) {
      this.#recordAtConstBinding(expr, symbol, decl, scopeFn, seen, awaited)
      return
    }
    if (!isMutableDecl(this.env, decl)) {
      this.#recordAtByType(checker.getTypeAtLocation(expr), expr, awaited, differsFromType(this.env, expr))
      return
    }
    const unread = 'a binding written where it is not read'
    const pInfo = paramBindingPath(this.env, decl)
    if (pInfo) {
      const { values, opaque, unchecked } = localAssignments(this.env, symbol, decl, pInfo.owner)
      if (unchecked) this.#fail('binding written by a direct eval', expr)
      // A helper's parameter holds what each call passes it, which may be other than its type says.
      if (pInfo.owner !== this.fn) this.#readParam(pInfo, decl, [], expr, { at: true, awaited })
      if (opaque || values.length) {
        this.#recordAtByType(
          checker.getTypeOfSymbolAtLocation(symbol, decl),
          expr,
          awaited,
          opaque ? unread : undefined,
        )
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
      this.#fail('external mutable binding', expr)
      return
    }
    const { values, opaque, unchecked } = localAssignments(this.env, symbol, decl, scanScope)
    if (unchecked) this.#fail('binding written by a direct eval', expr)
    // A binding that is part of a pattern holds what its initializer gives it until it is written: past a write the
    // reading cannot follow (a destructuring assignment among them), it holds what that write gave, as any other does.
    if (ts.isBindingElement(decl) && !opaque) this.#recordAtConstBinding(expr, symbol, decl, scopeFn, seen, awaited)
    else if (opaque || !values.length)
      this.#recordAtByType(checker.getTypeOfSymbolAtLocation(symbol, decl), expr, awaited, opaque ? unread : undefined)
    for (const v of values) this.#recordAtExpr(v, owner ?? scopeFn, seen, awaited)
  }

  #recordAtTypesAt(access: AtAccess, awaited: boolean): void {
    const { types, opaque } = access.typesAt()
    if (opaque || !types.length) {
      this.#fail('property type could not be resolved', access.report)
      return
    }
    for (const t of types) this.#recordAtTypes(t, access.report, awaited)
  }

  #gatherAtPathFrom(
    targetFn: TS.FunctionLikeDeclaration,
    props: readonly (string | undefined)[],
    report: TS.Node,
    seen: Set<TS.Node>,
    awaited: boolean,
  ): void {
    const { ts } = this.env
    if (!targetFn.body || seen.has(targetFn)) return
    if (!this.#firstAtRead('gatherPath', [targetFn, report], props, awaited)) return
    const nextSeen = new Set(seen)
    nextSeen.add(targetFn)
    const walk = (node: TS.Node): void => {
      if (ts.isReturnStatement(node)) {
        if (node.expression) this.#recordAtPath(node.expression, props, report, targetFn, nextSeen, awaited)
        return
      }
      if (ts.isFunctionLike(node)) return
      ts.forEachChild(node, walk)
    }
    if (ts.isBlock(targetFn.body)) ts.forEachChild(targetFn.body, walk)
    else this.#recordAtPath(targetFn.body, props, report, targetFn, nextSeen, awaited)
  }

  #recordAtCallRoot(
    base: TS.CallExpression | TS.NewExpression,
    access: AtAccess,
    scopeFn: TS.Node | undefined,
    seen: Set<TS.Node>,
    awaited: boolean,
  ): boolean {
    const { ts } = this.env
    if (ts.isCallExpression(base)) {
      const helper = calledFunction(this.env, base.expression)
      if (helper) {
        this.#recordHelperCall(helper, base, scopeFn)
        this.recordTypeArgs(base, helper)
        this.#gatherAtPathFrom(helper, access.segs, access.report, seen, awaited)
        return true
      }
    }
    this.#host.markReliedOnCallType()
    if (this.#host.strict) {
      this.#fail(`unfollowed call ${callLabel(ts, base)}`, access.report)
      return true
    }
    return false
  }

  #recordAtUnresolvedProp(access: AtAccess, scopeFn: TS.Node | undefined, seen: Set<TS.Node>, awaited: boolean): void {
    const { ts, checker } = this.env
    const { base, awaited: rootAwaited } = unwrapCallBase(this.env, access.root)
    if (base) {
      if (ts.isConditionalExpression(base)) {
        this.#recordAtPath(base.whenTrue, access.segs, access.report, scopeFn, seen, awaited || rootAwaited)
        this.#recordAtPath(base.whenFalse, access.segs, access.report, scopeFn, seen, awaited || rootAwaited)
        return
      }
      if (ts.isCallExpression(base) || ts.isNewExpression(base)) {
        if (this.#recordAtCallRoot(base, access, scopeFn, seen, awaited || rootAwaited)) return
      } else if (access.segs.length) {
        // A step at a time: what one step finds may be no literal, and is then read as what it is.
        const [head, ...rest] = access.segs
        const walked = literalPropsAtAnyTyped(this.env, base, [head])
        if (walked.opaque) {
          this.#fail('property on non-literal container could not be read', access.report)
          return
        }
        if (walked.complete && walked.nodes.length) {
          for (const node of walked.nodes) this.#recordAtPath(node, rest, access.report, scopeFn, seen, awaited)
          return
        }
      }
    }
    // What is along a value read no further is what its type says only where the value is what its type says, or
    // where a call not followed is relied on.
    const relied = Boolean(base && (ts.isCallExpression(base) || ts.isNewExpression(base)))
    const why = relied || !base ? undefined : differsFromType(this.env, base)
    if (why) {
      this.#fail(why, access.report)
      return
    }
    if (!access.unsafe) {
      this.#recordAtTypesAt(access, awaited)
      return
    }
    if (!base) {
      this.#fail('property type could not be resolved', access.report)
      return
    }
    const rootTypes = rootAwaited
      ? unwrap(this.env, checker.getTypeAtLocation(base))
      : [checker.getTypeAtLocation(base)]
    this.#recordAtDeclaredProps(rootTypes, access.segs, access.report, awaited)
  }

  #recordAtProp(
    expr: TS.PropertyAccessExpression | TS.ElementAccessExpression,
    scopeFn: TS.Node | undefined,
    seen: Set<TS.Node>,
    awaited: boolean,
  ): void {
    const { ts, checker } = this.env
    const { root, segs } = extractAccessSegments(this.env, expr)
    const typesAt = (): { types: TS.Type[]; opaque: boolean } => ({
      types: [checker.getTypeAtLocation(expr)],
      opaque: false,
    })
    this.#recordAtAccess(
      { report: expr, root, segs, unsafe: hasUnsafeAssertion(ts, expr), typesAt },
      scopeFn,
      seen,
      awaited,
    )
  }

  #checkAtMutableContainer(
    symbol: TS.Symbol,
    decl: TS.Node,
    props: readonly (string | undefined)[],
    report: TS.Node,
    owner: TS.Node | undefined,
    scopeFn: TS.Node | undefined,
    seen: Set<TS.Node>,
    awaited: boolean,
  ): void {
    const { ts } = this.env
    const assignScope = owner ?? decl.getSourceFile()
    const { values, unchecked } = localAssignments(this.env, symbol, decl, assignScope)
    if (unchecked) this.#fail('binding written by a direct eval', report)
    // Each value it is given is read along `props` for itself, as its first is.
    for (const v of values) {
      if (literalPropsAtAnyTyped(this.env, v, props).opaque) {
        this.#fail('property on non-literal container could not be read', report)
        continue
      }
      const { awaited: valAwaited } = unwrapCallBase(this.env, v)
      this.#recordAtPath(v, props, report, enclosingFunction(ts, v) ?? owner ?? scopeFn, seen, awaited || valAwaited)
    }
  }

  #recordAtAccess(access: AtAccess, scopeFn: TS.Node | undefined, seen: Set<TS.Node>, awaited: boolean): void {
    const { ts, checker } = this.env
    const { report, root } = access
    const resolved = resolveAccessRoot(this.env, root, [...access.segs])
    if (!resolved) {
      this.#recordAtUnresolvedProp(access, scopeFn, seen, awaited)
      return
    }
    if (!resolved.segs.length) {
      if (isMutableDecl(this.env, resolved.decl)) {
        this.#fail('external mutable binding', report)
        return
      }
      const init = initializerOf(ts, resolved.decl)
      if (init && !isAmbientDecl(this.env, resolved.decl)) {
        this.#recordAtExpr(init, enclosingFunction(ts, resolved.decl) ?? scopeFn, seen, awaited)
        return
      }
      this.#recordAtTypes(
        checker.getTypeOfSymbolAtLocation(resolved.symbol as TS.Symbol, resolved.decl),
        report,
        awaited,
      )
      return
    }
    const { symbol, decl, ownerFn, segs: props } = resolved
    const propStatic = asStaticProps(props)
    const owner = ownerFn ?? enclosingFunction(ts, decl)
    if (this.#hasVisibleDirectEval(decl, owner, scopeFn)) this.#fail('binding written by a direct eval', report)
    // What may be written into it some other way is not read: what is, is read still, to list where it may go.
    const differs = containerDiffers(this.env, resolved, this.fn)
    if (differs) this.#differs(differs, report)
    // What is under a helper's parameter is what each call passes it, which may be other than its type says.
    const pInfo = ownerFn ? undefined : paramBindingPath(this.env, decl)
    if (pInfo && pInfo.owner !== this.fn) this.#readParam(pInfo, decl, props, report, { at: true, awaited })
    const local = this.isLocalScope(owner, scopeFn)
    const initSource = ts.isObjectLiteralExpression(decl) ? decl : initializerOf(ts, decl)
    const scanScope =
      local && ownerFn && (ts.isObjectLiteralExpression(decl) || ts.isClassLike(decl))
        ? decl
        : (owner ?? decl.getSourceFile())
    if (initSource) {
      const walked = literalPropsAtAnyTyped(this.env, initSource, props)
      if (walked.opaque) {
        this.#fail('property on non-literal container could not be read', report)
        return
      }
      const initCall = unwrapCallBase(this.env, initSource)
      const isCallInit = Boolean(
        initCall.base && (ts.isCallExpression(initCall.base) || ts.isNewExpression(initCall.base)),
      )
      if (isPropContainerSafe(this.env, symbol, decl, scanScope, props, Boolean(propStatic))) {
        const writes = directPropWrites(this.env, symbol, props, scanScope)
        if (walked.complete && walked.nodes.length) {
          for (const node of [...walked.nodes, ...writes])
            this.#recordAtExpr(node, enclosingFunction(ts, node) ?? owner ?? scopeFn, seen, awaited)
          return
        }
        if (isCallInit) {
          this.#recordAtPath(initSource, props, report, owner ?? scopeFn, seen, awaited || initCall.awaited)
          for (const node of writes)
            this.#recordAtExpr(node, enclosingFunction(ts, node) ?? owner ?? scopeFn, seen, awaited)
          return
        }
      } else if (isCallInit) {
        this.#recordAtPath(initSource, props, report, owner ?? scopeFn, seen, awaited || initCall.awaited)
      }
    }
    if (isMutableDecl(this.env, decl) && isTsSymbol(symbol) && !ownerFn && !pInfo)
      this.#checkAtMutableContainer(symbol, decl, props, report, owner, scopeFn, seen, awaited)
    // What a name a `const` destructures holds along a path is what is along its own path and that one in what the
    // `const` is given, or in its default.
    if (ts.isBindingElement(decl) && !pInfo) {
      const info = bindingRootAndPath(this.env, decl)
      const rootInit = info?.rootDecl.initializer
      if (!info || !rootInit || info.defaults.length > (decl.initializer ? 1 : 0)) {
        this.#fail(differsFromType(this.env, root!) ?? 'a binding given its value where it is not read', report)
        return
      }
      const along = info.isRest ? info.props.slice(0, -1) : info.props
      const rootScope = enclosingFunction(ts, info.rootDecl) ?? scopeFn
      if (decl.initializer) this.#recordAtPath(decl.initializer, props, report, rootScope, seen, awaited)
      this.#recordAtPath(rootInit, [...along, ...props], report, rootScope, seen, awaited)
      for (const node of directPropWrites(this.env, symbol, props, scanScope))
        this.#recordAtExpr(node, enclosingFunction(ts, node) ?? owner ?? scopeFn, seen, awaited)
      return
    }
    if (
      !access.unsafe &&
      ts.isParameter(decl) &&
      local &&
      isTsSymbol(symbol) &&
      !isBindingEscaped(this.env, symbol, owner, owner) &&
      !hasCallOrAwait(this.env, owner)
    ) {
      this.#recordAtTypesAt(access, awaited)
      return
    }
    const rootType = ownerFn
      ? thisRootType(this.env, ownerFn, decl, root!)
      : checker.getTypeOfSymbolAtLocation(symbol as TS.Symbol, decl)
    this.#recordAtDeclaredProps([rootType], props, report, awaited)
    // What was written there is read too, where the type says less than it: in what it is given, and after.
    if (initSource) {
      const walked = literalPropsAtAnyTyped(this.env, initSource, props)
      if (walked.complete)
        for (const node of walked.nodes)
          this.#recordAtExpr(node, enclosingFunction(ts, node) ?? owner ?? scopeFn, seen, awaited)
      else this.#recordAtPath(initSource, props, report, owner ?? scopeFn, seen, awaited)
    } else if (ts.isClassLike(decl) && !ownerFn) {
      // A class's static property is what it is declared with.
      const [head, ...rest] = props
      const declared = decl.members.filter(
        (m) =>
          (head === undefined || (m.name && staticPropName(this.env, m.name) === head)) &&
          Boolean(ts.getCombinedModifierFlags(m) & ts.ModifierFlags.Static),
      )
      for (const m of declared) {
        if (ts.isPropertyDeclaration(m) && m.initializer)
          this.#recordAtPath(m.initializer, rest, report, owner ?? scopeFn, seen, awaited)
        else this.#fail('a static member not read', report)
      }
    } else if (!pInfo && !isMutableDecl(this.env, decl)) {
      this.#differs(DECLARED_ONLY, report)
    }
    for (const node of directPropWrites(this.env, symbol, props, scanScope))
      this.#recordAtExpr(node, enclosingFunction(ts, node) ?? owner ?? scopeFn, seen, awaited)
  }

  #recordAtExpr(expr: TS.Node, scopeFn: TS.Node | undefined, seen = new Set<TS.Node>(), awaited = false): void {
    const { ts, checker } = this.env
    if (seen.has(expr)) return
    if (!this.#firstAtRead('expr', [expr, scopeFn], [], awaited)) return
    const nextSeen = new Set(seen)
    nextSeen.add(expr)
    if (ts.isAwaitExpression(expr)) {
      this.#recordAtExpr(expr.expression, scopeFn, nextSeen, true)
      return
    }
    if (
      ts.isParenthesizedExpression(expr) ||
      ts.isAsExpression(expr) ||
      ts.isTypeAssertionExpression(expr) ||
      ts.isSatisfiesExpression(expr) ||
      ts.isNonNullExpression(expr)
    ) {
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
      if (
        op === ts.SyntaxKind.CommaToken ||
        op === ts.SyntaxKind.AmpersandAmpersandToken ||
        op === ts.SyntaxKind.EqualsToken
      ) {
        this.#recordAtExpr(expr.right, scopeFn, nextSeen, awaited)
        return
      }
    }
    if (ts.isCallExpression(expr) || ts.isNewExpression(expr) || ts.isTaggedTemplateExpression(expr)) {
      this.#recordAtCall(expr, scopeFn, nextSeen, awaited)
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
      this.#recordAtByType(
        sym ? checker.getTypeOfSymbolAtLocation(sym, kept) : checker.getTypeAtLocation(expr),
        expr,
        awaited,
        DECLARED_ONLY,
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
    // Any other form is read by its type alone, which says where it goes only where it may be nothing else, or where
    // it says itself that it may go anywhere.
    const type = checker.getTypeAtLocation(expr)
    const why = differsFromType(this.env, expr)
    if (why && !this.#hasDynamicAtMember(type, awaited)) this.#fail(why, expr)
    else this.#recordAtTypes(type, expr, awaited)
  }

  #failUnfollowed(expr: TS.Node): void {
    this.#fail(`unfollowed call ${callLabel(this.env.ts, this.#unfollowedCalls.get(expr) ?? expr)}`, expr)
  }

  #recordChangeMoves(
    each: TS.Type,
    mayBeMore: (type: TS.Type) => boolean,
    expr: TS.Node,
    fromDeclared: boolean,
    seen = new Set<TS.Type>(),
  ): void {
    const { ts, checker } = this.env
    if (each.flags & ts.TypeFlags.Any) {
      this.#fail('returns any', expr)
      return
    }
    const args = this.substitutedArgs(each)
    if (args) {
      if (seen.has(each)) return
      seen.add(each)
      for (const arg of args) {
        for (const sub of unwrap(this.env, arg)) this.#recordChangeMoves(sub, mayBeMore, expr, fromDeclared, seen)
      }
      return
    }
    if (ts.isObjectLiteralExpression(expr)) {
      const ownAt = objectAtProp(this.env, expr)
      for (const value of ownAt.unnamed) this.#recordAtExpr(value, enclosingFunction(ts, expr))
      for (const getter of ownAt.unnamedGetters) this.#gatherAtFrom(getter, new Set())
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
    if (fromDeclared && isOpaqueLeaf(this.env, each)) {
      this.#fail(`type ${checker.typeToString(each)} could not be statically read`, expr)
      return
    }
    if (mayBeMore(each)) {
      this.#fail('value is declared elsewhere', expr)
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
  readonly #dynamicKeyChecks: Array<{
    readonly argExpr: TS.Expression
    readonly keys: ReadonlySet<string>
    readonly isArray: boolean
    readonly expr: TS.Node
    mode: InitialMode
  }> = []

  /** A value read for the names it may be, where it is given as one rather than returned by `fn`. */
  readonly #value: TS.Expression | undefined

  constructor(fn: TS.FunctionLikeDeclaration, host: ReadInitialHost, value?: TS.Expression) {
    super(host.env, fn, INITIAL_EXACT)
    this.#host = host
    this.#value = value
  }

  #fail(reason: string | undefined, node: TS.Node): void {
    const base = `could not statically read ${where(this.#host.path, this.#host.what ?? 'initial')}`
    this.#host.markAny(reason ? `${base} (${reason})` : base, node)
  }

  run(): void {
    const { ts, checker } = this.env
    // Phase 1: gather all returned expressions, calls, bindings, helper-param reads, and generic type arguments.
    if (this.#value) this.visitValue(this.#value, enclosingFunction(ts, this.#value), INITIAL_EXACT)
    else this.gatherFrom(this.fn, INITIAL_EXACT)
    this.#drainHelperParamReads()
    // Phase 2: resolve all collected types and control-flow checks once all `substitutedParams` and `#helperCalls` are known.
    for (const [fn, mode] of this.seenFns) {
      if (this.#value && (fn as TS.Node) === this.#value) continue
      if (isAsyncOrGenerator(ts, fn)) this.#fail('async or generator function', fn)
      else if (!fn.body) this.#fail(undefined, fn)
      else if (mode === INITIAL_EXACT && ts.isBlock(fn.body) && stmtOutcome(ts, fn.body) !== 'terminates')
        this.#fail('may return undefined', fn)
    }
    for (const [node, mode] of this.#emptyReturns) {
      if (mode === INITIAL_EXACT) this.#fail('empty return', node)
    }
    for (const [lhs, mode] of this.#falsyChecks) {
      if (mode !== INITIAL_TRUTHY && this.#exprMayBeFalsy(lhs, mode)) this.#fail('falsy && operand', lhs)
    }
    for (const check of this.#dynamicKeyChecks) {
      if (!this.#keyExprSafe(check.argExpr, check.keys, check.mode, check.isArray))
        this.#fail('dynamic key may be missing', check.expr)
    }
    for (const [expr, entry] of this.#toResolve) {
      const types = entry.types ?? [checker.getTypeAtLocation(expr)]
      for (const t of types) this.#recordType(t, expr, entry.mode)
    }
  }

  #queueResolve(expr: TS.Node, mode: InitialMode, types?: TS.Type[]): void {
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

  protected override visitAtom(expression: TS.Node, scopeFn: TS.Node | undefined, mode: InitialMode): void {
    const { ts, checker } = this.env
    if (ts.isStringLiteralLike(expression)) {
      if (!(mode === INITIAL_TRUTHY && expression.text === '')) this.#host.addInitial(expression.text, expression)
      return
    }
    if (ts.isCallExpression(expression)) {
      const helper = calledFunction(this.env, expression.expression)
      if (!helper) {
        this.#noteUnfollowedOrQueue(expression, expression, mode)
        return
      }
      this.#recordHelperCall(helper, expression, scopeFn)
      this.followHelperCall(expression, mode)
      return
    }
    if (ts.isNewExpression(expression) || ts.isTaggedTemplateExpression(expression)) {
      this.#noteUnfollowedOrQueue(expression, expression, mode)
      return
    }
    const kept = constOf(this.env, expression)
    if (kept?.initializer) {
      if (this.markSeen(this.seenConsts, kept, mode))
        this.visitValue(kept.initializer, enclosingFunction(ts, kept) ?? scopeFn, mode)
      return
    }
    if (kept) {
      // What it holds is what its type says, relied on as a call's is.
      this.#host.markReliedOnCallType()
      if (this.#host.strict) {
        this.#fail(DECLARED_ONLY, expression)
        return
      }
      const sym = resolveAlias(this.env, symbolOfExpr(this.env, expression))
      this.#queueResolve(expression, mode, [
        sym ? checker.getTypeOfSymbolAtLocation(sym, kept) : checker.getTypeAtLocation(expression),
      ])
      return
    }
    if (ts.isIdentifier(expression)) {
      this.#followVar(expression, scopeFn, mode)
      return
    }
    if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
      this.#followProp(expression, scopeFn, mode)
      return
    }
    // Any other form is read by its type alone, which says what it starts at only where it may be nothing else.
    const why = differsFromType(this.env, expression)
    if (why) this.#fail(why, expression)
    else this.#queueResolve(expression, mode)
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
      const args = this.substitutedArgs(m)
      if (args) {
        if (seen.has(m)) continue
        const nextSeen = new Set(seen)
        nextSeen.add(m)
        if (args.some((arg) => this.#typeMayBeFalsy(arg, mode, nextSeen))) return true
        continue
      }
      return true
    }
    return false
  }

  #helperArgPropsMayBeFalsy(
    arg: TS.Node,
    props: readonly StrictPropStep[],
    mode: InitialMode,
    seen: Set<TS.Node>,
  ): boolean {
    const { ts } = this.env
    if (hasUnsafeAssertion(ts, arg) || seen.has(arg)) return true
    const nextSeen = new Set(seen)
    nextSeen.add(arg)
    const cur = stripSafeWrappers(ts, arg)
    if (ts.isConditionalExpression(cur)) {
      return (
        this.#helperArgPropsMayBeFalsy(cur.whenTrue, props, mode, nextSeen) ||
        this.#helperArgPropsMayBeFalsy(cur.whenFalse, props, mode, nextSeen)
      )
    }
    const { root, segs } = extractAccessSegments(this.env, cur)
    const resolved = resolveAccessRoot(this.env, root, segs)
    if (!resolved) return true
    const combinedProps = [...strictStepsOf(this.env, cur, resolved.segs.length), ...props]
    const initialParam = this.#unmodifiedInitialParam(resolved.symbol, resolved.decl)
    if (initialParam) {
      const { types, opaque } = this.#resolveInitialParamProps(initialParam, combinedProps)
      return opaque || !types.length || types.some((t) => this.#typeMayBeFalsy(t, mode))
    }
    const nextHelper = this.#unmodifiedHelperParam(resolved.symbol, resolved.decl)
    if (nextHelper && combinedProps.length + nextHelper.props.length <= MAX_HELPER_PROP_CHAIN) {
      return this.#helperParamMayBeFalsy(
        {
          owner: nextHelper.owner,
          argIndex: nextHelper.argIndex,
          props: [...toStrictSteps(nextHelper.props), ...combinedProps],
          hasOwnDefault: false,
        },
        mode,
        nextSeen,
      )
    }
    const kept = constOf(this.env, cur)
    if (kept?.initializer) return this.#helperArgPropsMayBeFalsy(kept.initializer, props, mode, nextSeen)
    return true
  }

  #helperParamMayBeFalsy(info: KeyHelperParam, mode: InitialMode, seen: Set<TS.Node>): boolean {
    const { ts } = this.env
    const calls = this.#helperCalls.get(info.owner)
    if (!calls?.length) return true
    for (const { call } of calls) {
      if (hasSpreadUpTo(ts, call, info.argIndex)) return true
      const arg = call.arguments[info.argIndex]
      if (!arg) {
        if (info.props.length === 0 && info.hasOwnDefault) continue
        if (info.props.length > 0 || mode === INITIAL_EXACT) return true
        continue
      }
      if (hasUnsafeAssertion(ts, arg)) return true
      const mayBeFalsy =
        info.props.length === 0
          ? this.#exprMayBeFalsy(arg, mode, seen)
          : this.#helperArgPropsMayBeFalsy(arg, info.props, mode, seen)
      if (mayBeFalsy) return true
    }
    return false
  }

  #identMayBeFalsy(cur: TS.Identifier, mode: InitialMode, seen: Set<TS.Node>): boolean {
    const symbol = resolveAlias(this.env, symbolOfExpr(this.env, cur))
    const decl = symbol?.valueDeclaration
    if (!symbol || !decl) return true
    const initialParam = this.#unmodifiedInitialParam(symbol, decl)
    if (initialParam) {
      const { types, opaque } = this.#resolveInitialParamProps(initialParam)
      return opaque || !types.length || types.some((t) => this.#typeMayBeFalsy(t, mode))
    }
    const helperParam = this.#unmodifiedHelperParam(symbol, decl)
    if (helperParam) {
      return this.#helperParamMayBeFalsy(
        {
          owner: helperParam.owner,
          argIndex: helperParam.argIndex,
          props: toStrictSteps(helperParam.props),
          hasOwnDefault: false,
        },
        mode,
        seen,
      )
    }
    return true
  }

  #propMayBeFalsy(
    cur: TS.PropertyAccessExpression | TS.ElementAccessExpression,
    mode: InitialMode,
    seen: Set<TS.Node>,
  ): boolean {
    const { root, segs } = extractAccessSegments(this.env, cur)
    const resolved = resolveAccessRoot(this.env, root, segs)
    if (!resolved || !resolved.segs.length) return true
    const steps = strictStepsOf(this.env, cur, resolved.segs.length)
    const initialParam = this.#unmodifiedInitialParam(resolved.symbol, resolved.decl)
    if (initialParam) {
      const { types, opaque } = this.#resolveInitialParamProps(initialParam, steps)
      return opaque || !types.length || types.some((t) => this.#typeMayBeFalsy(t, mode))
    }
    const helperParam = this.#unmodifiedHelperParam(resolved.symbol, resolved.decl)
    if (helperParam) {
      return this.#helperParamMayBeFalsy(
        {
          owner: helperParam.owner,
          argIndex: helperParam.argIndex,
          props: [...toStrictSteps(helperParam.props), ...steps],
          hasOwnDefault: false,
        },
        mode,
        seen,
      )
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
    if (
      cur.kind === ts.SyntaxKind.NullKeyword ||
      (ts.isIdentifier(cur) && cur.text === 'undefined' && !symbolOfExpr(this.env, cur)?.valueDeclaration)
    )
      return mode === INITIAL_EXACT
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
    if (ts.isIdentifier(cur)) return this.#identMayBeFalsy(cur, mode, nextSeen)
    if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur))
      return this.#propMayBeFalsy(cur, mode, nextSeen)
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
      this.#fail('recursive helper parameter chain', read.expr)
      return
    }
    const key = `${read.argIndex}:${JSON.stringify(read.props)}:${read.hasOwnDefault ? 1 : 0}:${read.leafHasDefault ? 1 : 0}`
    let seen = this.#seenHelperParamReads.get(read.owner)
    const prev = seen?.get(key)
    if (prev !== undefined && read.mode <= prev) return
    if (!seen) {
      seen = new Map()
      this.#seenHelperParamReads.set(read.owner, seen)
    }
    seen.set(key, stricterMode(prev, read.mode))
    this.#helperParamReads.push(read)
  }

  #unmodifiedInitialParam(symbol: TS.Symbol | TS.Node, decl: TS.Node): ParamBindingPath | undefined {
    const info = paramBindingPath(this.env, decl)
    if (!info || info.owner !== this.fn || info.isRest || info.hasOwnDefault || info.hasEnclosingDefault)
      return undefined
    if (!isTsSymbol(symbol)) return undefined
    const { values, opaque } = localAssignments(this.env, symbol, decl, this.fn)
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

  /**
   * Whether a binding with no initializer may be read before it is assigned. The compiler holds a `let` read in the
   * function it is declared in to being assigned first, except where it is told it is (`x!`, `let x!: T`).
   */
  #mayBeUninitialized(decl: TS.Node, expr: TS.Node, owner: TS.Node | undefined, local: boolean): boolean {
    const { ts } = this.env
    // What it is said to be, or not to be null, around it may be all that tells the compiler it is assigned.
    let told = false
    for (let outer = expr.parent; outer; outer = outer.parent) {
      if (ts.isNonNullExpression(outer) || ts.isAsExpression(outer) || ts.isTypeAssertionExpression(outer)) told = true
      else if (!ts.isParenthesizedExpression(outer) && !ts.isSatisfiesExpression(outer)) break
    }
    return (
      !local ||
      Boolean(ts.isVariableDeclaration(decl) && decl.exclamationToken) ||
      !(ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Let) ||
      enclosingFunction(ts, expr) !== owner ||
      told
    )
  }

  /**
   * Whether a `var` given a value where it is declared may be read before that runs: it is the function's (or the
   * file's) wherever in it it is written, so it is `undefined` until its declaration runs, unless that is a statement
   * of the function itself written before where it is read, in the same function.
   */
  #varMayBeUnset(decl: TS.Node, expr: TS.Node, owner: TS.Node | undefined): boolean {
    const { ts } = this.env
    if (!ts.isVariableDeclaration(decl) || ts.getCombinedNodeFlags(decl) & ts.NodeFlags.BlockScoped) return false
    const statement = decl.parent?.parent
    const body = owner ? (owner as TS.FunctionLikeDeclaration).body : decl.getSourceFile()
    return !(
      statement &&
      ts.isVariableStatement(statement) &&
      statement.parent === body &&
      enclosingFunction(ts, expr) === owner &&
      statement.end <= expr.getStart()
    )
  }

  #unmodifiedHelperParam(symbol: TS.Symbol | TS.Node, decl: TS.Node): ParamBindingPath | undefined {
    const info = paramBindingPath(this.env, decl)
    if (!info || info.owner === this.fn || info.isRest || info.hasOwnDefault || info.hasEnclosingDefault)
      return undefined
    if (!isTsSymbol(symbol)) return undefined
    const { values, opaque } = localAssignments(this.env, symbol, decl, info.owner)
    return !opaque && values.length === 0 ? info : undefined
  }

  #resolveHelperArgProps(
    arg: TS.Node,
    callScopeFn: TS.Node | undefined,
    read: HelperParamRead,
    seenNodes = new Set<TS.Node>(),
  ): void {
    const { ts } = this.env
    if (hasUnsafeAssertion(ts, arg)) {
      this.#fail('cast helper argument', read.expr)
      return
    }
    const cur = stripSafeWrappers(ts, arg)
    if (ts.isConditionalExpression(cur)) {
      this.#resolveHelperArgProps(cur.whenTrue, callScopeFn, read, seenNodes)
      this.#resolveHelperArgProps(cur.whenFalse, callScopeFn, read, seenNodes)
      return
    }
    const { root, segs } = extractAccessSegments(this.env, cur)
    const resolved = resolveAccessRoot(this.env, root, segs)
    if (!resolved) {
      this.#fail('unsafe helper argument', read.expr)
      return
    }
    const combinedProps = [...strictStepsOf(this.env, cur, resolved.segs.length), ...read.props]
    const initialParam = this.#unmodifiedInitialParam(resolved.symbol, resolved.decl)
    if (initialParam) {
      const { types, opaque } = this.#resolveInitialParamProps(initialParam, combinedProps, read.leafHasDefault)
      if (opaque) {
        this.#fail('property type could not be resolved', read.expr)
        return
      }
      if (types.length) this.#queueResolve(read.expr, read.mode, types)
      return
    }
    const nextHelper = this.#unmodifiedHelperParam(resolved.symbol, resolved.decl)
    if (nextHelper) {
      this.#recordHelperParamRead({
        owner: nextHelper.owner,
        argIndex: nextHelper.argIndex,
        props: [...toStrictSteps(nextHelper.props), ...combinedProps],
        hasOwnDefault: false,
        leafHasDefault: read.leafHasDefault,
        expr: read.expr,
        mode: read.mode,
      })
      return
    }
    const kept = constOf(this.env, cur)
    if (kept?.initializer && !seenNodes.has(kept)) {
      const nextSeen = new Set(seenNodes)
      nextSeen.add(kept)
      this.#resolveHelperArgProps(kept.initializer, enclosingFunction(ts, kept) ?? callScopeFn, read, nextSeen)
      return
    }
    this.#fail('unsafe helper argument', read.expr)
  }

  #resolveHelperParamAtCall(read: HelperParamRead, call: TS.CallExpression, callScopeFn: TS.Node | undefined): void {
    const { ts } = this.env
    if (hasSpreadUpTo(ts, call, read.argIndex)) {
      this.#fail('spread helper argument', read.expr)
      return
    }
    const arg = call.arguments[read.argIndex]
    if (!arg) {
      if (read.props.length === 0 && read.hasOwnDefault) return
      if (read.props.length > 0 || read.mode === INITIAL_EXACT) this.#fail('missing helper argument', read.expr)
      return
    }
    if (read.props.length === 0) {
      if (hasUnsafeAssertion(ts, arg)) this.#fail('cast helper argument', read.expr)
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
            this.#fail('uncalled helper parameter', read.expr)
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
    keys: ReadonlySet<string>,
    mode: InitialMode,
    isArray: boolean,
    keyMode: InitialMode = INITIAL_EXACT,
    seen = new Set<TS.Type>(),
  ): boolean {
    const list = filterInitialMembers(this.env, type, keyMode)
    if (!list.length) return keyMode !== INITIAL_EXACT
    const proto = isArray ? Array.prototype : Object.prototype
    for (const m of list) {
      if (m.isStringLiteral() || m.isNumberLiteral()) {
        const key = m.isStringLiteral() ? m.value : String(m.value)
        if (!keys.has(key) && (mode === INITIAL_EXACT || key in proto)) return false
        continue
      }
      const args = this.substitutedArgs(m)
      if (args) {
        if (seen.has(m)) continue
        const nextSeen = new Set(seen)
        nextSeen.add(m)
        if (!args.every((arg) => this.#keyTypeSafe(arg, keys, mode, isArray, keyMode, nextSeen))) return false
      } else {
        return false
      }
    }
    return true
  }

  #keyLiteralSafe(key: string, keys: ReadonlySet<string>, mode: InitialMode, isArray: boolean): boolean {
    const proto = isArray ? Array.prototype : Object.prototype
    return keys.has(key) || (mode !== INITIAL_EXACT && !(key in proto))
  }

  #keyBinarySafe(
    cur: TS.BinaryExpression,
    keys: ReadonlySet<string>,
    mode: InitialMode,
    isArray: boolean,
    keyMode: InitialMode,
    seen: Set<TS.Node>,
  ): boolean {
    const { ts } = this.env
    const op = cur.operatorToken.kind
    if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
      const leftMode = this.binaryLeftMode(op, keyMode)
      return (
        this.#keyExprSafe(cur.left, keys, mode, isArray, leftMode, seen) &&
        this.#keyExprSafe(cur.right, keys, mode, isArray, keyMode, seen)
      )
    }
    if (op === ts.SyntaxKind.CommaToken) return this.#keyExprSafe(cur.right, keys, mode, isArray, keyMode, seen)
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      if (keyMode !== INITIAL_TRUTHY && this.#exprMayBeFalsy(cur.left, keyMode)) return false
      return this.#keyExprSafe(cur.right, keys, mode, isArray, keyMode, seen)
    }
    return false
  }

  #keyConstBindingSafe(
    decl: TS.BindingElement,
    keys: ReadonlySet<string>,
    mode: InitialMode,
    isArray: boolean,
    keyMode: InitialMode,
    seen: Set<TS.Node>,
  ): boolean {
    const info = bindingRootAndPath(this.env, decl)
    if (!info || info.isRest || !info.rootDecl.initializer) return false
    if (!info.defaults.every((d) => this.#keyExprSafe(d, keys, mode, isArray, keyMode, seen))) return false
    const { base } = unwrapCallBase(this.env, info.rootDecl.initializer)
    const baseSegs = base ? extractAccessSegments(this.env, base) : undefined
    const baseResolved = baseSegs ? resolveAccessRoot(this.env, baseSegs.root, baseSegs.segs) : undefined
    const initialParam = baseResolved ? this.#unmodifiedInitialParam(baseResolved.symbol, baseResolved.decl) : undefined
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
        types.every((t) => this.#keyTypeSafe(t, keys, mode, isArray, keyMode))
      )
    }
    const staticProps = asStaticProps(info.props)
    if (staticProps && isFreshContainer(this.env, info.rootDecl.initializer, staticProps)) {
      const lits = literalPropsAt(this.env, info.rootDecl.initializer, staticProps)
      return lits.length > 0 && lits.every((l) => this.#keyExprSafe(l, keys, mode, isArray, keyMode, seen))
    }
    return false
  }

  #keyHelperArgPropsSafe(
    arg: TS.Node,
    props: readonly StrictPropStep[],
    keys: ReadonlySet<string>,
    mode: InitialMode,
    isArray: boolean,
    keyMode: InitialMode,
    seen: Set<TS.Node>,
  ): boolean {
    const { ts } = this.env
    if (hasUnsafeAssertion(ts, arg) || seen.has(arg)) return false
    const nextSeen = new Set(seen)
    nextSeen.add(arg)
    const cur = stripSafeWrappers(ts, arg)
    if (ts.isConditionalExpression(cur)) {
      return (
        this.#keyHelperArgPropsSafe(cur.whenTrue, props, keys, mode, isArray, keyMode, nextSeen) &&
        this.#keyHelperArgPropsSafe(cur.whenFalse, props, keys, mode, isArray, keyMode, nextSeen)
      )
    }
    const { root, segs } = extractAccessSegments(this.env, cur)
    const resolved = resolveAccessRoot(this.env, root, segs)
    if (!resolved) return false
    const combinedProps = [...strictStepsOf(this.env, cur, resolved.segs.length), ...props]
    const initialParam = this.#unmodifiedInitialParam(resolved.symbol, resolved.decl)
    if (initialParam) {
      const { types, opaque } = this.#resolveInitialParamProps(initialParam, combinedProps)
      return !opaque && types.length > 0 && types.every((t) => this.#keyTypeSafe(t, keys, mode, isArray, keyMode))
    }
    const nextHelper = this.#unmodifiedHelperParam(resolved.symbol, resolved.decl)
    if (nextHelper && combinedProps.length + nextHelper.props.length <= MAX_HELPER_PROP_CHAIN) {
      return this.#keyHelperParamSafe(
        {
          owner: nextHelper.owner,
          argIndex: nextHelper.argIndex,
          props: [...toStrictSteps(nextHelper.props), ...combinedProps],
          hasOwnDefault: false,
        },
        keys,
        mode,
        isArray,
        keyMode,
        nextSeen,
      )
    }
    const kept = constOf(this.env, cur)
    if (kept?.initializer)
      return this.#keyHelperArgPropsSafe(kept.initializer, props, keys, mode, isArray, keyMode, nextSeen)
    return false
  }

  #keyHelperParamSafe(
    info: KeyHelperParam,
    keys: ReadonlySet<string>,
    mode: InitialMode,
    isArray: boolean,
    keyMode: InitialMode,
    seen: Set<TS.Node>,
  ): boolean {
    const { ts } = this.env
    const calls = this.#helperCalls.get(info.owner)
    if (!calls?.length) return false
    for (const { call } of calls) {
      if (hasSpreadUpTo(ts, call, info.argIndex)) return false
      const arg = call.arguments[info.argIndex]
      if (!arg) {
        if (info.props.length === 0 && info.hasOwnDefault) continue
        if (info.props.length > 0 || keyMode === INITIAL_EXACT) return false
        continue
      }
      if (hasUnsafeAssertion(ts, arg)) return false
      const ok =
        info.props.length === 0
          ? this.#keyExprSafe(arg, keys, mode, isArray, keyMode, seen)
          : this.#keyHelperArgPropsSafe(arg, info.props, keys, mode, isArray, keyMode, seen)
      if (!ok) return false
    }
    return true
  }

  #keyIdentSafe(
    cur: TS.Identifier,
    keys: ReadonlySet<string>,
    mode: InitialMode,
    isArray: boolean,
    keyMode: InitialMode,
    seen: Set<TS.Node>,
  ): boolean {
    const { ts, checker } = this.env
    const symbol = resolveAlias(this.env, symbolOfExpr(this.env, cur))
    const decl = symbol?.valueDeclaration
    if (!symbol || !decl) return false
    const pInfo = paramBindingPath(this.env, decl)
    if (pInfo) {
      if (pInfo.hasEnclosingDefault || pInfo.isRest) return false
      const { values, opaque } = localAssignments(this.env, symbol, decl, pInfo.owner)
      if (opaque) return false
      if (pInfo.owner === this.fn) {
        const { types, opaque: propOpaque } = this.#resolveInitialParamProps(pInfo)
        if (propOpaque || !types.every((t) => this.#keyTypeSafe(t, keys, mode, isArray, keyMode))) return false
      } else if (
        !this.#keyHelperParamSafe(
          {
            owner: pInfo.owner,
            argIndex: pInfo.argIndex,
            props: toStrictSteps(pInfo.props),
            hasOwnDefault: pInfo.hasOwnDefault,
          },
          keys,
          mode,
          isArray,
          keyMode,
          seen,
        )
      ) {
        return false
      }
      return values.every((v) => this.#keyExprSafe(v, keys, mode, isArray, keyMode, seen))
    }
    if (ts.isBindingElement(decl) && !isMutableDecl(this.env, decl))
      return this.#keyConstBindingSafe(decl, keys, mode, isArray, keyMode, seen)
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
          !this.#keyTypeSafe(checker.getUndefinedType(), keys, mode, isArray, keyMode)
        )
          return false
        if (!this.#keyTypeSafe(checker.getTypeAtLocation(cur), keys, mode, isArray, keyMode)) return false
      }
      return values.every((v) => this.#keyExprSafe(v, keys, mode, isArray, keyMode, seen))
    }
    return this.#keyTypeSafe(checker.getTypeOfSymbolAtLocation(symbol, decl), keys, mode, isArray, keyMode)
  }

  #keyExprSafe(
    expr: TS.Node,
    keys: ReadonlySet<string>,
    mode: InitialMode,
    isArray: boolean,
    keyMode: InitialMode = INITIAL_EXACT,
    seen = new Set<TS.Node>(),
  ): boolean {
    const { ts, checker } = this.env
    const cur = unwrapAssertions(ts, expr)
    if (!cur || seen.has(cur)) return false
    const nextSeen = new Set(seen)
    nextSeen.add(cur)
    if (ts.isStringLiteralLike(cur))
      return (keyMode === INITIAL_TRUTHY && cur.text === '') || this.#keyLiteralSafe(cur.text, keys, mode, isArray)
    if (ts.isNumericLiteral(cur))
      return (
        (keyMode === INITIAL_TRUTHY && Number(cur.text) === 0) || this.#keyLiteralSafe(cur.text, keys, mode, isArray)
      )
    if (
      cur.kind === ts.SyntaxKind.NullKeyword ||
      (ts.isIdentifier(cur) && cur.text === 'undefined' && !symbolOfExpr(this.env, cur)?.valueDeclaration)
    )
      return keyMode !== INITIAL_EXACT
    if (ts.isConditionalExpression(cur)) {
      return (
        this.#keyExprSafe(cur.whenTrue, keys, mode, isArray, keyMode, nextSeen) &&
        this.#keyExprSafe(cur.whenFalse, keys, mode, isArray, keyMode, nextSeen)
      )
    }
    if (ts.isBinaryExpression(cur)) return this.#keyBinarySafe(cur, keys, mode, isArray, keyMode, nextSeen)
    const kept = constOf(this.env, cur)
    if (kept?.initializer) return this.#keyExprSafe(kept.initializer, keys, mode, isArray, keyMode, nextSeen)
    if (kept) {
      if (!isAmbientDecl(this.env, kept)) return false
      const sym = resolveAlias(this.env, symbolOfExpr(this.env, cur))
      const t = sym ? checker.getTypeOfSymbolAtLocation(sym, kept) : checker.getTypeAtLocation(cur)
      return this.#keyTypeSafe(t, keys, mode, isArray, keyMode)
    }
    if (ts.isIdentifier(cur)) return this.#keyIdentSafe(cur, keys, mode, isArray, keyMode, nextSeen)
    if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
      if (hasUnsafeAssertion(ts, cur)) return false
      const { root, segs } = extractAccessSegments(this.env, cur)
      const resolved = resolveAccessRoot(this.env, root, segs)
      if (resolved && resolved.segs.length) {
        const steps = strictStepsOf(this.env, cur, resolved.segs.length)
        const initialParam = this.#unmodifiedInitialParam(resolved.symbol, resolved.decl)
        if (initialParam) {
          const { types, opaque } = this.#resolveInitialParamProps(initialParam, steps)
          return !opaque && types.length > 0 && types.every((t) => this.#keyTypeSafe(t, keys, mode, isArray, keyMode))
        }
        const helperParam = this.#unmodifiedHelperParam(resolved.symbol, resolved.decl)
        if (helperParam) {
          return this.#keyHelperParamSafe(
            {
              owner: helperParam.owner,
              argIndex: helperParam.argIndex,
              props: [...toStrictSteps(helperParam.props), ...steps],
              hasOwnDefault: false,
            },
            keys,
            mode,
            isArray,
            keyMode,
            nextSeen,
          )
        }
      }
      return false
    }
    return false
  }

  #recordType(type: TS.Type, expr: TS.Node, mode: InitialMode, seen = new Set<TS.Type>()): void {
    const { checker } = this.env
    const list = filterInitialMembers(this.env, type, mode)
    if (!list.length) {
      if (mode === INITIAL_EXACT) this.#fail(`returns ${checker.typeToString(type)}`, expr)
      return
    }
    for (const member of list) {
      if (member.isStringLiteral()) {
        this.#host.addInitial(member.value)
        continue
      }
      const args = this.substitutedArgs(member)
      if (args) {
        if (seen.has(member)) continue
        const nextSeen = new Set(seen)
        nextSeen.add(member)
        for (const arg of args) this.#recordType(arg, expr, mode, nextSeen)
      } else {
        this.#fail(`returns ${checker.typeToString(member)}`, expr)
      }
    }
  }

  #noteUnfollowedOrQueue(target: Unfollowed, expr: TS.Node, mode: InitialMode): void {
    this.#host.markReliedOnCallType()
    if (this.#host.strict) this.#fail(`unfollowed call ${callLabel(this.env.ts, target)}`, expr)
    else this.#queueResolve(expr, mode)
  }

  #followBindingSource(
    expression: TS.Node,
    info: NonNullable<ReturnType<typeof bindingRootAndPath>>,
    owner: TS.Node | undefined,
    mode: InitialMode,
    leafHasDefault = false,
  ): void {
    const { ts, checker } = this.env
    const rootInit = info.rootDecl.initializer
    if (!rootInit) {
      this.#fail('uninitialized binding', expression)
      return
    }
    const { base } = unwrapCallBase(this.env, rootInit)
    const unfollowed = asUnfollowedCall(this.env, base)
    if (unfollowed) {
      this.#noteUnfollowedOrQueue(unfollowed, expression, mode)
      return
    }
    for (const defExpr of info.defaults) this.visitValue(defExpr, owner, mode)
    if (info.isRest) {
      this.#fail('rest binding', expression)
      return
    }
    const baseSegs = base ? extractAccessSegments(this.env, base) : undefined
    const baseResolved = baseSegs ? resolveAccessRoot(this.env, baseSegs.root, baseSegs.segs) : undefined
    const initialParam = baseResolved ? this.#unmodifiedInitialParam(baseResolved.symbol, baseResolved.decl) : undefined
    if (baseResolved && initialParam) {
      const baseSteps = base ? strictStepsOf(this.env, base, baseResolved.segs.length) : []
      const { types, opaque } = this.#resolveInitialParamProps(
        initialParam,
        [...baseSteps, ...toStrictSteps(info.props)],
        leafHasDefault,
      )
      if (opaque) this.#fail('property type could not be resolved', expression)
      else if (types.length) this.#queueResolve(expression, mode, [...types, checker.getTypeAtLocation(expression)])
      return
    }
    const helperParam = baseResolved ? this.#unmodifiedHelperParam(baseResolved.symbol, baseResolved.decl) : undefined
    if (baseResolved && helperParam) {
      if (hasUnsafeAssertion(ts, rootInit)) {
        this.#fail('cast binding source', expression)
        return
      }
      const baseSteps = base ? strictStepsOf(this.env, base, baseResolved.segs.length) : []
      this.#recordHelperParamRead({
        owner: helperParam.owner,
        argIndex: helperParam.argIndex,
        props: [...toStrictSteps(helperParam.props), ...baseSteps, ...toStrictSteps(info.props)],
        hasOwnDefault: false,
        leafHasDefault,
        expr: expression,
        mode,
      })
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
        const lits = literalPropsAt(this.env, srcInit, fullStatic)
        const writes = directPropWrites(this.env, baseResolved.symbol, fullStatic, srcScope)
        this.visitAssigned([...lits, ...writes], srcOwner, mode)
        return
      }
    }
    this.#fail('unsafe binding source', expression)
  }

  #followMutable(
    expression: TS.Node,
    symbol: TS.Symbol,
    decl: TS.Node,
    scopeFn: TS.Node | undefined,
    mode: InitialMode,
    fromNamespace = false,
  ): void {
    const { ts, checker } = this.env
    const owner = enclosingFunction(ts, decl)
    const local = !fromNamespace && this.isLocalScope(owner, scopeFn)
    const scanScope = local ? owner : (owner ?? decl.getSourceFile())
    if (!local && (!scanScope || isAmbientDecl(this.env, decl) || isExportedDecl(this.env, decl))) {
      this.#fail('external mutable binding', expression)
      return
    }
    const pInfo = fromNamespace ? undefined : paramBindingPath(this.env, decl)
    const isParam = pInfo !== undefined
    if (pInfo && (pInfo.hasEnclosingDefault || pInfo.isRest)) {
      this.#fail(pInfo.isRest ? 'rest parameter binding' : 'parameter default binding', expression)
      return
    }
    const { values, opaque } = localAssignments(this.env, symbol, decl, scanScope)
    if (opaque || (!local && !values.length && !isParam && !ts.isBindingElement(decl))) {
      this.#fail(local ? 'opaque assignment' : 'opaque outer binding', expression)
      return
    }
    if (!fromNamespace) {
      if (pInfo && pInfo.owner === this.fn) {
        const { types, opaque } = this.#resolveInitialParamProps(pInfo)
        if (opaque) this.#fail('property type could not be resolved', expression)
        else if (types.length) this.#queueResolve(expression, mode, types)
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
        this.#fail('unassigned variable', expression)
      } else if (ts.isVariableDeclaration(decl) && !decl.initializer) {
        const types = [checker.getTypeAtLocation(expression)]
        if (this.#mayBeUninitialized(decl, expression, owner, local)) types.push(checker.getUndefinedType())
        this.#queueResolve(expression, mode, types)
      } else if (this.#varMayBeUnset(decl, expression, owner)) {
        this.#queueResolve(expression, mode, [checker.getUndefinedType()])
      }
    }
    if (!this.markSeen(this.seenVars, decl, mode)) return
    this.visitAssigned(values, owner ?? scopeFn, mode)
    if (ts.isBindingElement(decl) && !isParam) {
      const info = bindingRootAndPath(this.env, decl)
      if (info) this.#followBindingSource(expression, info, owner ?? scopeFn, mode, Boolean(decl.initializer))
      else this.#fail('opaque binding', expression)
    }
  }

  #followVar(expression: TS.Identifier, scopeFn: TS.Node | undefined, mode: InitialMode): void {
    const { ts, checker } = this.env
    const symbol = resolveAlias(this.env, symbolOfExpr(this.env, expression))
    const decl = symbol?.valueDeclaration
    if (!symbol || !decl) {
      this.#queueResolve(expression, mode)
      return
    }
    if (ts.isBindingElement(decl) && !isMutableDecl(this.env, decl)) {
      const info = bindingRootAndPath(this.env, decl)
      if (!info) {
        this.#queueResolve(expression, mode, [checker.getTypeOfSymbolAtLocation(symbol, decl)])
        return
      }
      if (this.markSeen(this.seenConsts, decl, mode)) {
        this.#followBindingSource(
          expression,
          info,
          enclosingFunction(ts, info.rootDecl) ?? scopeFn,
          mode,
          Boolean(decl.initializer),
        )
      }
      return
    }
    if (isMutableDecl(this.env, decl)) {
      this.#followMutable(expression, symbol, decl, scopeFn, mode)
      return
    }
    this.#queueResolve(expression, mode, [checker.getTypeOfSymbolAtLocation(symbol, decl)])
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

  #followNonIdentifierProp(
    expression: TS.Node,
    root: TS.Node | undefined,
    segs: readonly (string | undefined)[],
    scopeFn: TS.Node | undefined,
    mode: InitialMode,
  ): void {
    const { base } = unwrapCallBase(this.env, root)
    const unfollowed = asUnfollowedCall(this.env, base)
    if (unfollowed) {
      this.#noteUnfollowedOrQueue(unfollowed, expression, mode)
      return
    }
    if (base) {
      const walked = literalPropsAtAny(this.env, base, segs)
      if (walked.complete && walked.nodes.length) {
        this.#queueDynamicKeyChecks(segs, walked.dynamicKeys, expression, mode)
        for (const node of walked.nodes) this.visitValue(node, scopeFn, mode)
        return
      }
    }
    this.#fail('untracked property access', expression)
  }

  #followProp(expression: TS.Node, scopeFn: TS.Node | undefined, mode: InitialMode): void {
    const { ts, checker } = this.env
    const { root, segs } = extractAccessSegments(this.env, expression)
    const resolved = resolveAccessRoot(this.env, root, segs)
    if (!resolved) {
      this.#followNonIdentifierProp(expression, root, segs, scopeFn, mode)
      return
    }
    if (!resolved.segs.length) {
      if (isMutableDecl(this.env, resolved.decl) && isTsSymbol(resolved.symbol)) {
        this.#followMutable(expression, resolved.symbol, resolved.decl, scopeFn, mode, true)
        return
      }
      const init = initializerOf(ts, resolved.decl)
      if (init && !isAmbientDecl(this.env, resolved.decl))
        this.visitValue(init, enclosingFunction(ts, resolved.decl) ?? scopeFn, mode)
      else this.#queueResolve(expression, mode)
      return
    }
    const { symbol, decl, ownerFn, segs: props } = resolved
    const staticProps = asStaticProps(props)
    const owner = ownerFn ?? enclosingFunction(ts, decl)
    // Frozen kernel state `data` parameter (unreassigned, no defaults): trust its declared property types.
    const initialParam = this.#unmodifiedInitialParam(symbol, decl)
    if (initialParam) {
      if (hasUnsafeAssertion(ts, expression)) {
        this.#fail('cast property access', expression)
        return
      }
      const { types, opaque } = this.#resolveInitialParamProps(
        initialParam,
        strictStepsOf(this.env, expression, props.length),
      )
      if (opaque || !types.length) this.#fail('property type could not be resolved', expression)
      else this.#queueResolve(expression, mode, [...types, checker.getTypeAtLocation(expression)])
      return
    }
    const helperParam = this.#unmodifiedHelperParam(symbol, decl)
    if (helperParam) {
      if (hasUnsafeAssertion(ts, expression)) {
        this.#fail('cast property access', expression)
        return
      }
      this.#recordHelperParamRead({
        owner: helperParam.owner,
        argIndex: helperParam.argIndex,
        props: [...toStrictSteps(helperParam.props), ...strictStepsOf(this.env, expression, props.length)],
        hasOwnDefault: false,
        leafHasDefault: false,
        expr: expression,
        mode,
      })
      return
    }
    const local = this.isLocalScope(owner, scopeFn)
    const initSource = ts.isObjectLiteralExpression(decl) ? decl : initializerOf(ts, decl)
    if (initSource) {
      const unfollowed = asUnfollowedCall(this.env, unwrapCallBase(this.env, initSource).base)
      if (unfollowed) {
        const containerScope = local ? owner : (owner ?? decl.getSourceFile())
        if (!isPropContainerSafe(this.env, symbol, decl, containerScope, props, false))
          this.#fail('escaped mutable object', expression)
        else this.#noteUnfollowedOrQueue(unfollowed, expression, mode)
        return
      }
    }
    if (isAmbientDecl(this.env, decl) || isExportedDecl(this.env, decl)) {
      this.#fail('external mutable object', expression)
      return
    }
    const scanScope =
      local && ownerFn && (ts.isObjectLiteralExpression(decl) || ts.isClassLike(decl))
        ? decl
        : (owner ?? decl.getSourceFile())
    if (local && staticProps && isUnescapedLocalObject(this.env, symbol, decl, owner, props)) {
      if (!this.markPropSeen(decl, props, mode)) return
      const initValues = initSource ? literalPropsAt(this.env, initSource, staticProps) : []
      if (!initValues.length) this.#fail('missing property', expression)
      else for (const initExpr of initValues) this.visitValue(initExpr, owner, mode)
      return
    }
    if (!initSource || !isPropContainerSafe(this.env, symbol, decl, scanScope, props, Boolean(staticProps))) {
      this.#fail('escaped mutable object', expression)
      return
    }
    if (staticProps) {
      if (!isFreshContainer(this.env, initSource, staticProps)) {
        this.#fail('non-fresh object', expression)
        return
      }
      if (!this.markPropSeen(decl, props, mode)) return
      const initValues = literalPropsAt(this.env, initSource, staticProps)
      const writes = directPropWrites(this.env, symbol, staticProps, scanScope)
      if (!initValues.length && !writes.length) this.#fail('missing property', expression)
      else this.visitAssigned([...initValues, ...writes], owner ?? scopeFn, mode)
      return
    }
    // Dynamic property lookup on a safe, unmutated container (e.g. `const table = { x: 'a', y: 'c' as string as 'a' }; return table[d.k]`):
    const walked = literalPropsAtAny(this.env, initSource, props)
    if (!walked.complete || !walked.nodes.length) {
      this.#fail('dynamic property access on non-literal container', expression)
      return
    }
    this.#queueDynamicKeyChecks(props, walked.dynamicKeys, expression, mode)
    if (!this.markPropSeen(decl, props, mode)) return
    for (const node of walked.nodes) this.visitValue(node, owner ?? scopeFn, mode)
  }
}

/** Soundly reads every initial child state name a function `initial` can return from its written AST and types. */
export const readInitialWritten = (fn: TS.FunctionLikeDeclaration, host: ReadInitialHost): void => {
  new InitialReader(fn, host).run()
}

/**
 * Soundly reads every name a value given as one may be, as `readInitialWritten` reads what a function returns: an
 * `initial` given as a value, and the timer `arm` is given. It is read where it is written, as what it is returned
 * from is, and by its type only where the allowlist (`differsFromType`) says it can be nothing else.
 */
export const readValueNames = (value: TS.Expression, host: ReadInitialHost): void => {
  // The value stands in for the function it would be returned from: nothing is local to it but what it holds.
  new InitialReader(value as unknown as TS.FunctionLikeDeclaration, host, value).run()
}
