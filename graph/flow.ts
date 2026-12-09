// How a run of a function can end, read from how its body is written, for `@apackdev/state/graph`: at which of its
// `return`s, and whether by reaching its end. A statement no run reaches is said so, so that nothing in it is read.
//
// A run does not reach a statement after one that always returns, throws, breaks, continues or calls what is typed
// `never` other than on one branch of a condition or past a `?.`; nor a branch a condition's type decides is not
// taken; nor a loop's body where its condition is always falsy; nor a `catch` around what cannot throw. A loop whose
// condition is always truthy, or not written, ends only by a `break`, so a statement after one with none is not
// reached. A `finally` that always ends otherwise than at its end is what its `try` ends with instead.
//
// A condition is decided by its type, as TypeScript gives it: always truthy where every member is `true`, a number
// other than `0`, a string other than `""`, a bigint other than `0n`, or an object no falsy value is assignable to;
// always falsy where every member is `false`, `0`, `""`, `0n`, `null` or `undefined`. A name is read by the type it
// is declared with, not the one it is narrowed to where it is read, and not at all where it is declared without a
// value TypeScript checked. `!`, `&&`, `||`, `??`, `?:`, `,` and `=` are decided from their operands. Any other
// condition is either, and both its branches are read.
import type * as TS from 'typescript'
import { isAmbient, resolveAlias, type GraphEnv } from './types.ts'

/** What a condition always is, where its type says. */
export type Truth = 'truthy' | 'falsy' | undefined

/** How a run of statements can end: at each of `returns`, or, where `falls`, by reaching the statement after them. */
export interface BodyFlow {
  readonly returns: readonly TS.ReturnStatement[]
  readonly falls: boolean
}

/** A run of statements inside a function, with the statements a `break` or a `continue` in it leaves for. */
interface Run extends BodyFlow {
  readonly breaks: ReadonlySet<TS.Node>
  readonly continues: ReadonlySet<TS.Node>
}

/** How a run of a function can end: the value of each `return` it can end at that gives one, and whether it can end otherwise. */
export interface Ends {
  readonly values: readonly TS.Expression[]
  /** Whether a run can end at a `return` that gives nothing. */
  readonly bare: boolean
  /** Whether a run can reach the end of the body. */
  readonly falls: boolean
}

const EMPTY: ReadonlySet<TS.Node> = new Set()
const FALLS: Run = { returns: [], falls: true, breaks: EMPTY, continues: EMPTY }
/** A statement no run completes, nor leaves by a `return`, a `break` or a `continue`. */
const NOTHING: Run = { returns: [], falls: false, breaks: EMPTY, continues: EMPTY }

/** Whether what is evaluated calls what is typed `never`: on every run of it, on some, or on none. */
const NO = 0
const MAYBE = 1
const ALWAYS = 2
type Never = typeof NO | typeof MAYBE | typeof ALWAYS
const most = (a: Never, b: Never): Never => (a > b ? a : b)
const atMostMaybe = (a: Never): Never => (a === ALWAYS ? MAYBE : a)

interface Read {
  readonly ends: Ends | undefined
}
/** What is read of each function, and each statement no run of one reaches, by the checker that read it. */
const readBy = new WeakMap<
  TS.TypeChecker,
  { readonly fns: WeakMap<TS.Node, Read>; readonly unreached: WeakSet<TS.Node> }
>()
const memoOf = (env: GraphEnv): { readonly fns: WeakMap<TS.Node, Read>; readonly unreached: WeakSet<TS.Node> } => {
  let memo = readBy.get(env.checker)
  if (!memo) readBy.set(env.checker, (memo = { fns: new WeakMap(), unreached: new WeakSet() }))
  return memo
}

/** Whether `strictNullChecks` is on, without which a value of any type may be `null` or `undefined`. */
const nullChecked = (env: GraphEnv): boolean => {
  const options = env.program.getCompilerOptions()
  return options.strictNullChecks ?? options.strict ?? Number(env.ts.versionMajorMinor.split('.')[0]) >= 6
}

/** What a value of a type always is, where every member of it says the same. */
const truthOfType = (env: GraphEnv, type: TS.Type): Truth => {
  const { ts, checker } = env
  let said: Truth
  for (const member of type.isUnion() ? type.types : [type]) {
    const { flags } = member
    let each: Truth
    if (flags & ts.TypeFlags.BooleanLiteral) each = checker.typeToString(member) === 'true' ? 'truthy' : 'falsy'
    else if (flags & ts.TypeFlags.NumberLiteral)
      each = (member as TS.NumberLiteralType).value === 0 ? 'falsy' : 'truthy'
    else if (flags & ts.TypeFlags.StringLiteral)
      each = (member as TS.StringLiteralType).value === '' ? 'falsy' : 'truthy'
    else if (flags & ts.TypeFlags.BigIntLiteral)
      each = (member as TS.BigIntLiteralType).value.base10Value === '0' ? 'falsy' : 'truthy'
    else if (flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) each = 'falsy'
    else if (flags & ts.TypeFlags.NonPrimitive) each = 'truthy'
    else if (flags & ts.TypeFlags.Object) {
      const falsy = [
        checker.getFalseType(),
        checker.getNumberLiteralType(0),
        checker.getStringLiteralType(''),
        checker.getBigIntLiteralType({ negative: false, base10Value: '0' }),
      ]
      each = falsy.some((value) => checker.isTypeAssignableTo(value, member)) ? undefined : 'truthy'
    }
    if (!each || (said && said !== each)) return undefined
    said = each
  }
  return said
}

/**
 * The type a condition is decided by: a literal's, an assertion's, and a name's or a property's as it is declared.
 * Undefined for any other, and for one declared without a value TypeScript checked.
 */
const declaredTypeOf = (env: GraphEnv, e: TS.Expression): TS.Type | undefined => {
  const { ts, checker } = env
  if (isLiteral(env, e) || ts.isAsExpression(e) || ts.isTypeAssertionExpression(e)) return checker.getTypeAtLocation(e)
  // A property read past a `?.` may be `undefined` whatever it is declared as.
  if (ts.isOptionalChain(e)) return undefined
  const named = ts.isIdentifier(e)
    ? resolveAlias(env, checker.getSymbolAtLocation(e))
    : ts.isPropertyAccessExpression(e)
      ? checker.getSymbolAtLocation(e.name)
      : ts.isElementAccessExpression(e)
        ? checker.getSymbolAtLocation(e)
        : undefined
  if (!named || named.declarations?.some((decl) => isAmbient(env, decl))) return undefined
  return checker.getTypeOfSymbol(named)
}

/** What a condition always is: decided by its type (`declaredTypeOf`), or from its operands. */
const truthOf = (env: GraphEnv, e: TS.Expression): Truth => {
  const { ts } = env
  const invert = (truth: Truth): Truth => (truth === 'truthy' ? 'falsy' : truth === 'falsy' ? 'truthy' : undefined)
  if (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e))
    return truthOf(env, e.expression)
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken)
    return invert(truthOf(env, e.operand))
  if (ts.isBinaryExpression(e)) {
    const op = e.operatorToken.kind
    if (op === ts.SyntaxKind.CommaToken || op === ts.SyntaxKind.EqualsToken) return truthOf(env, e.right)
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      const left = truthOf(env, e.left)
      if (left === 'falsy') return 'falsy'
      const right = truthOf(env, e.right)
      return left === 'truthy' || right === 'falsy' ? right : undefined
    }
    if (op === ts.SyntaxKind.BarBarToken) {
      const left = truthOf(env, e.left)
      if (left === 'truthy') return 'truthy'
      const right = truthOf(env, e.right)
      return left === 'falsy' || right === 'truthy' ? right : undefined
    }
    if (op === ts.SyntaxKind.QuestionQuestionToken) {
      // What is not nullish is kept, falsy or not, so only both falsy, or a left that is always truthy, decides it.
      const left = truthOf(env, e.left)
      if (left === 'truthy') return 'truthy'
      return left === 'falsy' && truthOf(env, e.right) === 'falsy' ? 'falsy' : undefined
    }
    return undefined
  }
  if (ts.isConditionalExpression(e)) {
    const condition = truthOf(env, e.condition)
    if (condition === 'truthy') return truthOf(env, e.whenTrue)
    if (condition === 'falsy') return truthOf(env, e.whenFalse)
    const whenTrue = truthOf(env, e.whenTrue)
    return whenTrue === truthOf(env, e.whenFalse) ? whenTrue : undefined
  }
  if (ts.isVoidExpression(e)) return 'falsy'
  if (
    ts.isTypeOfExpression(e) ||
    ts.isObjectLiteralExpression(e) ||
    ts.isArrayLiteralExpression(e) ||
    ts.isArrowFunction(e) ||
    ts.isFunctionExpression(e) ||
    ts.isClassExpression(e) ||
    ts.isNewExpression(e) ||
    ts.isRegularExpressionLiteral(e)
  )
    return 'truthy'
  if (ts.isTemplateExpression(e))
    return e.head.text || e.templateSpans.some((span) => span.literal.text) ? 'truthy' : undefined
  const type = declaredTypeOf(env, e)
  if (!type) return undefined
  const truth = truthOfType(env, type)
  // Without `strictNullChecks` a name of any type may hold `null` or `undefined`, so its type says only what is falsy.
  return truth === 'truthy' && !nullChecked(env) && !isLiteral(env, e) ? undefined : truth
}
/** A value written out as one: `true`, `false`, `null`, a number, a string, a bigint, and a number or bigint signed. */
const isLiteral = (env: GraphEnv, e: TS.Node): boolean => {
  const { ts } = env
  if (
    ts.isPrefixUnaryExpression(e) &&
    (e.operator === ts.SyntaxKind.MinusToken || e.operator === ts.SyntaxKind.PlusToken)
  )
    return ts.isNumericLiteral(e.operand) || ts.isBigIntLiteral(e.operand)
  return (
    ts.isNumericLiteral(e) ||
    ts.isStringLiteral(e) ||
    ts.isBigIntLiteral(e) ||
    ts.isNoSubstitutionTemplateLiteral(e) ||
    e.kind === ts.SyntaxKind.TrueKeyword ||
    e.kind === ts.SyntaxKind.FalseKeyword ||
    e.kind === ts.SyntaxKind.NullKeyword
  )
}

/** Whether evaluating a node calls what is typed `never`: on every run of it, on some, or on none. */
const neverIn = (env: GraphEnv, node: TS.Node): Never => {
  const { ts, checker } = env
  if (ts.isFunctionLike(node)) return NO
  const children = (each: TS.Node, cap: (child: TS.Node) => boolean = () => false): Never => {
    let found: Never = NO
    ts.forEachChild(each, (child) => {
      if (found === ALWAYS) return
      const inChild = neverIn(env, child)
      found = most(found, cap(child) ? atMostMaybe(inChild) : inChild)
    })
    return found
  }
  // A class's members are not run where it is written, though its heritage, computed names and static parts are.
  if (ts.isClassLike(node)) return atMostMaybe(children(node))
  if (ts.isConditionalExpression(node)) {
    const condition = neverIn(env, node.condition)
    if (condition === ALWAYS) return ALWAYS
    const truth = truthOf(env, node.condition)
    const whenTrue = neverIn(env, node.whenTrue)
    const whenFalse = neverIn(env, node.whenFalse)
    const taken =
      truth === 'truthy'
        ? whenTrue
        : truth === 'falsy'
          ? whenFalse
          : whenTrue === ALWAYS && whenFalse === ALWAYS
            ? ALWAYS
            : atMostMaybe(most(whenTrue, whenFalse))
    return most(condition, taken)
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind
    const left = neverIn(env, node.left)
    const right = neverIn(env, node.right)
    if (
      op === ts.SyntaxKind.AmpersandAmpersandToken ||
      op === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.BarBarEqualsToken ||
      op === ts.SyntaxKind.QuestionQuestionToken ||
      op === ts.SyntaxKind.QuestionQuestionEqualsToken
    ) {
      if (left === ALWAYS) return ALWAYS
      const truth = truthOf(env, node.left)
      const and = op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.AmpersandAmpersandEqualsToken
      const or = op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.BarBarEqualsToken
      const runs = (and && truth === 'truthy') || (or && truth === 'falsy')
      const skipped = (and && truth === 'falsy') || (or && truth === 'truthy')
      return most(left, skipped ? NO : runs ? right : atMostMaybe(right))
    }
    // What a pattern assigns to is given a default only where what it takes is `undefined`.
    if (
      op === ts.SyntaxKind.EqualsToken &&
      (ts.isObjectLiteralExpression(node.left) || ts.isArrayLiteralExpression(node.left))
    )
      return most(atMostMaybe(left), right)
    return most(left, right)
  }
  if (ts.isBindingElement(node) || ts.isShorthandPropertyAssignment(node))
    return children(
      node,
      (child) => child === (ts.isBindingElement(node) ? node.initializer : node.objectAssignmentInitializer),
    )
  // Past a `?.`, what is given and read is evaluated only where what is before it is neither `null` nor `undefined`.
  if (
    ts.isOptionalChain(node) &&
    (ts.isCallExpression(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
  ) {
    const found = children(node, (child) => child !== node.expression)
    if (ts.isCallExpression(node) && checker.getTypeAtLocation(node).flags & ts.TypeFlags.Never)
      return most(found, MAYBE)
    return found
  }
  const found = children(node)
  if (ts.isCallExpression(node) && checker.getTypeAtLocation(node).flags & ts.TypeFlags.Never) return ALWAYS
  return found
}

/** Whether a statement certainly cannot throw: one that evaluates only what is written out and does not call. */
const cannotThrow = (env: GraphEnv, node: TS.Node | undefined): boolean => {
  const { ts } = env
  if (!node) return true
  if (ts.isBlock(node)) return node.statements.every((each) => cannotThrow(env, each))
  if (
    ts.isEmptyStatement(node) ||
    ts.isBreakStatement(node) ||
    ts.isContinueStatement(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isInterfaceDeclaration(node)
  )
    return true
  if (ts.isReturnStatement(node) || ts.isExpressionStatement(node)) return cannotThrow(env, node.expression)
  if (ts.isVariableStatement(node))
    return node.declarationList.declarations.every(
      (each) =>
        ts.isIdentifier(each.name) &&
        // `using` and `await using` both set `Using`; `const` sets only `Const`, which `AwaitUsing` also includes.
        !(node.declarationList.flags & ts.NodeFlags.Using) &&
        cannotThrow(env, each.initializer),
    )
  if (ts.isIfStatement(node))
    return (
      cannotThrow(env, node.expression) && cannotThrow(env, node.thenStatement) && cannotThrow(env, node.elseStatement)
    )
  if (ts.isWhileStatement(node) || ts.isDoStatement(node))
    return cannotThrow(env, node.expression) && cannotThrow(env, node.statement)
  if (ts.isForStatement(node))
    return (
      (!node.initializer || (!ts.isVariableDeclarationList(node.initializer) && cannotThrow(env, node.initializer))) &&
      cannotThrow(env, node.condition) &&
      cannotThrow(env, node.incrementor) &&
      cannotThrow(env, node.statement)
    )
  if (ts.isLabeledStatement(node)) return cannotThrow(env, node.statement)
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isVoidExpression(node)
  )
    return cannotThrow(env, node.expression)
  if (
    isLiteral(env, node) ||
    ts.isRegularExpressionLiteral(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node)
  )
    return true
  if (ts.isArrayLiteralExpression(node))
    return node.elements.every((each) => ts.isOmittedExpression(each) || cannotThrow(env, each))
  if (ts.isObjectLiteralExpression(node))
    return node.properties.every(
      (each) =>
        // A key computed from a value written out is that value made a string, which cannot throw.
        !(each.name && ts.isComputedPropertyName(each.name) && !isLiteral(env, each.name.expression)) &&
        (ts.isPropertyAssignment(each)
          ? cannotThrow(env, each.initializer)
          : ts.isMethodDeclaration(each) || ts.isGetAccessorDeclaration(each) || ts.isSetAccessorDeclaration(each)),
    )
  return false
}

/** The statement a `break` leaves, and the loop a `continue` goes on with. */
const targetOf = (env: GraphEnv, jump: TS.BreakOrContinueStatement): TS.Node | undefined => {
  const { ts } = env
  const isBreak = ts.isBreakStatement(jump)
  for (let at: TS.Node = jump.parent; !ts.isFunctionLike(at) && !ts.isSourceFile(at); at = at.parent) {
    if (jump.label) {
      if (ts.isLabeledStatement(at) && at.label.text === jump.label.text) {
        if (isBreak) return at
        let loop: TS.Statement = at.statement
        while (ts.isLabeledStatement(loop)) loop = loop.statement
        return loop
      }
    } else if (ts.isIterationStatement(at, false) || (isBreak && ts.isSwitchStatement(at))) return at
  }
  return undefined
}

/** A literal a `switch` or a `case` is, as its type says: how two of them are told equal. */
const literalKey = (env: GraphEnv, e: TS.Expression): string | undefined => {
  const { ts, checker } = env
  const type = declaredTypeOf(env, ts.isParenthesizedExpression(e) ? e.expression : e)
  if (!type || type.isUnion()) return undefined
  if (type.flags & ts.TypeFlags.StringLiteral) return `s${(type as TS.StringLiteralType).value}`
  if (type.flags & ts.TypeFlags.NumberLiteral) return `n${(type as TS.NumberLiteralType).value}`
  if (type.flags & ts.TypeFlags.BigIntLiteral) {
    const { negative, base10Value } = (type as TS.BigIntLiteralType).value
    return `b${negative && base10Value !== '0' ? '-' : ''}${base10Value}`
  }
  if (type.flags & ts.TypeFlags.BooleanLiteral) return checker.typeToString(type)
  if (type.flags & ts.TypeFlags.Null) return 'null'
  if (type.flags & ts.TypeFlags.Undefined) return 'undefined'
  return undefined
}

/** How a run of a function's body can end, recording each statement in it no run reaches. */
const readBody = (env: GraphEnv, body: TS.Block, unreached: WeakSet<TS.Node>): BodyFlow | undefined => {
  const { ts } = env
  const without = (from: ReadonlySet<TS.Node>, node: TS.Node): ReadonlySet<TS.Node> => {
    if (!from.has(node)) return from
    const kept = new Set(from)
    kept.delete(node)
    return kept
  }
  const both = (a: ReadonlySet<TS.Node>, b: ReadonlySet<TS.Node>): ReadonlySet<TS.Node> =>
    a.size ? (b.size ? new Set([...a, ...b]) : a) : b
  const join = (a: Run, b: Run): Run => ({
    returns: [...a.returns, ...b.returns],
    falls: a.falls || b.falls,
    breaks: both(a.breaks, b.breaks),
    continues: both(a.continues, b.continues),
  })
  /** A statement no run reaches; a function declared there is still called where it is named, so it is read. */
  const skip = (statement: TS.Node | undefined): void => {
    if (statement && !ts.isFunctionDeclaration(statement)) unreached.add(statement)
  }
  const seq = (statements: readonly TS.Statement[]): Run | undefined => {
    let run: Run = FALLS
    for (const [i, statement] of statements.entries()) {
      if (!run.falls) {
        for (const after of statements.slice(i)) skip(after)
        break
      }
      const each = step(statement)
      if (!each) return undefined
      run = { ...join({ ...run, falls: false }, each), falls: each.falls }
    }
    return run
  }
  /** A loop's run, given how its body runs: it ends by a `break`, or where `exits` says its condition may end it. */
  const loop = (statement: TS.IterationStatement, body: Run, exits: boolean): Run => ({
    returns: body.returns,
    falls: exits || body.breaks.has(statement),
    breaks: without(body.breaks, statement),
    continues: without(body.continues, statement),
  })
  const step = (statement: TS.Statement): Run | undefined => {
    if (ts.isReturnStatement(statement))
      return statement.expression && neverIn(env, statement.expression) === ALWAYS
        ? NOTHING
        : { ...NOTHING, returns: [statement] }
    if (ts.isThrowStatement(statement)) return NOTHING
    if (ts.isBreakStatement(statement) || ts.isContinueStatement(statement)) {
      const target = targetOf(env, statement)
      if (!target) return undefined
      return ts.isBreakStatement(statement)
        ? { ...NOTHING, breaks: new Set([target]) }
        : { ...NOTHING, continues: new Set([target]) }
    }
    if (ts.isExpressionStatement(statement) || ts.isVariableStatement(statement))
      return neverIn(env, statement) === ALWAYS ? NOTHING : FALLS
    if (ts.isBlock(statement)) return seq(statement.statements)
    if (ts.isLabeledStatement(statement)) {
      const inner = step(statement.statement)
      return (
        inner && {
          ...inner,
          falls: inner.falls || inner.breaks.has(statement),
          breaks: without(inner.breaks, statement),
        }
      )
    }
    if (ts.isIfStatement(statement)) {
      if (neverIn(env, statement.expression) === ALWAYS) {
        skip(statement.thenStatement)
        skip(statement.elseStatement)
        return NOTHING
      }
      const truth = truthOf(env, statement.expression)
      if (truth === 'falsy') skip(statement.thenStatement)
      if (truth === 'truthy') skip(statement.elseStatement)
      const then = truth === 'falsy' ? NOTHING : step(statement.thenStatement)
      const otherwise = truth === 'truthy' ? NOTHING : statement.elseStatement ? step(statement.elseStatement) : FALLS
      return then && otherwise ? join(then, otherwise) : undefined
    }
    if (ts.isWhileStatement(statement)) {
      if (neverIn(env, statement.expression) === ALWAYS) {
        skip(statement.statement)
        return NOTHING
      }
      const truth = truthOf(env, statement.expression)
      if (truth === 'falsy') {
        skip(statement.statement)
        return FALLS
      }
      const body = step(statement.statement)
      return body && loop(statement, body, truth !== 'truthy')
    }
    if (ts.isDoStatement(statement)) {
      const body = step(statement.statement)
      if (!body) return undefined
      // Its condition is evaluated only where its body ends at its end or goes on with it.
      const again = body.falls || body.continues.has(statement)
      const exits =
        again && neverIn(env, statement.expression) !== ALWAYS && truthOf(env, statement.expression) !== 'truthy'
      return loop(statement, body, exits)
    }
    if (ts.isForStatement(statement)) {
      const { initializer, condition } = statement
      if ((initializer && neverIn(env, initializer) === ALWAYS) || (condition && neverIn(env, condition) === ALWAYS)) {
        skip(statement.statement)
        return NOTHING
      }
      const truth = condition ? truthOf(env, condition) : 'truthy'
      if (truth === 'falsy') {
        skip(statement.statement)
        return FALLS
      }
      const body = step(statement.statement)
      return body && loop(statement, body, truth !== 'truthy')
    }
    if (ts.isForInStatement(statement) || ts.isForOfStatement(statement)) {
      if (neverIn(env, statement.expression) === ALWAYS) {
        skip(statement.statement)
        return NOTHING
      }
      const over = ts.isParenthesizedExpression(statement.expression)
        ? statement.expression.expression
        : statement.expression
      if (
        (ts.isArrayLiteralExpression(over) && !over.elements.length) ||
        (ts.isForInStatement(statement) && ts.isObjectLiteralExpression(over) && !over.properties.length)
      ) {
        skip(statement.statement)
        return FALLS
      }
      // It may go round no times.
      const body = step(statement.statement)
      return body && loop(statement, body, true)
    }
    if (ts.isSwitchStatement(statement)) {
      const clauses = statement.caseBlock.clauses
      // Where what is switched on is one literal, a case is entered only where it is that one. Labels are compared in
      // order until one matches, so that holds where every label before the one that matches, or every label where none
      // does, is one literal too.
      const on = literalKey(env, statement.expression)
      const labels = clauses.map((clause) => (ts.isCaseClause(clause) ? literalKey(env, clause.expression) : 'default'))
      const match = on === undefined ? -1 : labels.indexOf(on)
      const decided =
        on !== undefined && !labels.slice(0, match < 0 ? undefined : match).includes(undefined) ? labels : undefined
      const matched = decided?.some((key) => key === on) ?? false
      // What is switched on is worked out, and then each label in order until one matches: the first always, and where
      // the switch is decided, each up to the one that matches, or all where none does. Where one of those never ends,
      // no case is entered.
      const first = clauses.findIndex((clause) => ts.isCaseClause(clause))
      const evaluated = clauses.filter(
        (clause, i): clause is TS.CaseClause =>
          ts.isCaseClause(clause) && (i === first || (decided !== undefined && (match < 0 || i <= match))),
      )
      if (
        neverIn(env, statement.expression) === ALWAYS ||
        evaluated.some((clause) => neverIn(env, clause.expression) === ALWAYS)
      ) {
        for (const clause of clauses) for (const each of clause.statements) skip(each)
        return NOTHING
      }
      // The first `case` whose value is what is switched on takes it, so one whose value an earlier `case` has is never
      // switched to, decided or not: it is entered only by falling into it.
      const repeated = labels.map(
        (label, i) => label !== undefined && label !== 'default' && labels.slice(0, i).includes(label),
      )
      let run: Run = { ...NOTHING, falls: !clauses.some((clause) => ts.isDefaultClause(clause)) && !matched }
      let entered = false
      for (const [i, clause] of clauses.entries()) {
        const direct = !repeated[i] && (!decided || decided[i] === on || (decided[i] === 'default' && !matched))
        if (!direct && !entered) {
          for (const each of clause.statements) skip(each)
          continue
        }
        const each = seq(clause.statements)
        if (!each) return undefined
        entered = each.falls
        run = { ...join(run, { ...each, falls: false }), falls: run.falls }
        if (i === clauses.length - 1 && each.falls) run = { ...run, falls: true }
      }
      return { ...run, falls: run.falls || run.breaks.has(statement), breaks: without(run.breaks, statement) }
    }
    if (ts.isTryStatement(statement)) {
      const tried = seq(statement.tryBlock.statements)
      if (!tried) return undefined
      const catches = Boolean(statement.catchClause) && !cannotThrow(env, statement.tryBlock)
      if (statement.catchClause && !catches) skip(statement.catchClause.block)
      const caught = catches ? seq(statement.catchClause!.block.statements) : NOTHING
      if (!caught) return undefined
      const body = join(tried, caught)
      if (!statement.finallyBlock) return body
      // A `finally` runs where what is before it ends in any way, by throwing included. A `catch` is reached only where
      // the `try` may throw, so whether the `catch` may is already counted.
      const reached =
        body.falls ||
        body.returns.length > 0 ||
        body.breaks.size > 0 ||
        body.continues.size > 0 ||
        !cannotThrow(env, statement.tryBlock)
      if (!reached) {
        skip(statement.finallyBlock)
        return body
      }
      const last = seq(statement.finallyBlock.statements)
      if (!last) return undefined
      // A `finally` that does not end at its end ends the statement its way, whatever the `try` or the `catch` did.
      if (!last.falls) return last
      return {
        returns: [...body.returns, ...last.returns],
        falls: body.falls,
        breaks: both(body.breaks, last.breaks),
        continues: both(body.continues, last.continues),
      }
    }
    if (
      ts.isEmptyStatement(statement) ||
      ts.isDebuggerStatement(statement) ||
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isEnumDeclaration(statement)
    )
      return FALLS
    return undefined
  }
  const run = seq(body.statements)
  return run && { returns: run.returns, falls: run.falls }
}

/**
 * How a run of a function can end (`Ends`): an arrow whose body is its value returns it, unless evaluating it calls
 * what is typed `never` on every run. Undefined where how it ends is not settled as written: a statement of a kind
 * not read here, and a `break` or `continue` whose target is outside it.
 */
export const endsOf = (env: GraphEnv, fn: TS.SignatureDeclaration): Ends | undefined => {
  const memo = memoOf(env)
  const known = memo.fns.get(fn)
  if (known) return known.ends
  const body = (fn as TS.FunctionLikeDeclaration).body
  let ends: Ends | undefined
  if (!body) ends = { values: [], bare: false, falls: true }
  else if (!env.ts.isBlock(body))
    ends =
      neverIn(env, body) === ALWAYS
        ? { values: [], bare: false, falls: false }
        : { values: [body], bare: false, falls: false }
  else {
    const flow = readBody(env, body, memo.unreached)
    ends = flow && {
      values: flow.returns.flatMap((each) => (each.expression ? [each.expression] : [])),
      bare: flow.returns.some((each) => !each.expression),
      falls: flow.falls,
    }
  }
  memo.fns.set(fn, { ends })
  return ends
}

/**
 * Whether no run of a function returns, where how it ends is settled as written (`endsOf`): every run throws, calls
 * what is typed `never` or never ends. An async function is not one, since what its body throws rejects the promise it
 * returns, and calling it throws nothing.
 */
export const neverReturns = (env: GraphEnv, fn: TS.SignatureDeclaration): boolean => {
  if (env.ts.getCombinedModifierFlags(fn) & env.ts.ModifierFlags.Async) return false
  const ends = endsOf(env, fn)
  return ends !== undefined && !ends.falls && !ends.bare && !ends.values.length
}

/**
 * Whether no run reaches a statement: one of a function whose body has been read (`endsOf`), which a reader that
 * walks into a function reads first.
 */
export const isUnreached = (env: GraphEnv, node: TS.Node): boolean => memoOf(env).unreached.has(node)
