// Static checker for `run()` unowned awaits and swallowed `Cancelled` rejections in `@apackdev/state/graph`.
import type * as TS from 'typescript'
import type { AnyEvent, Net, Scope } from '../types.ts'
import {
  bare,
  constOf,
  isInlineFn,
  isScopeBinding,
  isScopeReceiver,
  isUndefined,
  memberOf,
  members,
  namedFunction,
  resolveAlias,
  shown,
  type GraphEnv,
} from './types.ts'

/** The waits a state's work is given: each ends with its owner. */
const WAITS = new Set(['ask', 'sleep', 'outside'])

/**
 * Exhaustive classification of every `Scope` member: `true` for kernel-guarded actions/waits (ignored after state exit),
 * `false` for read-only properties/accessors (`data`, `snapshot`, `now`, `signal`, `rootSignal`, `read`, `child`). Adding a new member
 * to `Scope` fails `typecheck` until it is classified here.
 */
const SCOPE_SPEAKS: Record<keyof Scope<{}, '', AnyEvent, Net>, boolean> = {
  data: false,
  snapshot: false,
  now: false,
  signal: false,
  rootSignal: false,
  read: false,
  child: false,
  raise: true,
  tell: true,
  ask: true,
  broadcast: true,
  report: true,
  call: true,
  cancel: true,
  arm: true,
  disarm: true,
  reload: true,
  onExit: true,
  defer: true,
  sleep: true,
  outside: true,
}

const SCOPE_ACTIONS = new Set(
  Object.entries(SCOPE_SPEAKS)
    .filter(([, speaks]) => speaks)
    .map(([name]) => name),
)

const SIGNAL_ONLY = new Set(['signal'])
const ROOT_SIGNAL_ONLY = new Set(['rootSignal'])

/** Promise combinators that preserve rejection (`all`, `any`, `race`) or settle all (`allSettled`). */
const COMBINATORS = new Set(['all', 'allSettled', 'any', 'race'])

/** After this nothing of the work is done for a state that was left: it is left itself, or waits through its scope. */
const SAFE = Symbol('safe')
/** Leaves the immediately enclosing loop or switch without wrapping around (`break`). */
const BREAK = Symbol('break')
/** Stops scanning dead statements in the current block while still wrapping around the enclosing loop (`continue`). */
const CONTINUE = Symbol('continue')

type ControlToken = typeof SAFE | typeof BREAK | typeof CONTINUE
type Polarity = 'positive' | 'negative' | 'mixed' | undefined

/**
 * 3-valued control-flow outcome for a statement inside a rejection callback when cancellation arrives:
 * - `'throws'`: always exits by throwing (or returning `Promise.reject(...)`).
 * - `'returns'`: a reachable path can return normally, swallowing cancellation.
 * - `'falls'`: may fall through to the next statement without throwing or returning.
 */
type CancelOutcome = 'throws' | 'returns' | 'falls'

/**
 * 4-state algebraic classification of an awaited expression:
 * - `'owned'`: bound to the work's scope and rejects with `Cancelled` when the state leaves.
 * - `'any'`: `Promise.any` over owned waits — rejects with `AggregateError` (not `Cancelled`) when the state leaves.
 * - `'swallowed'`: bound to the work's scope, but a combinator (`Promise.allSettled`) or rejection handler (`.catch` /
 *   2-arg `.then`) can swallow cancellation and resolve normally.
 * - `'external'`: waits on something outside the scope (or empty combinator / unowned continuation).
 */
type WaitKind = 'owned' | 'any' | 'swallowed' | 'external'

export interface UnownedFinding {
  readonly message: string
  readonly node: TS.Node
}

const isControl = (value: TS.Node | ControlToken | undefined): value is ControlToken =>
  value === SAFE || value === BREAK || value === CONTINUE

const mayBeThenable = (env: GraphEnv, expr: TS.Node): boolean =>
  members(env.checker.getTypeAtLocation(expr)).some(
    (given) => Boolean(given.flags & env.ts.TypeFlags.Any) || Boolean(given.getProperty('then')),
  )

const isPromiseReject = (env: GraphEnv, written: TS.Node | undefined): boolean => {
  const { ts } = env
  if (!written) return false
  const expr = bare(ts, written)
  if (!expr || !ts.isCallExpression(expr)) return false
  const called = bare(ts, expr.expression)
  if (!called || !ts.isPropertyAccessExpression(called)) return false
  const recv = bare(ts, called.expression)
  return Boolean(recv && ts.isIdentifier(recv) && recv.text === 'Promise' && called.name.text === 'reject')
}

const resolveFn = (
  env: GraphEnv,
  written: TS.Node | undefined,
): TS.FunctionDeclaration | TS.ArrowFunction | TS.FunctionExpression | undefined => {
  const { ts, checker } = env
  const expr = bare(ts, written)
  if (!expr) return undefined
  if (isInlineFn(ts, expr)) return expr
  return ts.isIdentifier(expr) ? namedFunction(env, checker.getSymbolAtLocation(expr)) : undefined
}

const isAsyncFn = (env: GraphEnv, fn: TS.FunctionLikeDeclaration): boolean =>
  Boolean(
    env.ts.canHaveModifiers(fn) && env.ts.getModifiers(fn)?.some((m) => m.kind === env.ts.SyntaxKind.AsyncKeyword),
  )

/**
 * Whether what follows a wait waits for nothing itself: nothing, or a function whose every way of being called gives
 * no promise, written out or named. One typed `any`, or that may give a promise, may wait for anything.
 */
const atOnce = (env: GraphEnv, written: TS.Node): boolean => {
  const { ts, checker } = env
  const unwrapped = bare(ts, written)
  if (unwrapped && isUndefined(env, unwrapped)) return true
  const signatures = members(checker.getTypeAtLocation(written)).flatMap((each) => each.getCallSignatures())
  return (
    signatures.length > 0 &&
    signatures.every((signature) =>
      members(checker.getReturnTypeOfSignature(signature)).every(
        (given) => !(given.flags & ts.TypeFlags.Any) && !given.getProperty('then'),
      ),
    )
  )
}

/** Whether a name is the scope's own member, or one taken off it: what it does for a state that was left is nothing. */
const ofScope = (env: GraphEnv, callee: TS.Node): boolean => {
  const { ts, checker } = env
  const named = bare(ts, callee)
  if (!named) return false
  if (ts.isPropertyAccessExpression(named)) return isScopeReceiver(env, named.expression)
  return ts.isIdentifier(named) && isScopeBinding(env, checker.getSymbolAtLocation(named)?.valueDeclaration)
}

const isNullishLiteral = (env: GraphEnv, expr: TS.Node | undefined): boolean =>
  Boolean(expr && (isUndefined(env, expr) || expr.kind === env.ts.SyntaxKind.NullKeyword))

/** Whether a block is left by every way through it: it ends in a `throw` or a `return`, or in an `if` both of whose sides do. */
const leaves = (ts: GraphEnv['ts'], statement: TS.Statement | undefined): boolean => {
  if (!statement) return false
  if (ts.isThrowStatement(statement) || ts.isReturnStatement(statement)) return true
  if (ts.isBlock(statement)) return leaves(ts, statement.statements.at(-1))
  return ts.isIfStatement(statement) && leaves(ts, statement.thenStatement) && leaves(ts, statement.elseStatement)
}

/**
 * Whether what is handed this says what it says through the scope: the scope itself, or one of its kernel-guarded
 * action/wait members (excluding read-only members like `signal`, `rootSignal`, `data`, `now`, `snapshot`, `read`, `child`).
 */
const speaksThrough = (env: GraphEnv, given: TS.Node): boolean => {
  const unwrapped = bare(env.ts, given)
  return isScopeReceiver(env, given) || Boolean(unwrapped && memberOf(env, unwrapped, SCOPE_ACTIONS))
}

const isSignalExpr = (env: GraphEnv, expr: TS.Node): boolean => {
  const e = bare(env.ts, expr)
  return Boolean(
    e &&
    !memberOf(env, e, ROOT_SIGNAL_ONLY) &&
    (memberOf(env, e, SIGNAL_ONLY) === 'signal' || env.checker.getTypeAtLocation(e).symbol?.name === 'AbortSignal'),
  )
}

const isSignalAborted = (env: GraphEnv, expr: TS.Node): boolean => {
  const e = bare(env.ts, expr)
  return Boolean(
    e && env.ts.isPropertyAccessExpression(e) && e.name.text === 'aborted' && isSignalExpr(env, e.expression),
  )
}

const isThrowIfAborted = (env: GraphEnv, expr: TS.Node): boolean => {
  const { ts } = env
  const e = bare(ts, expr)
  if (!e || !ts.isCallExpression(e)) return false
  const callee = bare(ts, e.expression)
  return Boolean(
    callee &&
    ts.isPropertyAccessExpression(callee) &&
    callee.name.text === 'throwIfAborted' &&
    isSignalExpr(env, callee.expression),
  )
}

const isCancelledClass = (env: GraphEnv, expr: TS.Node): boolean => {
  const e = bare(env.ts, expr)
  return Boolean(e && resolveAlias(env, env.checker.getSymbolAtLocation(e))?.name === 'Cancelled')
}

const cancelledLeaf =
  (env: GraphEnv, errSym: TS.Symbol | undefined) =>
  (node: TS.Node): boolean => {
    const { ts, checker } = env
    if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.InstanceOfKeyword) return false
    if (!isCancelledClass(env, node.right)) return false
    if (!errSym) return true
    const lhs = bare(ts, node.left)
    return Boolean(lhs && checker.getSymbolAtLocation(lhs) === errSym)
  }

const polarityOf = (ts: GraphEnv['ts'], expr: TS.Node, leaf: (node: TS.Node) => boolean): Polarity => {
  const e = bare(ts, expr)
  if (!e) return undefined
  if (leaf(e)) return 'positive'
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) {
    const inner = polarityOf(ts, e.operand, leaf)
    return inner === 'positive' ? 'negative' : inner === 'negative' ? 'positive' : inner
  }
  if (ts.isBinaryExpression(e)) {
    if (e.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      const l = polarityOf(ts, e.left, leaf)
      const r = polarityOf(ts, e.right, leaf)
      if ((l === 'positive' || r === 'positive') && l !== 'negative' && r !== 'negative') return 'positive'
      if (l === 'negative' && r === 'negative') return 'negative'
      return l || r ? 'mixed' : undefined
    }
    if (e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      const l = polarityOf(ts, e.left, leaf)
      const r = polarityOf(ts, e.right, leaf)
      if ((l === 'negative' || r === 'negative') && l !== 'positive' && r !== 'positive') return 'negative'
      if (l === 'positive' && r === 'positive') return 'positive'
      return l || r ? 'mixed' : undefined
    }
  }
  return undefined
}

const cancelOutcome = (
  env: GraphEnv,
  stmt: TS.Statement | undefined,
  errSym: TS.Symbol | undefined,
  acceptCancelled: boolean,
): CancelOutcome => {
  const { ts } = env
  if (!stmt) return 'falls'
  if (ts.isThrowStatement(stmt)) return 'throws'
  if (ts.isReturnStatement(stmt)) return isPromiseReject(env, stmt.expression) ? 'throws' : 'returns'
  if (ts.isExpressionStatement(stmt)) return isThrowIfAborted(env, stmt.expression) ? 'throws' : 'falls'
  if (ts.isBlock(stmt)) {
    for (const s of stmt.statements) {
      const out = cancelOutcome(env, s, errSym, acceptCancelled)
      if (out !== 'falls') return out
    }
    return 'falls'
  }
  if (ts.isIfStatement(stmt)) {
    const aborted = polarityOf(ts, stmt.expression, (n) => isSignalAborted(env, n))
    if (aborted === 'positive') return cancelOutcome(env, stmt.thenStatement, errSym, acceptCancelled)
    if (aborted === 'negative')
      return stmt.elseStatement ? cancelOutcome(env, stmt.elseStatement, errSym, acceptCancelled) : 'falls'
    if (acceptCancelled && errSym !== undefined) {
      const cancelled = polarityOf(ts, stmt.expression, cancelledLeaf(env, errSym))
      if (cancelled === 'positive') return cancelOutcome(env, stmt.thenStatement, errSym, acceptCancelled)
      if (cancelled === 'negative')
        return stmt.elseStatement ? cancelOutcome(env, stmt.elseStatement, errSym, acceptCancelled) : 'falls'
    }
    const thenOut = cancelOutcome(env, stmt.thenStatement, errSym, acceptCancelled)
    const elseOut = stmt.elseStatement ? cancelOutcome(env, stmt.elseStatement, errSym, acceptCancelled) : 'falls'
    if (thenOut === 'throws' && elseOut === 'throws') return 'throws'
    if (thenOut === 'returns' || elseOut === 'returns') return 'returns'
    return 'falls'
  }
  if (ts.isSwitchStatement(stmt)) {
    let hasDefault = false
    let allThrow = true
    for (const clause of stmt.caseBlock.clauses) {
      if (ts.isDefaultClause(clause)) hasDefault = true
      let clauseOut: CancelOutcome = 'falls'
      for (const s of clause.statements) {
        const out = cancelOutcome(env, s, errSym, acceptCancelled)
        if (out !== 'falls') {
          clauseOut = out
          break
        }
      }
      if (clauseOut === 'returns') return 'returns'
      if (clause.statements.length > 0 && clauseOut !== 'throws') allThrow = false
    }
    return hasDefault && allThrow ? 'throws' : 'falls'
  }
  if (ts.isTryStatement(stmt)) {
    if (stmt.finallyBlock) {
      const fin = cancelOutcome(env, stmt.finallyBlock, errSym, acceptCancelled)
      if (fin !== 'falls') return fin
    }
    const tried = cancelOutcome(env, stmt.tryBlock, errSym, acceptCancelled)
    if (!stmt.catchClause) return tried
    const caught = cancelOutcome(env, stmt.catchClause.block, errSym, acceptCancelled)
    if (tried === 'throws') return caught
    if (tried === 'returns' || caught === 'returns') return 'returns'
    return 'falls'
  }
  if (ts.isIterationStatement(stmt, false)) {
    const body = cancelOutcome(env, stmt.statement, errSym, acceptCancelled)
    if (body === 'returns') return 'returns'
    return ts.isDoStatement(stmt) && body === 'throws' ? 'throws' : 'falls'
  }
  return 'falls'
}

/**
 * Whether a `.catch(handler)` / `.then(ok, handler)` rejection callback always rethrows (or returns
 * `Promise.reject(...)`) on every path reachable when the state has exited.
 */
const rethrowsOnCancel = (env: GraphEnv, written: TS.Node, acceptCancelled: boolean): boolean => {
  const { ts, checker } = env
  const handlerFn = resolveFn(env, written)
  if (!handlerFn?.body || isAsyncFn(env, handlerFn)) return false
  if (!ts.isBlock(handlerFn.body)) return isPromiseReject(env, handlerFn.body)
  const param = handlerFn.parameters[0]?.name
  const errSym = param && ts.isIdentifier(param) ? checker.getSymbolAtLocation(param) : undefined
  return cancelOutcome(env, handlerFn.body, errSym, acceptCancelled) === 'throws'
}

const combineKinds = (kinds: readonly WaitKind[]): WaitKind =>
  kinds.includes('external')
    ? 'external'
    : kinds.includes('swallowed')
      ? 'swallowed'
      : kinds.includes('any')
        ? 'any'
        : 'owned'

const callbackWaitKind = (env: GraphEnv, written: TS.Node | undefined, seen: Set<TS.Node>): WaitKind => {
  const { ts } = env
  if (!written || isNullishLiteral(env, bare(ts, written)) || atOnce(env, written)) return 'owned'
  const handlerFn = resolveFn(env, written)
  if (!handlerFn?.body || isAsyncFn(env, handlerFn) || seen.has(handlerFn)) return 'external'
  const next = new Set(seen)
  next.add(handlerFn)
  const returns: Array<TS.Expression | undefined> = []
  if (!ts.isBlock(handlerFn.body)) {
    returns.push(handlerFn.body)
  } else {
    const collect = (node: TS.Node): void => {
      if (ts.isFunctionLike(node)) return
      if (ts.isReturnStatement(node)) {
        returns.push(node.expression)
        return
      }
      ts.forEachChild(node, collect)
    }
    collect(handlerFn.body)
  }
  if (returns.length === 0) return 'owned'
  const kinds: WaitKind[] = []
  for (const ret of returns) {
    if (!ret || isPromiseReject(env, ret) || !mayBeThenable(env, ret)) kinds.push('owned')
    else kinds.push(classifyWait(env, ret, next))
  }
  return combineKinds(kinds)
}

const classifyWait = (env: GraphEnv, written: TS.Node, seen = new Set<TS.Node>()): WaitKind => {
  const { ts } = env
  const expr = bare(ts, written)
  if (!expr) return 'external'
  if (ts.isConditionalExpression(expr))
    return combineKinds([classifyWait(env, expr.whenTrue, seen), classifyWait(env, expr.whenFalse, seen)])
  if (ts.isIdentifier(expr)) {
    const decl = constOf(env, expr)
    if (!decl?.initializer || seen.has(decl)) return 'external'
    const next = new Set(seen)
    next.add(decl)
    return classifyWait(env, decl.initializer, next)
  }
  if (!ts.isCallExpression(expr)) return 'external'
  const callee = bare(ts, expr.expression)
  if (callee && memberOf(env, callee, WAITS)) return 'owned'
  // What is handed the scope, or one of its waits, waits through it: what it does with them is not read here.
  if (
    expr.arguments.some((given) => {
      const unwrapped = bare(ts, given)
      return isScopeReceiver(env, given) || Boolean(unwrapped && memberOf(env, unwrapped, WAITS))
    })
  )
    return 'owned'
  if (!callee || !ts.isPropertyAccessExpression(callee)) return 'external'
  const of = bare(ts, callee.expression)
  if (!of) return 'external'
  if (ts.isIdentifier(of) && of.text === 'Promise' && COMBINATORS.has(callee.name.text)) {
    const list = expr.arguments[0] && bare(ts, expr.arguments[0])
    if (!list || !ts.isArrayLiteralExpression(list) || list.elements.length === 0) return 'external'
    const kinds: WaitKind[] = []
    for (const one of list.elements) {
      if (ts.isSpreadElement(one)) return 'external'
      kinds.push(classifyWait(env, one, seen))
    }
    if (kinds.includes('external')) return 'external'
    if (callee.name.text === 'allSettled') return 'swallowed'
    if (kinds.includes('swallowed')) return 'swallowed'
    if (callee.name.text === 'any') return 'any'
    return kinds.includes('any') ? 'any' : 'owned'
  }
  if (callee.name.text === 'finally') {
    const base = classifyWait(env, of, seen)
    if (base === 'external') return 'external'
    return combineKinds([base, callbackWaitKind(env, expr.arguments[0], seen)])
  }
  if (callee.name.text === 'then' || callee.name.text === 'catch') {
    const base = classifyWait(env, of, seen)
    if (base === 'external') return 'external'
    const ok = callee.name.text === 'then' ? expr.arguments[0] : undefined
    const rej =
      callee.name.text === 'catch' ? expr.arguments[0] : expr.arguments.length > 1 ? expr.arguments[1] : undefined
    const kinds: WaitKind[] = [base]
    if (ok && !isNullishLiteral(env, bare(ts, ok))) kinds.push(callbackWaitKind(env, ok, seen))
    if (rej && !isNullishLiteral(env, bare(ts, rej))) {
      if (base === 'swallowed' || !rethrowsOnCancel(env, rej, base === 'owned')) kinds.push('swallowed')
      kinds.push(callbackWaitKind(env, rej, seen))
    }
    return combineKinds(kinds)
  }
  return 'external'
}

const endsWithScope = (kind: WaitKind): boolean => kind === 'owned' || kind === 'any'

/**
 * What a state's work, written out, does that the kernel cannot take back after a wait that is not its scope's to
 * end. An `await` of anything but a wait of its scope goes on when what it waited for ends, whether or not the
 * state was left, and what the work says through its scope then does nothing. What it does for its effect is
 * done: a call whose value is dropped, or something outside it written to. That is said, with the first such thing,
 * unless the work first waits through its scope, is left by an `if` that asks whether it was `aborted` or by
 * `throwIfAborted()`, or ends. What is done inside an `if` that asks is done knowing, and is not said; nor is
 * what is handed something of the scope's, which does what it does through it.
 * What it does in a `finally` is what it does as it ends and is not said, and a function inside it has its own.
 */
export const waitsOf = (
  env: GraphEnv,
  fn: TS.FunctionLikeDeclaration,
  who: string,
  unowned: UnownedFinding[],
): void => {
  const { ts, checker } = env
  const inside = (node: TS.Node): boolean =>
    node.getSourceFile() === fn.getSourceFile() && node.pos >= fn.pos && node.end <= fn.end

  /** Whether a wait of the scope's own may be awaited somewhere in this, and whether any is a `Promise.any` (rejecting with `AggregateError`, not `Cancelled`). */
  const mayWaitKind = (node: TS.Node): 'any' | 'owned' | undefined => {
    if (ts.isFunctionLike(node)) return undefined
    let found: 'any' | 'owned' | undefined
    if (ts.isAwaitExpression(node)) {
      const kind = classifyWait(env, node.expression)
      if (kind === 'any') return 'any'
      if (kind === 'owned') found = 'owned'
    }
    ts.forEachChild(node, (child) => {
      const inner = mayWaitKind(child)
      if (inner === 'any') found = 'any'
      else if (inner === 'owned' && found === undefined) found = 'owned'
    })
    return found
  }

  /** Whether this unconditionally awaits a wait of the scope's own (does not treat short-circuited branches as unconditional). */
  const mustWaitOwn = (node: TS.Node): boolean => {
    if (ts.isFunctionLike(node)) return false
    if (ts.isAwaitExpression(node))
      return endsWithScope(classifyWait(env, node.expression)) || mustWaitOwn(node.expression)
    if (ts.isConditionalExpression(node))
      return mustWaitOwn(node.condition) || (mustWaitOwn(node.whenTrue) && mustWaitOwn(node.whenFalse))
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken)
    )
      return mustWaitOwn(node.left)
    if (ts.isIfStatement(node))
      return (
        mustWaitOwn(node.expression) ||
        (mustWaitOwn(node.thenStatement) && Boolean(node.elseStatement && mustWaitOwn(node.elseStatement)))
      )
    if (ts.isIterationStatement(node, false)) {
      if (ts.isDoStatement(node)) return mustWaitOwn(node.statement)
      const iterExpr =
        ts.isWhileStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)
          ? node.expression
          : undefined
      return Boolean(iterExpr && mustWaitOwn(iterExpr))
    }
    if (ts.isSwitchStatement(node)) return mustWaitOwn(node.expression)
    return Boolean(ts.forEachChild(node, (child) => mustWaitOwn(child) || undefined))
  }

  const isLocalTarget = (target: TS.Node): boolean => {
    let root = bare(ts, target)
    while (root && (ts.isPropertyAccessExpression(root) || ts.isElementAccessExpression(root)))
      root = bare(ts, root.expression)
    const declared = root && ts.isIdentifier(root) ? (checker.getSymbolAtLocation(root)?.declarations ?? []) : []
    return Boolean(declared.length && declared.every(inside))
  }

  /** What an expression written as a statement is done for, where that is something the kernel cannot take back. */
  const doneFor = (written: TS.Node): TS.Node | undefined => {
    let expr = bare(ts, written)
    while (expr && (ts.isVoidExpression(expr) || ts.isAwaitExpression(expr))) expr = bare(ts, expr.expression)
    if (!expr) return undefined
    // What is handed something of the scope's does what it does through the scope.
    if (ts.isCallExpression(expr) || ts.isNewExpression(expr))
      return ofScope(env, expr.expression) || expr.arguments?.some((a) => speaksThrough(env, a)) ? undefined : expr
    if (
      ts.isBinaryExpression(expr) &&
      expr.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      expr.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    )
      return isLocalTarget(expr.left) ? undefined : expr
    if (ts.isDeleteExpression(expr)) return isLocalTarget(expr.expression) ? undefined : expr
    if (
      (ts.isPrefixUnaryExpression(expr) || ts.isPostfixUnaryExpression(expr)) &&
      (expr.operator === ts.SyntaxKind.PlusPlusToken || expr.operator === ts.SyntaxKind.MinusMinusToken)
    )
      return isLocalTarget(expr.operand) ? undefined : expr
    return undefined
  }

  /** The first thing these statements do that cannot be taken back, `SAFE` where nothing after them can be, or neither. */
  const first = (statements: readonly TS.Statement[], catchSym?: TS.Symbol): TS.Node | ControlToken | undefined => {
    for (const statement of statements) {
      const found = within(statement, catchSym)
      if (found === BREAK) return BREAK
      if (found === CONTINUE) return undefined
      if (found !== undefined) return found
    }
    return undefined
  }

  const within = (statement: TS.Statement, catchSym?: TS.Symbol): TS.Node | ControlToken | undefined => {
    if (ts.isBlock(statement)) return first(statement.statements, catchSym)
    if (ts.isBreakStatement(statement)) return BREAK
    if (ts.isContinueStatement(statement)) return CONTINUE
    if (ts.isIfStatement(statement)) {
      if (mustWaitOwn(statement.expression)) return SAFE
      const aborted = polarityOf(ts, statement.expression, (n) => isSignalAborted(env, n))
      if (aborted === 'positive') return leaves(ts, statement.thenStatement) ? SAFE : undefined
      if (aborted === 'negative')
        return statement.elseStatement && leaves(ts, statement.elseStatement) ? SAFE : undefined
      if (aborted === 'mixed') return undefined
      if (catchSym !== undefined) {
        const cancelled = polarityOf(ts, statement.expression, cancelledLeaf(env, catchSym))
        if (cancelled === 'positive') return leaves(ts, statement.thenStatement) ? SAFE : undefined
        if (cancelled === 'negative')
          return statement.elseStatement && leaves(ts, statement.elseStatement) ? SAFE : undefined
      }
      const then = within(statement.thenStatement, catchSym)
      const otherwise = statement.elseStatement ? within(statement.elseStatement, catchSym) : undefined
      if (then !== undefined && !isControl(then)) return then
      if (otherwise !== undefined && !isControl(otherwise)) return otherwise
      return then === SAFE && otherwise === SAFE ? SAFE : undefined
    }
    if (ts.isSwitchStatement(statement)) {
      if (mustWaitOwn(statement.expression)) return SAFE
      let hasDefault = false
      let allSafe = true
      for (const clause of statement.caseBlock.clauses) {
        if (ts.isDefaultClause(clause)) hasDefault = true
        const found = first(clause.statements, catchSym)
        if (found !== undefined && !isControl(found)) return found
        if (clause.statements.length > 0 && found !== SAFE) allSafe = false
      }
      return hasDefault && allSafe ? SAFE : undefined
    }
    if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) return SAFE
    if (ts.isTryStatement(statement)) {
      const tried = within(statement.tryBlock, catchSym)
      if (tried !== undefined && !isControl(tried)) return tried
      const caught = statement.catchClause ? within(statement.catchClause.block, catchSym) : undefined
      if (caught !== undefined && !isControl(caught)) return caught
      return tried === SAFE && (!statement.catchClause || caught === SAFE) ? SAFE : undefined
    }
    if (ts.isIterationStatement(statement, false)) {
      if (mustWaitOwn(statement)) return SAFE
      const done = within(statement.statement, catchSym)
      return isControl(done) ? undefined : done
    }
    if (ts.isVariableStatement(statement)) {
      if (mustWaitOwn(statement)) return SAFE
      for (const decl of statement.declarationList.declarations) {
        if (!decl.initializer) continue
        const mut = doneFor(decl.initializer)
        if (mut && !ts.isCallExpression(mut) && !ts.isNewExpression(mut)) return mut
      }
      return undefined
    }
    if (mustWaitOwn(statement)) return SAFE
    if (!ts.isExpressionStatement(statement)) return undefined
    // `signal.throwIfAborted()` leaves the work, as an `if` that asks does.
    return isThrowIfAborted(env, statement.expression) ? SAFE : doneFor(statement.expression)
  }

  /** What the work goes on to do after a place in it, that cannot be taken back. */
  const goesOnTo = (from: TS.Node): TS.Node | undefined => {
    const awaitedExpr = ts.isAwaitExpression(from) ? bare(ts, from.expression) : bare(ts, from)
    let broke = false
    for (let node: TS.Node = from; node !== fn && node.parent; node = node.parent) {
      const parent = node.parent
      // Concise arrow body: `async () => note(await client.find('x'))`.
      if (parent === fn && fn.body && !ts.isBlock(fn.body) && node !== from) {
        const done = doneFor(fn.body)
        if (done && done !== awaitedExpr) return done
      }
      // What the wait is handed to is done after it.
      if (ts.isExpressionStatement(parent) && node !== from) {
        const done = doneFor(parent.expression)
        if (done && done !== awaitedExpr) return done
      }
      if (ts.isIfStatement(parent) && node === parent.expression) {
        const then = within(parent.thenStatement)
        if (then !== undefined && !isControl(then)) return then
        const otherwise = parent.elseStatement ? within(parent.elseStatement) : undefined
        if (otherwise !== undefined && !isControl(otherwise)) return otherwise
        if (then === SAFE && otherwise === SAFE) return undefined
      }
      if (ts.isSwitchStatement(parent) && node === parent.expression) {
        const found = within(parent)
        if (found === SAFE) return undefined
        if (found !== undefined && !isControl(found)) return found
      }
      if (ts.isTryStatement(parent) && node === parent.tryBlock && parent.catchClause) {
        const caught = within(parent.catchClause.block)
        if (caught !== undefined && !isControl(caught)) return caught
      }
      const list =
        ts.isBlock(parent) || ts.isCaseClause(parent) || ts.isDefaultClause(parent) ? parent.statements : undefined
      if (list && !broke) {
        const found = first(list.slice(list.indexOf(node as TS.Statement) + 1))
        if (found === SAFE) return undefined
        if (found === BREAK) broke = true
        else if (found !== undefined && !isControl(found)) return found
      }
      if (ts.isSwitchStatement(parent) && broke) {
        broke = false
        continue
      }
      // A loop body runs after its controlling expression, and comes round again to what is written before the wait unless broken out of.
      if (ts.isIterationStatement(parent, false)) {
        if (broke) {
          broke = false
          continue
        }
        const found = within(parent.statement)
        if (found !== undefined && !isControl(found)) return found
      }
      // What a `finally` does is done as the work ends.
      if (ts.isTryStatement(parent) && node === parent.finallyBlock) return undefined
    }
    return undefined
  }

  const visit = (node: TS.Node, ending: boolean): void => {
    if (ts.isFunctionLike(node)) return
    if (ts.isTryStatement(node)) {
      visit(node.tryBlock, ending)
      if (node.catchClause) {
        visit(node.catchClause, ending)
        // One that does not rethrow on cancellation and is not left by every way through it goes on past its own cancelling.
        const waited = mayWaitKind(node.tryBlock)
        if (waited && !leaves(ts, node.catchClause.block)) {
          // `Promise.any` rejects with `AggregateError`, not `Cancelled`, so `instanceof Cancelled` does not guard it.
          const catchSym =
            waited === 'owned' &&
            node.catchClause.variableDeclaration &&
            ts.isIdentifier(node.catchClause.variableDeclaration.name)
              ? checker.getSymbolAtLocation(node.catchClause.variableDeclaration.name)
              : undefined
          const caught = within(node.catchClause.block, catchSym)
          const done = caught === SAFE ? SAFE : caught !== undefined && !isControl(caught) ? caught : goesOnTo(node)
          if (done !== undefined && !isControl(done)) {
            unowned.push({
              message:
                waited === 'any'
                  ? `${who} catches what Promise.any over its scope ends with (AggregateError, not Cancelled), and goes on to ${shown(done)}: check signal.aborted or rethrow`
                  : `${who} catches what a wait of its scope ends with, Cancelled among it, and goes on to ${shown(done)}: rethrow a Cancelled`,
              node: node.catchClause,
            })
          }
        }
      }
      if (node.finallyBlock) visit(node.finallyBlock, true)
      return
    }
    if (ts.isForOfStatement(node) && node.awaitModifier && !ending) {
      const bodyDone = within(node.statement)
      const done = bodyDone !== undefined && !isControl(bodyDone) ? bodyDone : goesOnTo(node)
      if (done !== undefined && !isControl(done)) {
        unowned.push({
          message: `${who} awaits ${shown(node.expression)} outside its scope, and goes on to ${shown(done)}: wait for it with outside((signal) => ...)`,
          node,
        })
      }
    }
    if (ts.isAwaitExpression(node) && !ending) {
      const kind = classifyWait(env, node.expression)
      if (!endsWithScope(kind)) {
        const done = goesOnTo(node)
        if (done !== undefined) {
          unowned.push({
            message:
              kind === 'swallowed'
                ? `${who} catches what a wait of its scope ends with, Cancelled among it, and goes on to ${shown(done)}: rethrow a Cancelled`
                : `${who} awaits ${shown(node.expression)} outside its scope, and goes on to ${shown(done)}: wait for it with outside((signal) => ...)`,
            node,
          })
        }
      }
    }
    ts.forEachChild(node, (child) => {
      visit(child, ending)
    })
  }
  if (fn.body) visit(fn.body, false)
}
