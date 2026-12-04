// Advisory architectural nudges for `@apackdev/state/graph`:
// 1. Pass-through child trampoline clusters (>= 3 pure `on` / `answers` handlers on one state forwarding to the same child slot).
// 2. Multi-call cancel lists (>= 3 distinct call names cancelled on one execution path of a handler).
import type * as TS from 'typescript'
import {
  bare,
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

interface CancelFlow {
  /** Largest cancel set reaching normal fallthrough exit (`undefined` when unreachable). */
  readonly fallthrough?: Set<string>
  /** Largest cancel set exiting the handler via `return` or `throw` (`undefined` when none). */
  readonly terminated?: Set<string>
  /** Largest cancel set exiting an enclosing `switch` or loop via `break` / `continue` (`undefined` when none). */
  readonly broke?: Set<string>
}

export const createNudgeCollector = (env: GraphEnv) => {
  const { ts, checker } = env
  const NUDGE_THRESHOLD = 3
  const TELL_ONLY = new Set(['tell'])
  const ASK_ONLY = new Set(['ask'])
  const CANCEL_ONLY = new Set(['cancel'])
  const CHILD_ONLY = new Set(['child'])
  /** Scope state reads that show the parent is routing or enriching rather than purely forwarding. */
  const SCOPE_STATE = new Set(['data', 'snapshot', 'now', 'signal'])
  /** Scope calls allowed inside a pure pass-through handler alongside the forwarded `tell`/`ask`. */
  const ALLOWED_INNER_CALLS = new Set(['child', 'refuse'])

  const childSlotOf = (target: TS.Expression): string | undefined => {
    const resolved = bare(ts, unwrapConst(env, bare(ts, target)!))!
    if (!ts.isCallExpression(resolved) || !resolved.arguments.length) return undefined
    const callee = unwrapParens(ts, resolved.expression)!
    if (!memberOf(env, callee, CHILD_ONLY)) return undefined
    return writtenKey(env, resolved.arguments[0]!)
  }

  const unwrapForwardExpr = (raw: TS.Expression, allowAwait: boolean): TS.Node => {
    let cur: TS.Node = raw
    while (
      ts.isParenthesizedExpression(cur) ||
      (allowAwait && ts.isAwaitExpression(cur)) ||
      (!allowAwait && ts.isVoidExpression(cur))
    )
      cur = cur.expression
    return cur
  }

  const isSameBinding = (expr: TS.Node, symbol: TS.Symbol): boolean => {
    const inner = unwrapParens(ts, expr)!
    return ts.isIdentifier(inner) && symbolOfExpr(env, inner) === symbol
  }

  const isBindingProp = (expr: TS.Node, symbol: TS.Symbol, prop: string): boolean => {
    const inner = unwrapParens(ts, expr)!
    return ts.isPropertyAccessExpression(inner) && inner.name.text === prop && isSameBinding(inner.expression, symbol)
  }

  const isDirectResult = (expr: TS.Node, symbol: TS.Symbol): boolean =>
    isSameBinding(expr, symbol) || isBindingProp(expr, symbol, 'value') || isBindingProp(expr, symbol, 'ok')

  const boolLiteral = (expr: TS.Node): boolean | undefined => {
    const inner = unwrapParens(ts, expr)!
    if (inner.kind === ts.SyntaxKind.TrueKeyword) return true
    if (inner.kind === ts.SyntaxKind.FalseKeyword) return false
    return undefined
  }

  const isSimpleFallback = (expr: TS.Node): boolean => {
    const inner = unwrapParens(ts, expr)!
    return (
      inner.kind === ts.SyntaxKind.NullKeyword ||
      boolLiteral(inner) !== undefined ||
      ts.isNumericLiteral(inner) ||
      ts.isStringLiteralLike(inner) ||
      isUndefined(env, inner)
    )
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

  /**
   * Semantic purity predicate for pass-through child trampolines (`on` via `tell`, `answers` via `ask`):
   * requires exactly one `tell(child(slot), ...)` / `ask(child(slot), ...)`, zero parent scope state reads,
   * zero disallowed calls, no state moves/edits or payload transforms, and only `res.ok` branching in `answers`.
   */
  const passThroughSlot = (body: TS.ConciseBody, table: 'on' | 'answers'): string | undefined => {
    const isAnswers = table === 'answers'
    let forward: ChildForward | undefined
    let pure = true

    const scanExpr = (node: TS.Node): void => {
      if (ts.isFunctionLike(node)) pure = false
      if (!isDeclName(ts, node) && memberOf(env, node, SCOPE_STATE)) pure = false
      if (ts.isCallExpression(node)) {
        const callee = unwrapParens(ts, node.expression)!
        if (memberOf(env, callee, isAnswers ? ASK_ONLY : TELL_ONLY)) {
          if (forward || !node.arguments.length) pure = false
          else forward = { slot: childSlotOf(node.arguments[0]!), call: node }
        } else if (!memberOf(env, callee, ALLOWED_INNER_CALLS)) {
          pure = false
        }
      }
      ts.forEachChild(node, scanExpr)
    }
    scanExpr(body)
    if (!pure || !forward?.slot) return undefined

    const forwardCall = forward.call
    let askBinding: { readonly symbol: TS.Symbol } | undefined
    let returnsAsk = false

    const matchesForward = (expr: TS.Expression): boolean => unwrapForwardExpr(expr, isAnswers) === forwardCall

    const isAskReturnExpr = (expr: TS.Expression): boolean => {
      if (matchesForward(expr)) return true
      const inner = unwrapParens(ts, expr)!
      if (ts.isPropertyAccessExpression(inner) && inner.name.text === 'ok' && matchesForward(inner.expression))
        return true
      return Boolean(askBinding && isDirectResult(inner, askBinding.symbol))
    }

    const checkAnswerExpr = (expr: TS.Expression): boolean => {
      if (isAskReturnExpr(expr)) {
        returnsAsk = true
        return true
      }
      const inner = unwrapParens(ts, expr)!
      if (askBinding && ts.isConditionalExpression(inner)) {
        const polarity = okConditionPolarity(inner.condition, askBinding.symbol)
        if (polarity === undefined) return false
        const [okBranch, failBranch] = polarity ? [inner.whenTrue, inner.whenFalse] : [inner.whenFalse, inner.whenTrue]
        if (isAskReturnExpr(okBranch) && isSimpleFallback(failBranch)) {
          returnsAsk = true
          return true
        }
        return false
      }
      return isSimpleFallback(inner)
    }

    const checkVarDecl = (decl: TS.VariableDeclaration): boolean => {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) return false
      if (childSlotOf(decl.initializer) !== undefined) return true
      if (isAnswers && matchesForward(decl.initializer)) {
        askBinding = { symbol: checker.getSymbolAtLocation(decl.name)! }
        return true
      }
      return false
    }

    const checkStmt = (stmt: TS.Statement): boolean => {
      if (ts.isBlock(stmt)) return stmt.statements.every(checkStmt)
      if (ts.isVariableStatement(stmt)) return stmt.declarationList.declarations.every(checkVarDecl)
      if (ts.isExpressionStatement(stmt)) return !isAnswers && matchesForward(stmt.expression)
      if (ts.isReturnStatement(stmt)) {
        if (!isAnswers) return !stmt.expression || isUndefined(env, stmt.expression) || matchesForward(stmt.expression)
        return Boolean(stmt.expression && checkAnswerExpr(stmt.expression))
      }
      if (!isAnswers) return false
      if (ts.isThrowStatement(stmt)) return true
      if (ts.isIfStatement(stmt)) {
        return Boolean(
          askBinding &&
          okConditionPolarity(stmt.expression, askBinding.symbol) !== undefined &&
          checkStmt(stmt.thenStatement) &&
          (!stmt.elseStatement || checkStmt(stmt.elseStatement)),
        )
      }
      return false
    }

    if (!ts.isBlock(body)) {
      if (!isAnswers) return matchesForward(body) ? forward.slot : undefined
      return checkAnswerExpr(body) && returnsAsk ? forward.slot : undefined
    }
    if (!checkStmt(body)) return undefined
    return !isAnswers || returnsAsk ? forward.slot : undefined
  }

  const joinSet = (a: Set<string> | undefined, b: Set<string> | undefined): Set<string> | undefined =>
    !a ? b : !b ? a : b.size > a.size ? b : a

  const concatSet = (a: Set<string> | undefined, b: Set<string> | undefined): Set<string> | undefined =>
    a && b ? new Set([...a, ...b]) : undefined

  const bestOf = (flow: CancelFlow): Set<string> => joinSet(joinSet(flow.fallthrough, flow.terminated), flow.broke)!

  const prefixFlow = (prefix: Set<string>, flow: CancelFlow): CancelFlow => ({
    fallthrough: concatSet(prefix, flow.fallthrough),
    terminated: concatSet(prefix, flow.terminated),
    broke: concatSet(prefix, flow.broke),
  })

  const joinFlow = (a: CancelFlow, b: CancelFlow): CancelFlow => ({
    fallthrough: joinSet(a.fallthrough, b.fallthrough),
    terminated: joinSet(a.terminated, b.terminated),
    broke: joinSet(a.broke, b.broke),
  })

  const seqFlow = (first: CancelFlow, second: CancelFlow): CancelFlow => {
    if (!first.fallthrough) return first
    return {
      fallthrough: concatSet(first.fallthrough, second.fallthrough),
      terminated: joinSet(first.terminated, concatSet(first.fallthrough, second.terminated)),
      broke: joinSet(first.broke, concatSet(first.fallthrough, second.broke)),
    }
  }

  const collectCancelledCalls = (body: TS.ConciseBody): string[] => {
    let bestNested = new Set<string>()

    const walkExpr = (node: TS.Node): Set<string> => {
      if (ts.isFunctionLike(node)) {
        const fnBody = (node as TS.FunctionLikeDeclaration).body
        if (fnBody) bestNested = joinSet(bestNested, walkBody(fnBody))!
        return new Set()
      }
      if (ts.isConditionalExpression(node)) {
        return new Set([...walkExpr(node.condition), ...joinSet(walkExpr(node.whenTrue), walkExpr(node.whenFalse))!])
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
        for (const x of walkExpr(child)) out.add(x)
      })
      return out
    }

    const walkStmts = (stmts: readonly TS.Statement[], start: CancelFlow = { fallthrough: new Set() }): CancelFlow => {
      let flow = start
      for (const stmt of stmts) flow = seqFlow(flow, walkStmt(stmt))
      return flow
    }

    const walkStmt = (node: TS.Statement): CancelFlow => {
      if (ts.isBlock(node)) return walkStmts(node.statements)
      if (ts.isReturnStatement(node)) return { terminated: node.expression ? walkExpr(node.expression) : new Set() }
      if (ts.isThrowStatement(node)) return { terminated: walkExpr(node.expression) }
      if (ts.isBreakStatement(node) || ts.isContinueStatement(node)) return { broke: new Set() }
      if (ts.isIfStatement(node)) {
        const thenFlow = walkStmt(node.thenStatement)
        const elseFlow = node.elseStatement ? walkStmt(node.elseStatement) : { fallthrough: new Set<string>() }
        return prefixFlow(walkExpr(node.expression), joinFlow(thenFlow, elseFlow))
      }
      if (ts.isSwitchStatement(node)) {
        let carry: Set<string> | undefined
        let terminated: Set<string> | undefined
        let broke: Set<string> | undefined
        let hasDefault = false
        for (const clause of node.caseBlock.clauses) {
          if (ts.isDefaultClause(clause)) hasDefault = true
          const clauseFlow = walkStmts(clause.statements, { fallthrough: carry ?? new Set() })
          terminated = joinSet(terminated, clauseFlow.terminated)
          broke = joinSet(broke, clauseFlow.broke)
          carry = clauseFlow.fallthrough
        }
        const fallthrough = joinSet(joinSet(broke, carry), hasDefault ? undefined : new Set())
        return prefixFlow(walkExpr(node.expression), { fallthrough, terminated })
      }
      if (ts.isIterationStatement(node, false)) {
        const head = new Set<string>()
        ts.forEachChild(node, (child) => {
          if (child !== node.statement) for (const x of walkExpr(child)) head.add(x)
        })
        const inner = walkStmt(node.statement)
        return prefixFlow(head, {
          fallthrough: joinSet(joinSet(inner.fallthrough, inner.broke), new Set()),
          terminated: inner.terminated,
        })
      }
      if (ts.isTryStatement(node)) {
        let base = walkStmt(node.tryBlock)
        if (node.catchClause) {
          base = joinFlow(base, prefixFlow(bestOf(base), walkStmt(node.catchClause.block)))
        }
        if (node.finallyBlock) {
          const fin = walkStmt(node.finallyBlock)
          const pre = bestOf(base)
          base = {
            fallthrough: concatSet(base.fallthrough, fin.fallthrough),
            terminated: joinSet(concatSet(base.terminated, fin.fallthrough), concatSet(pre, fin.terminated)),
            broke: joinSet(concatSet(base.broke, fin.fallthrough), concatSet(pre, fin.broke)),
          }
        }
        return base
      }
      return { fallthrough: walkExpr(node) }
    }

    const walkBody = (fnBody: TS.ConciseBody): Set<string> =>
      ts.isBlock(fnBody) ? bestOf(walkStmt(fnBody)) : walkExpr(fnBody)

    return [...joinSet(walkBody(body), bestNested)!]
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
      const slot = table === 'on' || table === 'answers' ? passThroughSlot(body, table) : undefined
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
