// Internal compiler environment and TypeScript AST/type-inspection helpers for `@apackdev/state/graph`.
import type * as TS from 'typescript'
import type { TsModule } from './program.ts'

export type CheckerExt = TS.TypeChecker & {
  getTypeArgumentsForResolvedSignature?(signature: TS.Signature): readonly TS.Type[] | undefined
}

export interface GraphFlags {
  readonly empty: number
  readonly instantiable: number
  readonly opaque: number
  readonly primitive: number
  readonly tsPrimitive: number
  readonly assignOps: ReadonlySet<TS.SyntaxKind>
  readonly safeCompareOps: ReadonlySet<TS.SyntaxKind>
  readonly logicalOps: ReadonlySet<TS.SyntaxKind>
}

export interface GraphEnv {
  readonly ts: TsModule
  readonly program: TS.Program
  readonly checker: CheckerExt
  readonly flags: GraphFlags
}

export const createGraphEnv = (ts: TsModule, program: TS.Program): GraphEnv => ({
  ts,
  program,
  checker: program.getTypeChecker() as CheckerExt,
  flags: {
    empty: ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Null | ts.TypeFlags.Never,
    instantiable:
      ts.TypeFlags.TypeParameter | ts.TypeFlags.Conditional | ts.TypeFlags.IndexedAccess | ts.TypeFlags.Substitution,
    opaque: ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive,
    primitive:
      ts.TypeFlags.StringLike |
      ts.TypeFlags.NumberLike |
      ts.TypeFlags.BooleanLike |
      ts.TypeFlags.BigIntLike |
      ts.TypeFlags.ESSymbolLike |
      ts.TypeFlags.Null |
      ts.TypeFlags.Undefined |
      ts.TypeFlags.Void |
      ts.TypeFlags.Never,
    tsPrimitive:
      ts.TypeFlags.StringLike |
      ts.TypeFlags.NumberLike |
      ts.TypeFlags.BigIntLike |
      ts.TypeFlags.BooleanLike |
      ts.TypeFlags.EnumLike |
      ts.TypeFlags.ESSymbolLike |
      ts.TypeFlags.VoidLike |
      ts.TypeFlags.Null,
    assignOps: new Set([
      ts.SyntaxKind.EqualsToken,
      ts.SyntaxKind.BarBarEqualsToken,
      ts.SyntaxKind.QuestionQuestionEqualsToken,
      ts.SyntaxKind.AmpersandAmpersandEqualsToken,
    ]),
    safeCompareOps: new Set([
      ts.SyntaxKind.EqualsEqualsToken,
      ts.SyntaxKind.EqualsEqualsEqualsToken,
      ts.SyntaxKind.ExclamationEqualsToken,
      ts.SyntaxKind.ExclamationEqualsEqualsToken,
      ts.SyntaxKind.InKeyword,
      ts.SyntaxKind.InstanceOfKeyword,
    ]),
    logicalOps: new Set([
      ts.SyntaxKind.BarBarToken,
      ts.SyntaxKind.AmpersandAmpersandToken,
      ts.SyntaxKind.QuestionQuestionToken,
    ]),
  },
})

export const joinPath = (within: string, name: string): string => (within ? `${within}.${name}` : name)
export const where = (path: string, name: string): string => (path ? `${name} in ${path}` : name)
export const shown = (node: TS.Node): string => {
  const text = node.getText().replace(/\s+/g, ' ')
  return text.length > 60 ? `${text.slice(0, 59)}…` : text
}
export const nodeText = (ts: TsModule, node: TS.Node): string =>
  ts.isStringLiteralLike(node) ? node.text : node.getText()

export const members = (type: TS.Type): readonly TS.Type[] => (type.isUnion() ? type.types : [type])
export const real = (env: GraphEnv, type: TS.Type): TS.Type[] =>
  members(type).filter((m) => !(m.flags & env.flags.empty))
export const typeOf = (env: GraphEnv, symbol: TS.Symbol): TS.Type => env.checker.getTypeOfSymbol(symbol)
export const getTypeArguments = (env: GraphEnv, type: TS.Type): readonly TS.Type[] =>
  env.checker.getTypeArguments(type as TS.TypeReference)

/** What each thing a type may be comes to: a promise is what it is of, and one of nothing known is left as it is. */
export const unwrap = (env: GraphEnv, type: TS.Type): TS.Type[] =>
  real(env, type).flatMap((m) => {
    const held =
      m.symbol?.name === 'Promise' || m.symbol?.name === 'PromiseLike' ? getTypeArguments(env, m)[0] : undefined
    return held ? real(env, held) : [m]
  })

export const literalsOf = (type: TS.Type): string[] =>
  members(type)
    .filter((m): m is TS.StringLiteralType => m.isStringLiteral())
    .map((m) => m.value)

/** Whether what is written there is `undefined`, however it is written. */
export const isUndefined = (env: GraphEnv, node: TS.Node): boolean =>
  Boolean(env.checker.getTypeAtLocation(node).flags & env.ts.TypeFlags.Undefined)

export const isPrimitiveOnlyType = (env: GraphEnv, type: TS.Type): boolean =>
  members(type).every((m) => Boolean(m.flags & env.flags.primitive))

const isEmptyObjectType = (env: GraphEnv, member: TS.Type): boolean =>
  Boolean(member.flags & env.ts.TypeFlags.Object) &&
  member.getProperties().length === 0 &&
  !env.checker.getIndexTypeOfType(member, env.ts.IndexKind.String) &&
  !env.checker.getIndexTypeOfType(member, env.ts.IndexKind.Number) &&
  member.getCallSignatures().length === 0 &&
  member.getConstructSignatures().length === 0

const isOpaquePropContainer = (env: GraphEnv, member: TS.Type): boolean =>
  Boolean(member.flags & env.flags.opaque) || isEmptyObjectType(env, member)

export const isOpaqueLeaf = (env: GraphEnv, type: TS.Type, seen = new Set<TS.Type>()): boolean => {
  if (isOpaquePropContainer(env, type)) return true
  if (type.flags & env.flags.instantiable) {
    if (seen.has(type)) return true
    seen.add(type)
    const base = env.checker.getBaseConstraintOfType(type)
    return !base || real(env, base).some((m) => isOpaqueLeaf(env, m, seen))
  }
  return false
}

const memberPropTypes = (
  env: GraphEnv,
  member: TS.Type,
  prop: string | undefined,
  numeric: boolean,
  seen = new Set<TS.Type>(),
): { types: TS.Type[]; opaque: boolean } => {
  if (isOpaquePropContainer(env, member)) return { types: [], opaque: true }
  if (member.flags & env.flags.instantiable) {
    if (seen.has(member)) return { types: [], opaque: true }
    seen.add(member)
    const base = env.checker.getBaseConstraintOfType(member)
    if (!base) return { types: [], opaque: true }
    const out: TS.Type[] = []
    let opaque = false
    for (const sub of real(env, base)) {
      const res = memberPropTypes(env, sub, prop, numeric, seen)
      out.push(...res.types)
      if (res.opaque) opaque = true
    }
    return { types: out, opaque }
  }
  if (prop !== undefined) {
    const propSym = member.getProperty(prop)
    if (propSym) return { types: [typeOf(env, propSym)], opaque: false }
  }
  const out: TS.Type[] = []
  const strIdx = env.checker.getIndexTypeOfType(member, env.ts.IndexKind.String)
  if (strIdx) out.push(strIdx)
  if (numeric || prop === undefined) {
    const numIdx = env.checker.getIndexTypeOfType(member, env.ts.IndexKind.Number)
    if (numIdx) out.push(numIdx)
  }
  if (prop === undefined && !strIdx) {
    for (const p of member.getProperties()) out.push(typeOf(env, p))
  }
  return { types: out, opaque: false }
}

export const declaredPropTypes = (
  env: GraphEnv,
  rootType: TS.Type,
  props: readonly (string | undefined)[],
): { types: TS.Type[]; opaque: boolean } => {
  let current: TS.Type[] = [rootType]
  let opaque = false
  for (const prop of props) {
    const numeric = prop !== undefined && /^\d+$/.test(prop)
    const next: TS.Type[] = []
    for (const m of current.flatMap((t) => real(env, t))) {
      const res = memberPropTypes(env, m, prop, numeric)
      next.push(...res.types)
      if (res.opaque) opaque = true
    }
    current = next
    if (!current.length) return { types: [], opaque }
  }
  return { types: current, opaque }
}

export interface StrictPropStep {
  readonly prop: string | undefined
  readonly optional?: boolean
  readonly inChain?: boolean
}

const isProtoKey = (prop: string): boolean => prop === '__proto__' || prop in Object.prototype

const strictMemberPropTypes = (
  env: GraphEnv,
  member: TS.Type,
  prop: string,
  numeric: boolean,
  optional: boolean,
  seen = new Set<TS.Type>(),
): { types: TS.Type[]; opaque: boolean; shortCircuit: boolean } => {
  const { ts, checker } = env
  if (member.flags & ts.TypeFlags.Never) return { types: [], opaque: false, shortCircuit: false }
  if (member.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void))
    return optional
      ? { types: [], opaque: false, shortCircuit: true }
      : { types: [], opaque: true, shortCircuit: false }
  if (isOpaquePropContainer(env, member)) return { types: [], opaque: true, shortCircuit: false }
  if (member.flags & env.flags.instantiable) {
    if (seen.has(member)) return { types: [], opaque: true, shortCircuit: false }
    const nextSeen = new Set(seen)
    nextSeen.add(member)
    const base = checker.getBaseConstraintOfType(member)
    if (!base) return { types: [], opaque: true, shortCircuit: false }
    const out: TS.Type[] = []
    let opaque = false
    let shortCircuit = false
    for (const sub of members(base)) {
      const res = strictMemberPropTypes(env, sub, prop, numeric, optional, nextSeen)
      out.push(...res.types)
      if (res.opaque) opaque = true
      if (res.shortCircuit) shortCircuit = true
    }
    return { types: out, opaque, shortCircuit }
  }
  const propSym = member.getProperty(prop)
  if (propSym) return { types: [typeOf(env, propSym)], opaque: false, shortCircuit: false }
  if (isProtoKey(prop)) return { types: [], opaque: true, shortCircuit: false }
  const out: TS.Type[] = []
  const strIdx = checker.getIndexTypeOfType(member, ts.IndexKind.String)
  if (strIdx) out.push(strIdx)
  if (numeric) {
    const numIdx = checker.getIndexTypeOfType(member, ts.IndexKind.Number)
    if (numIdx) out.push(numIdx)
  }
  if (!out.length) return { types: [], opaque: true, shortCircuit: false }
  out.push(checker.getUndefinedType())
  return { types: out, opaque: false, shortCircuit: false }
}

/** Strict property-chain resolution for `InitialReader`: preserves nullish/index-signature `undefined` and flags missing union properties or unchecked dynamic keys as opaque. */
export const declaredPropTypesStrict = (
  env: GraphEnv,
  rootType: TS.Type,
  steps: readonly StrictPropStep[],
): { types: TS.Type[]; opaque: boolean } => {
  let current: TS.Type[] = [rootType]
  let shortCircuit = false
  for (const step of steps) {
    if (!step.inChain && shortCircuit) {
      current.push(env.checker.getUndefinedType())
      shortCircuit = false
    }
    if (step.prop === undefined) return { types: [], opaque: true }
    const numeric = /^\d+$/.test(step.prop)
    const next: TS.Type[] = []
    let opaque = false
    for (const m of current.flatMap(members)) {
      const res = strictMemberPropTypes(env, m, step.prop, numeric, Boolean(step.optional))
      next.push(...res.types)
      if (res.opaque) opaque = true
      if (res.shortCircuit) shortCircuit = true
    }
    if (opaque) return { types: [], opaque: true }
    current = next
  }
  if (shortCircuit) current.push(env.checker.getUndefinedType())
  return { types: current, opaque: false }
}

export const stringableMembers = (env: GraphEnv, type: TS.Type, seen = new Set<TS.Type>()): TS.Type[] =>
  real(env, type).filter((m) => {
    if (
      m.flags & (env.ts.TypeFlags.Any | env.ts.TypeFlags.Unknown | env.ts.TypeFlags.StringLike) ||
      isEmptyObjectType(env, m)
    )
      return true
    if (m.flags & env.flags.instantiable) {
      if (seen.has(m)) return true
      seen.add(m)
      const base = env.checker.getBaseConstraintOfType(m)
      return !base || stringableMembers(env, base, seen).length > 0
    }
    return false
  })

export const mayCarryAnswered = (env: GraphEnv, made: TS.Type, seen = new Set<TS.Type>()): boolean => {
  if (made.flags & env.flags.opaque) return true
  if (made.isUnion()) return made.types.some((member) => mayCarryAnswered(env, member, seen))
  if (made.isIntersection()) return made.types.every((member) => mayCarryAnswered(env, member, seen))
  if (made.flags & env.flags.instantiable) {
    if (seen.has(made)) return true
    seen.add(made)
    const base = env.checker.getBaseConstraintOfType(made)
    return !base || mayCarryAnswered(env, base, seen)
  }
  const strIdx = env.checker.getIndexTypeOfType(made, env.ts.IndexKind.String)
  if (strIdx && Boolean(strIdx.flags & (env.ts.TypeFlags.Any | env.ts.TypeFlags.Unknown))) return true
  return isEmptyObjectType(env, made)
}

export const unwrapParens = (ts: TsModule, node: TS.Node | undefined): TS.Node | undefined => {
  let cur = node
  while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression
  return cur
}

export const unwrapAssertions = (ts: TsModule, node: TS.Node | undefined): TS.Node | undefined => {
  let cur = node
  while (cur) {
    if (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur)
    )
      cur = cur.expression
    else break
  }
  return cur
}

/** A call of `eval` itself, which runs in the scope it is written in. One made optionally (`eval?.()`) is indirect. */
export const isDirectEvalCall = (ts: TsModule, node: TS.Node): boolean => {
  if (!ts.isCallExpression(node) || node.questionDotToken) return false
  const callee = unwrapAssertions(ts, node.expression)
  return Boolean(callee && ts.isIdentifier(callee) && callee.text === 'eval')
}

/** Whether `node` is a pure type-level AST node (excluding runtime `class extends <expr>` heritage clauses). */
export const isPureTypeNode = (ts: TsModule, node: TS.Node): boolean => {
  if (!ts.isTypeNode(node)) return false
  if (!ts.isExpressionWithTypeArguments(node)) return true
  const parent = node.parent as TS.Node | undefined
  if (!parent || !ts.isHeritageClause(parent) || parent.token !== ts.SyntaxKind.ExtendsKeyword) return true
  const grandParent = parent.parent as TS.Node | undefined
  return !grandParent || !ts.isClassLike(grandParent)
}

/** An expression with what is written around it and changes nothing taken off: brackets, and what it is said to be. */
export const bare = (ts: TsModule, node: TS.Node | undefined): TS.Node | undefined => {
  let cur = node
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isSatisfiesExpression(cur))
  )
    cur = cur.expression
  return cur
}

export const isInlineFn = (
  ts: TsModule,
  node: TS.Node | undefined,
): node is TS.ArrowFunction | TS.FunctionExpression => {
  const cur = unwrapParens(ts, node)
  return Boolean(cur && (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)))
}

/** The nearest enclosing function-like node of a declaration, or undefined if module-scoped. */
export const enclosingFunction = (ts: TsModule, node: TS.Node | undefined): TS.SignatureDeclaration | undefined => {
  let cur = node?.parent as TS.Node | undefined
  while (cur && !ts.isFunctionLike(cur)) cur = cur.parent as TS.Node | undefined
  return cur
}

export const bodyOf = (node: TS.Node | undefined): TS.ConciseBody | undefined =>
  node && 'body' in node ? (node as { body?: TS.ConciseBody }).body : undefined

export const isTsSymbol = (value: TS.Symbol | TS.Node): value is TS.Symbol => 'escapedName' in value

export const isWithin = (inner: TS.Node | undefined, outer: TS.Node): boolean => {
  for (let cur = inner; cur; cur = cur.parent as TS.Node | undefined) if (cur === outer) return true
  return false
}

export const symbolOfExpr = (env: GraphEnv, node: TS.Node): TS.Symbol | undefined => {
  const parent = node.parent as TS.Node | undefined
  return parent && env.ts.isShorthandPropertyAssignment(parent) && parent.name === node
    ? env.checker.getShorthandAssignmentValueSymbol(parent)
    : env.checker.getSymbolAtLocation(node)
}

export const resolveAlias = (env: GraphEnv, symbol: TS.Symbol | undefined): TS.Symbol | undefined =>
  symbol && symbol.flags & env.ts.SymbolFlags.Alias ? env.checker.getAliasedSymbol(symbol) : symbol

export const isScopeReceiver = (env: GraphEnv, expr: TS.Node): boolean => {
  const t = env.checker.getTypeAtLocation(expr)
  return Boolean(t?.getProperty('tell') && t?.getProperty('broadcast') && t?.getProperty('onExit'))
}

export const isScopeBinding = (env: GraphEnv, decl: TS.Declaration | undefined): decl is TS.BindingElement =>
  Boolean(
    decl &&
    env.ts.isBindingElement(decl) &&
    env.ts.isObjectBindingPattern(decl.parent) &&
    isScopeReceiver(env, decl.parent),
  )

/** Which of `among` a scope's member is, by the name the scope has it under, whatever it is called by here. */
export const memberOf = (env: GraphEnv, expr: TS.Node, among: ReadonlySet<string>): string | undefined => {
  const { ts } = env
  if (ts.isIdentifier(expr)) {
    const sym = symbolOfExpr(env, expr)
    const decl = sym?.valueDeclaration
    if (isScopeBinding(env, decl)) {
      const key = decl.propertyName
        ? ts.isIdentifier(decl.propertyName) || ts.isStringLiteralLike(decl.propertyName)
          ? decl.propertyName.text
          : decl.propertyName.getText()
        : expr.text
      if (among.has(key)) return key
    } else if (!sym?.declarations?.length && among.has(expr.text)) {
      return expr.text
    }
  }
  if (ts.isPropertyAccessExpression(expr) && among.has(expr.name.text) && isScopeReceiver(env, expr.expression))
    return expr.name.text
  return undefined
}

/** Where a name is declared, if it names a `const`: its own name, one it is imported under, or one of a file imported whole. */
export const constOf = (env: GraphEnv, name: TS.Node): TS.VariableDeclaration | undefined => {
  const { ts, checker } = env
  if (!ts.isIdentifier(name) && !ts.isPropertyAccessExpression(name)) return undefined
  const symbol = ts.isIdentifier(name) ? symbolOfExpr(env, name) : checker.getSymbolAtLocation(name)
  const decl = resolveAlias(env, symbol)?.valueDeclaration
  return decl && ts.isVariableDeclaration(decl) && ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const ? decl : undefined
}

export const unwrapConst = (env: GraphEnv, expr: TS.Node): TS.Node => {
  const seen = new Set<TS.Node>()
  let current: TS.Node = expr
  while (current && !seen.has(current)) {
    seen.add(current)
    while (env.ts.isParenthesizedExpression(current)) current = current.expression
    const given = constOf(env, current)?.initializer
    if (!given) break
    current = given
  }
  return current
}

export const isChildCall = (env: GraphEnv, expr: TS.Node): expr is TS.CallExpression =>
  env.ts.isCallExpression(expr) &&
  expr.arguments.length > 0 &&
  ((env.ts.isIdentifier(expr.expression) && expr.expression.text === 'child') ||
    (env.ts.isPropertyAccessExpression(expr.expression) &&
      expr.expression.name.text === 'child' &&
      isScopeReceiver(env, expr.expression.expression)))

export const hasStaticTarget = (env: GraphEnv, target: TS.Node): boolean => {
  const { ts, checker } = env
  const resolvedTarget = unwrapConst(env, target)
  if (ts.isStringLiteralLike(resolvedTarget)) return true
  if (isChildCall(env, resolvedTarget)) return hasStaticTarget(env, resolvedTarget.arguments[0]!)
  if (ts.isObjectLiteralExpression(resolvedTarget)) {
    const prop = resolvedTarget.properties.find(
      (p): p is TS.PropertyAssignment | TS.ShorthandPropertyAssignment =>
        (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
        (p.name.getText() === 'peer' || p.name.getText() === 'surface'),
    )
    if (prop) return hasStaticTarget(env, ts.isShorthandPropertyAssignment(prop) ? prop.name : prop.initializer)
  }
  const targetType = checker.getTypeAtLocation(target)
  const nonEmpty = real(env, targetType)
  return nonEmpty.length > 0 && nonEmpty.every((m) => m.isStringLiteral())
}

export const isDeclName = (ts: TsModule, node: TS.Node): boolean => {
  const p = node.parent as TS.Node | undefined
  if (!p) return false
  if (ts.isPropertyAccessExpression(p) && p.name === node) return true
  if (ts.isBindingElement(p) && (p.name === node || p.propertyName === node)) return true
  return (
    (ts.isParameter(p) ||
      ts.isVariableDeclaration(p) ||
      ts.isPropertyAssignment(p) ||
      ts.isFunctionDeclaration(p) ||
      ts.isMethodDeclaration(p)) &&
    p.name === node
  )
}

/**
 * The key `expr` is where it is written as one: a literal, or a `const` given one, in brackets, `satisfies` or `as
 * const`. A key's type is not enough: a property typed as a literal holds whatever a name of the same object under a
 * wider type was given, and so does an exported `const` of a namespace, which is a property of the namespace's object.
 */
export const writtenKey = (env: GraphEnv, expr: TS.Expression): string | undefined => {
  const { ts } = env
  const seen = new Set<TS.Node>()
  let cur: TS.Node = expr
  while (!seen.has(cur)) {
    seen.add(cur)
    if (ts.isStringLiteralLike(cur) || ts.isNumericLiteral(cur)) return cur.text
    if (
      ts.isParenthesizedExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      (ts.isAsExpression(cur) && ts.isTypeReferenceNode(cur.type) && cur.type.typeName.getText() === 'const')
    ) {
      cur = cur.expression
      continue
    }
    if (!ts.isIdentifier(cur)) return undefined
    const decl = constOf(env, cur)
    if (!decl?.initializer) return undefined
    const statement = decl.parent.parent
    const exported =
      ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    if (exported && ts.isModuleBlock(statement.parent)) return undefined
    cur = decl.initializer
  }
  return undefined
}

/** The name a property is written under, where it is written as one: a computed name not written as a key is not known. */
export const propName = (env: GraphEnv, nameNode: TS.PropertyName): string | undefined => {
  const { ts } = env
  if (ts.isIdentifier(nameNode) || ts.isStringLiteralLike(nameNode) || ts.isNumericLiteral(nameNode))
    return nameNode.text
  if (ts.isComputedPropertyName(nameNode)) return writtenKey(env, nameNode.expression)
  return undefined
}

/** Whether `prop` is a non-computed `__proto__: expr` property assignment (which sets `[[Prototype]]` in JS). */
export const isNonComputedProtoProp = (env: GraphEnv, prop: TS.ObjectLiteralElementLike): boolean =>
  env.ts.isPropertyAssignment(prop) &&
  !env.ts.isComputedPropertyName(prop.name) &&
  propName(env, prop.name) === '__proto__'

export const staticElementKey = (env: GraphEnv, arg: TS.Expression): string | undefined => {
  const { ts, checker } = env
  const seen = new Set<TS.Node>()
  let cur = unwrapAssertions(ts, arg)
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    if (ts.isStringLiteralLike(cur) || ts.isNumericLiteral(cur)) return cur.text
    if (!ts.isIdentifier(cur)) return undefined
    const decl = constOf(env, cur)
    if (!decl) return undefined
    if (decl.initializer) {
      cur = unwrapAssertions(ts, decl.initializer)
      continue
    }
    if (!decl.parent?.parent || !ts.isVariableStatement(decl.parent.parent)) return undefined
    const symbol = resolveAlias(env, symbolOfExpr(env, cur))
    if (!symbol) return undefined
    const nonEmpty = real(env, checker.getTypeOfSymbolAtLocation(symbol, decl))
    if (nonEmpty.length !== 1) return undefined
    const only = nonEmpty[0]!
    if (only.isStringLiteral()) return only.value
    if (only.isNumberLiteral()) return String(only.value)
    return undefined
  }
  return undefined
}

export const staticPropName = (env: GraphEnv, nameNode: TS.PropertyName): string | undefined => {
  const { ts } = env
  if (ts.isIdentifier(nameNode) || ts.isStringLiteralLike(nameNode) || ts.isNumericLiteral(nameNode))
    return nameNode.text
  if (ts.isComputedPropertyName(nameNode)) return staticElementKey(env, nameNode.expression)
  return undefined
}

export const isObjectFreeze = (env: GraphEnv, expr: TS.Node): expr is TS.CallExpression => {
  const { ts, checker, program } = env
  if (!ts.isCallExpression(expr) || !expr.arguments[0] || ts.isSpreadElement(expr.arguments[0])) return false
  const callee = unwrapParens(ts, expr.expression)
  if (!callee || !ts.isPropertyAccessExpression(callee) || callee.name.text !== 'freeze') return false
  const receiverExpr = unwrapParens(ts, callee.expression)
  if (!receiverExpr) return false
  const receiver = checker.getSymbolAtLocation(receiverExpr)
  const receiverDecl = receiver?.valueDeclaration
  if (!receiverDecl || !program.isSourceFileDefaultLibrary(receiverDecl.getSourceFile())) return false
  const decl = checker.getResolvedSignature(expr)?.declaration
  return Boolean(decl && program.isSourceFileDefaultLibrary(decl.getSourceFile()))
}

export const unwrapCallBase = (
  env: GraphEnv,
  node: TS.Node | undefined,
): { base: TS.Node | undefined; awaited: boolean } => {
  const { ts } = env
  let base = unwrapAssertions(ts, node)
  let awaited = false
  while (base) {
    if (ts.isAwaitExpression(base)) {
      awaited = true
      base = unwrapAssertions(ts, base.expression)
    } else if (isObjectFreeze(env, base)) {
      base = unwrapAssertions(ts, base.arguments[0])
    } else break
  }
  return { base, awaited }
}

/** Whether what is called is the `answered` of this package, by whatever name it was imported under. */
export const isAnswered = (env: GraphEnv, callee: TS.Node, library: TS.SourceFile | undefined): boolean => {
  const inner = unwrapParens(env.ts, callee)
  if (!inner) return false
  const decl = resolveAlias(env, env.checker.getSymbolAtLocation(inner))?.valueDeclaration
  return Boolean(
    decl && env.ts.isFunctionDeclaration(decl) && decl.name?.text === 'answered' && decl.getSourceFile() === library,
  )
}

/**
 * The one function a name is, where that is read off its own code: a function declared with its body, or a
 * `const` given no type that is a function written out, or the name of one. A type written beside a name may
 * say less than its function returns, and so may the type of one chosen between two.
 */
export const namedFunction = (
  env: GraphEnv,
  symbol: TS.Symbol | undefined,
  seen = new Set<TS.Node>(),
): TS.FunctionDeclaration | TS.ArrowFunction | TS.FunctionExpression | undefined => {
  const { ts, checker } = env
  const named = resolveAlias(env, symbol)
  const decl = named?.valueDeclaration
  if (!decl || seen.has(decl)) return undefined
  seen.add(decl)
  if (ts.isFunctionDeclaration(decl)) return decl.body ? decl : undefined
  if (
    !ts.isVariableDeclaration(decl) ||
    !(ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) ||
    decl.type ||
    !decl.initializer
  )
    return undefined
  const made = unwrapParens(ts, decl.initializer)
  if (!made) return undefined
  if (isInlineFn(ts, made)) return made
  return ts.isIdentifier(made) ? namedFunction(env, checker.getSymbolAtLocation(made), seen) : undefined
}

/** Whether a 1-arg call returning `State` is calling a builder from `state()` / `forNet()` (including compiled `.d.ts` facades whose `FunctionTypeNode` was inlined by `tsc --declaration`), not a user factory like `makeCounter(1)`. */
export const isStateBuilderCall = (
  env: GraphEnv,
  node: TS.CallExpression,
  stateFile: TS.SourceFile | undefined,
): boolean => {
  const { ts, checker } = env
  if (!stateFile) return ts.isCallExpression(node.expression)
  const sig = checker.getResolvedSignature(node)
  const sigDecl = sig?.declaration
  const sigFile = sigDecl?.getSourceFile()
  if (!sig || !sigDecl || !sigFile) return false
  if (sigFile === stateFile) return true
  if (!sigFile.isDeclarationFile) return false
  const refsDef = (t: TS.Type | undefined): boolean => {
    if (!t) return false
    if (t.aliasSymbol?.name === 'Def' && t.aliasSymbol.declarations?.[0]?.getSourceFile() === stateFile) return true
    if (t.isIntersection()) return t.types.some((part) => refsDef(part))
    const base = checker.getBaseConstraintOfType(t)
    return Boolean(base && base !== t && refsDef(base))
  }
  const tpConstraint = 'typeParameters' in sigDecl ? sigDecl.typeParameters?.[0]?.constraint : undefined
  if (tpConstraint && refsDef(checker.getTypeFromTypeNode(tpConstraint))) return true
  const param = sig.parameters[0]
  return Boolean(param && refsDef(checker.getTypeOfSymbolAtLocation(param, sigDecl)))
}

const isLibraryStateBuilder = (
  env: GraphEnv,
  expr: TS.Node,
  stateFile: TS.SourceFile,
  callCount = 0,
  seen = new Set<TS.Node>(),
): boolean => {
  const { ts, checker } = env
  let cur = expr
  while (ts.isParenthesizedExpression(cur) || ts.isSatisfiesExpression(cur)) cur = cur.expression
  if (seen.has(cur) || callCount > 2) return false
  seen.add(cur)
  if (ts.isCallExpression(cur)) {
    if (cur.arguments.some((arg) => ts.isSpreadElement(arg))) return false
    if (cur.arguments.length > (callCount === 1 ? 1 : 0)) return false
    return isLibraryStateBuilder(env, cur.expression, stateFile, callCount + 1, seen)
  }
  if (!ts.isIdentifier(cur) && !ts.isPropertyAccessExpression(cur)) return false
  const sym = resolveAlias(env, ts.isIdentifier(cur) ? symbolOfExpr(env, cur) : checker.getSymbolAtLocation(cur))
  const decl = sym?.valueDeclaration
  if (!decl) return false
  if (decl.getSourceFile() === stateFile) {
    if (callCount === 1 && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && decl.name.text === 'state')
      return true
    return callCount === 2 && ts.isFunctionDeclaration(decl) && decl.name?.text === 'forNet'
  }
  if (ts.isVariableDeclaration(decl) && Boolean(ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) && decl.initializer)
    return isLibraryStateBuilder(env, decl.initializer, stateFile, callCount, seen)
  return false
}

/** Whether a call expression is a verified library `state()(...)` / `forNet()(...)` state-definition call. */
export const isStateDefinitionCall = (env: GraphEnv, node: TS.CallExpression, library?: TS.SourceFile): boolean => {
  if (node.arguments.length !== 1) return false
  const returned = env.checker.getTypeAtLocation(node)
  const stateFile = returned.symbol?.declarations?.[0]?.getSourceFile()
  if (!stateFile || (library && stateFile !== library)) return false
  if (returned.symbol?.name !== 'State' || !returned.getProperty('def') || !returned.getProperty('_')) return false
  const sigFile = env.checker.getResolvedSignature(node)?.declaration?.getSourceFile()
  return sigFile === stateFile && isLibraryStateBuilder(env, node.expression, stateFile)
}
