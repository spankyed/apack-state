// Advisory architectural nudges for `@apackdev/state/graph`:
// 1. Pass-through child trampoline clusters (>= 3 pure `on` / `answers` handlers on one state forwarding to the same child slot).
// 2. Multi-call cancel lists (>= 3 distinct call names cancelled on one execution path of a handler).
import type * as TS from 'typescript'
import {
  isAnswered,
  isDeclName,
  isUndefined,
  memberOf,
  symbolOfExpr,
  unwrapConst,
  unwrapParens,
  where,
  writtenKey,
  type GraphEnv,
} from './types.ts'

export interface AdvisoryFinding {
  readonly message: string
  readonly node: TS.Node
}

interface ChildForward {
  readonly slot: string | undefined
  readonly call: TS.CallExpression
}

interface AskBinding {
  readonly forward: ChildForward
  readonly symbol: TS.Symbol
}

export const createNudgeCollector = (env: GraphEnv, library: TS.SourceFile | undefined) => {
  const { ts, checker } = env
  const NUDGE_THRESHOLD = 3
  const TELL_ONLY = new Set(['tell'])
  const ASK_ONLY = new Set(['ask'])
  const CANCEL_ONLY = new Set(['cancel'])
  const CHILD_ONLY = new Set(['child'])
  /** Scope state reads that show the parent is routing or enriching rather than purely forwarding. */
  const SCOPE_STATE = new Set(['data', 'snapshot', 'now', 'signal'])
  /** Scope operations other than the forwarded call (and `refuse` / `child`) that rule out a pure pass-through handler. */
  const EXTRA_SCOPE_OPS = new Set([
    'tell',
    'ask',
    'broadcast',
    'call',
    'cancel',
    'arm',
    'disarm',
    'raise',
    'read',
    'onExit',
    'defer',
    'sleep',
    'outside',
    'report',
    'progress',
  ])

  const childSlotOf = (target: TS.Expression): string | undefined => {
    const resolved = unwrapConst(env, target)
    if (!ts.isCallExpression(resolved) || !resolved.arguments.length) return undefined
    const callee = unwrapParens(ts, resolved.expression)!
    if (!memberOf(env, callee, CHILD_ONLY)) return undefined
    return writtenKey(env, resolved.arguments[0]!)
  }

  /** Strips a leading `const target = child(...)` statement so `tell(target, ...)` and `ask(target, ...)` match. */
  const stripChildBinding = (stmts: readonly TS.Statement[]): readonly TS.Statement[] => {
    const first = stmts[0]
    if (!first || !ts.isVariableStatement(first) || first.declarationList.declarations.length !== 1) return stmts
    const decl = first.declarationList.declarations[0]!
    return decl.initializer && childSlotOf(decl.initializer) !== undefined ? stmts.slice(1) : stmts
  }

  const directChildCall = (
    raw: TS.Expression,
    verbSet: ReadonlySet<string>,
    allowAwait: boolean,
  ): ChildForward | undefined => {
    let cur: TS.Node = raw
    while (
      ts.isParenthesizedExpression(cur) ||
      (allowAwait && ts.isAwaitExpression(cur)) ||
      (!allowAwait && ts.isVoidExpression(cur))
    )
      cur = cur.expression
    if (!ts.isCallExpression(cur) || !cur.arguments.length) return undefined
    const callee = unwrapParens(ts, cur.expression)!
    if (!memberOf(env, callee, verbSet)) return undefined
    return { slot: childSlotOf(cur.arguments[0]!), call: cur }
  }

  const tellChildCall = (raw: TS.Expression): ChildForward | undefined => directChildCall(raw, TELL_ONLY, false)
  const askChildCall = (raw: TS.Expression): ChildForward | undefined => directChildCall(raw, ASK_ONLY, true)

  const hasExtraOps = (root: TS.Node, allowedCall: TS.CallExpression): boolean => {
    let found = false
    const visit = (node: TS.Node): void => {
      if (!isDeclName(ts, node) && memberOf(env, node, SCOPE_STATE)) found = true
      if (ts.isCallExpression(node) && node !== allowedCall) {
        const callee = unwrapParens(ts, node.expression)!
        if (isAnswered(env, callee, library) || memberOf(env, callee, EXTRA_SCOPE_OPS)) found = true
      }
      ts.forEachChild(node, visit)
    }
    visit(root)
    return found
  }

  const passThroughOn = (body: TS.ConciseBody): string | undefined => {
    let found: ChildForward | undefined
    if (!ts.isBlock(body)) {
      found = tellChildCall(body)
    } else {
      const stmts = stripChildBinding(body.statements)
      if (stmts.length === 1) {
        const only = stmts[0]!
        if (ts.isExpressionStatement(only)) found = tellChildCall(only.expression)
        else if (ts.isReturnStatement(only) && only.expression) found = tellChildCall(only.expression)
      } else if (stmts.length === 2) {
        const [first, second] = stmts
        if (
          ts.isExpressionStatement(first!) &&
          ts.isReturnStatement(second!) &&
          (!second.expression || isUndefined(env, second.expression))
        )
          found = tellChildCall(first.expression)
      }
    }
    return found && !hasExtraOps(body, found.call) ? found.slot : undefined
  }

  const askChildOutcomeOk = (raw: TS.Node): ChildForward | undefined => {
    const inner = unwrapParens(ts, raw)!
    return ts.isPropertyAccessExpression(inner) && inner.name.text === 'ok' ? askChildCall(inner.expression) : undefined
  }

  const askChildInExpr = (raw: TS.Expression): ChildForward | undefined => {
    const direct = askChildCall(raw)
    if (direct) return direct
    const inner = unwrapParens(ts, raw)!
    const okAccess = askChildOutcomeOk(inner)
    if (okAccess) return okAccess
    return ts.isConditionalExpression(inner) ? askChildOutcomeOk(inner.condition) : undefined
  }

  const isSameBinding = (expr: TS.Node, symbol: TS.Symbol): boolean => {
    const inner = unwrapParens(ts, expr)!
    return ts.isIdentifier(inner) && symbolOfExpr(env, inner) === symbol
  }

  const isBindingProp = (expr: TS.Node, symbol: TS.Symbol, prop: string): boolean => {
    const inner = unwrapParens(ts, expr)!
    return ts.isPropertyAccessExpression(inner) && inner.name.text === prop && isSameBinding(inner.expression, symbol)
  }

  const isDirectResult = (expr: TS.Expression, symbol: TS.Symbol): boolean =>
    isSameBinding(expr, symbol) || isBindingProp(expr, symbol, 'value') || isBindingProp(expr, symbol, 'ok')

  const boolLiteral = (expr: TS.Expression): boolean | undefined => {
    const inner = unwrapParens(ts, expr)!
    if (inner.kind === ts.SyntaxKind.TrueKeyword) return true
    if (inner.kind === ts.SyntaxKind.FalseKeyword) return false
    return undefined
  }

  const okConditionPolarity = (expr: TS.Expression, symbol: TS.Symbol): boolean | undefined => {
    const inner = unwrapParens(ts, expr)!
    if (isBindingProp(inner, symbol, 'ok')) return true
    if (ts.isPrefixUnaryExpression(inner) && inner.operator === ts.SyntaxKind.ExclamationToken) {
      return isBindingProp(inner.operand, symbol, 'ok') ? false : undefined
    }
    if (ts.isBinaryExpression(inner)) {
      const op = inner.operatorToken.kind
      if (op !== ts.SyntaxKind.EqualsEqualsEqualsToken && op !== ts.SyntaxKind.ExclamationEqualsEqualsToken)
        return undefined
      const bool = isBindingProp(inner.left, symbol, 'ok')
        ? boolLiteral(inner.right)
        : isBindingProp(inner.right, symbol, 'ok')
          ? boolLiteral(inner.left)
          : undefined
      if (bool === undefined) return undefined
      return op === ts.SyntaxKind.EqualsEqualsEqualsToken ? bool : !bool
    }
    return undefined
  }

  const isUnwrappedReturn = (expr: TS.Expression, symbol: TS.Symbol): boolean => {
    if (isDirectResult(expr, symbol)) return true
    const inner = unwrapParens(ts, expr)!
    if (!ts.isConditionalExpression(inner)) return false
    const polarity = okConditionPolarity(inner.condition, symbol)
    if (polarity === true) return isDirectResult(inner.whenTrue, symbol)
    if (polarity === false) return isDirectResult(inner.whenFalse, symbol)
    return false
  }

  const isExitStatement = (stmt: TS.Statement): boolean => {
    if (ts.isThrowStatement(stmt) || ts.isReturnStatement(stmt)) return true
    if (ts.isBlock(stmt) && stmt.statements.length === 1) {
      const only = stmt.statements[0]!
      return ts.isThrowStatement(only) || ts.isReturnStatement(only)
    }
    return false
  }

  const askChildInVarDecl = (stmt: TS.Statement): AskBinding | undefined => {
    if (!ts.isVariableStatement(stmt) || stmt.declarationList.declarations.length !== 1) return undefined
    const decl = stmt.declarationList.declarations[0]!
    if (!ts.isIdentifier(decl.name) || !decl.initializer) return undefined
    const forward = askChildCall(decl.initializer)
    return forward ? { forward, symbol: checker.getSymbolAtLocation(decl.name)! } : undefined
  }

  const passThroughAnswer = (body: TS.ConciseBody): string | undefined => {
    let found: ChildForward | undefined
    if (!ts.isBlock(body)) {
      found = askChildInExpr(body)
    } else {
      const stmts = stripChildBinding(body.statements)
      if (stmts.length === 1) {
        const only = stmts[0]!
        if (ts.isReturnStatement(only) && only.expression) found = askChildInExpr(only.expression)
      } else if (stmts.length === 2) {
        const [first, second] = stmts
        if (ts.isReturnStatement(second!) && second.expression) {
          const bound = askChildInVarDecl(first!)
          if (bound && isUnwrappedReturn(second.expression, bound.symbol)) found = bound.forward
        }
      } else if (stmts.length === 3) {
        const [first, second, third] = stmts
        if (
          ts.isIfStatement(second!) &&
          !second.elseStatement &&
          isExitStatement(second.thenStatement) &&
          ts.isReturnStatement(third!) &&
          third.expression
        ) {
          const bound = askChildInVarDecl(first!)
          if (
            bound &&
            okConditionPolarity(second.expression, bound.symbol) === false &&
            isDirectResult(third.expression, bound.symbol)
          )
            found = bound.forward
        }
      }
    }
    return found && !hasExtraOps(body, found.call) ? found.slot : undefined
  }

  const union = (a: Set<string>, b: Set<string>): Set<string> => {
    for (const x of b) a.add(x)
    return a
  }

  const pickLarger = (a: Set<string>, b: Set<string>): Set<string> => (b.size > a.size ? b : a)

  const collectCancelledCalls = (body: TS.Node): string[] => {
    let bestNested = new Set<string>()
    const walk = (node: TS.Node): Set<string> => {
      if (ts.isFunctionLike(node)) {
        const fnBody = (node as TS.FunctionLikeDeclaration).body
        if (fnBody) bestNested = pickLarger(bestNested, walk(fnBody))
        return new Set()
      }
      if (ts.isIfStatement(node)) {
        const thenSet = walk(node.thenStatement)
        const elseSet = node.elseStatement ? walk(node.elseStatement) : new Set<string>()
        return union(walk(node.expression), pickLarger(thenSet, elseSet))
      }
      if (ts.isSwitchStatement(node)) {
        let best = new Set<string>()
        for (const clause of node.caseBlock.clauses) {
          const clauseSet = new Set<string>()
          for (const stmt of clause.statements) union(clauseSet, walk(stmt))
          best = pickLarger(best, clauseSet)
        }
        return union(walk(node.expression), best)
      }
      if (ts.isConditionalExpression(node)) {
        return union(walk(node.condition), pickLarger(walk(node.whenTrue), walk(node.whenFalse)))
      }
      const out = new Set<string>()
      if (ts.isCallExpression(node) && node.arguments.length) {
        const callee = unwrapParens(ts, node.expression)!
        if (memberOf(env, callee, CANCEL_ONLY)) {
          const name = writtenKey(env, node.arguments[0]!)
          if (name !== undefined) out.add(name)
        }
      }
      ts.forEachChild(node, (child) => {
        union(out, walk(child))
      })
      return out
    }
    return [...pickLarger(walk(body), bestNested)]
  }

  const advisories: AdvisoryFinding[] = []
  const trampolines = new Map<
    string,
    {
      readonly path: string
      readonly slot: string
      readonly entries: Array<{ readonly label: string; readonly node: TS.Node }>
    }
  >()
  return {
    inspectHandler(body: TS.ConciseBody, written: TS.Node, path: string, label: string, table?: string): void {
      const cancelled = collectCancelledCalls(body)
      if (cancelled.length >= NUDGE_THRESHOLD) {
        advisories.push({
          node: written,
          message: `${where(path, label)} cancels ${cancelled.length} calls (${cancelled.join(', ')}): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically`,
        })
      }
      const slot = table === 'on' ? passThroughOn(body) : table === 'answers' ? passThroughAnswer(body) : undefined
      if (slot === undefined) return
      const key = `${path}\0${slot}`
      let group = trampolines.get(key)
      if (!group) {
        group = { path, slot, entries: [] }
        trampolines.set(key, group)
      }
      group.entries.push({ label, node: written })
    },
    finish(): readonly AdvisoryFinding[] {
      const out = [...advisories]
      for (const { path, slot, entries } of trampolines.values()) {
        if (entries.length < NUDGE_THRESHOLD) continue
        const whereState = path ? ` in ${path}` : ''
        const names = entries.map((entry) => entry.label).join(', ')
        out.push({
          node: entries[0]!.node,
          message: `${entries.length} handlers${whereState} forward directly to child '${slot}' (${names}): address child '${slot}' directly (e.g. via a direct child handle or useState) or register it as its own system instead of forwarding through this state`,
        })
      }
      return out
    },
  }
}
