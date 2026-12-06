// Advisory architectural nudges for `@apackdev/state/graph`:
// 1. Pass-through child trampoline clusters (>= 3 pure `on` / `answers` handlers on one state forwarding to the same child slot).
// 2. Multi-call cancel lists (>= 3 distinct call names cancelled on one execution path of a handler).
import type * as TS from 'typescript'
import {
  bare,
  isAnswered,
  isDeclName,
  isScopeBinding,
  isUndefined,
  memberOf,
  propName,
  symbolOfExpr,
  unwrapConst,
  unwrapParens,
  where,
  writtenKey,
  type GraphEnv,
} from './types.ts'

export interface AdvisoryFinding {
  readonly path: string
  readonly message: string
  readonly node: TS.Node
}

interface ChildForward {
  readonly slot: string | undefined
  readonly call: TS.CallExpression
}

type CancelSets = ReadonlyMap<string, ReadonlySet<string>>

interface CancelFlow {
  /** Distinct cancel sets reaching normal fallthrough exit (empty map when unreachable). */
  readonly fallthrough: CancelSets
  /** Distinct cancel sets exiting the handler via `return` or `throw`. */
  readonly terminated: CancelSets
  /** Distinct cancel sets exiting an enclosing `switch`, loop, or labeled block via `break`. */
  readonly broke: CancelSets
  /** Distinct cancel sets continuing an enclosing loop via `continue`. */
  readonly continued: CancelSets
}

export const createNudgeCollector = (env: GraphEnv, library: TS.SourceFile | undefined) => {
  const keyOf = (set: ReadonlySet<string>): string => [...set].join('\0')
  const EMPTY: CancelSets = new Map()
  const UNIT: CancelSets = new Map([[keyOf(new Set()), new Set()]])

  const makeFlow = (
    fallthrough: CancelSets = EMPTY,
    terminated: CancelSets = EMPTY,
    broke: CancelSets = EMPTY,
    continued: CancelSets = EMPTY,
  ): CancelFlow => ({ fallthrough, terminated, broke, continued })

  const joinSets = (a: CancelSets, b: CancelSets): CancelSets => new Map([...a, ...b])

  const concatSets = (a: CancelSets, b: CancelSets): CancelSets => {
    const out = new Map<string, ReadonlySet<string>>()
    for (const x of a.values()) {
      for (const y of b.values()) {
        const merged = new Set([...x, ...y])
        out.set(keyOf(merged), merged)
      }
    }
    return out
  }

  const bestSet = (sets: CancelSets): ReadonlySet<string> => {
    let best: ReadonlySet<string> = new Set()
    for (const s of sets.values()) if (s.size > best.size) best = s
    return best
  }

  const allSets = (flow: CancelFlow): CancelSets =>
    joinSets(joinSets(flow.fallthrough, flow.terminated), joinSets(flow.broke, flow.continued))

  const prefixFlow = (prefix: CancelSets, flow: CancelFlow): CancelFlow =>
    makeFlow(
      concatSets(prefix, flow.fallthrough),
      concatSets(prefix, flow.terminated),
      concatSets(prefix, flow.broke),
      concatSets(prefix, flow.continued),
    )

  const joinFlow = (a: CancelFlow, b: CancelFlow): CancelFlow =>
    makeFlow(
      joinSets(a.fallthrough, b.fallthrough),
      joinSets(a.terminated, b.terminated),
      joinSets(a.broke, b.broke),
      joinSets(a.continued, b.continued),
    )

  const seqFlow = (first: CancelFlow, second: CancelFlow): CancelFlow =>
    makeFlow(
      concatSets(first.fallthrough, second.fallthrough),
      joinSets(first.terminated, concatSets(first.fallthrough, second.terminated)),
      joinSets(first.broke, concatSets(first.fallthrough, second.broke)),
      joinSets(first.continued, concatSets(first.fallthrough, second.continued)),
    )

  const { ts, checker } = env
  const NUDGE_THRESHOLD = 3
  const TELL_ONLY = new Set(['tell'])
  const ASK_ONLY = new Set(['ask'])
  const CANCEL_ONLY = new Set(['cancel'])
  const CHILD_ONLY = new Set(['child'])
  /** Scope state reads that show the parent is routing or enriching rather than purely forwarding. */
  const SCOPE_STATE = new Set(['data', 'snapshot', 'now', 'signal', 'rootSignal'])
  /** Scope calls allowed inside a pure pass-through handler alongside the forwarded `tell`/`ask`. */
  const ALLOWED_INNER_CALLS = new Set(['child', 'refuse'])
  const LOOP_KINDS = new Set([
    ts.SyntaxKind.ForStatement,
    ts.SyntaxKind.ForInStatement,
    ts.SyntaxKind.ForOfStatement,
    ts.SyntaxKind.WhileStatement,
    ts.SyntaxKind.DoStatement,
  ])

  const childSlotOf = (target: TS.Expression | undefined): string | undefined => {
    const unwrapped = bare(ts, target)
    const resolved = unwrapped ? bare(ts, unwrapConst(env, unwrapped)) : undefined
    if (!resolved || !ts.isCallExpression(resolved) || !resolved.arguments.length) return undefined
    const callee = unwrapParens(ts, resolved.expression)!
    if (!memberOf(env, callee, CHILD_ONLY)) return undefined
    return writtenKey(env, resolved.arguments[0]!)
  }

  const readsScopeState = (node: TS.Node): boolean => {
    if (isDeclName(ts, node)) return false
    if (memberOf(env, node, SCOPE_STATE)) return true
    let cur: TS.Node | undefined = symbolOfExpr(env, node)?.valueDeclaration
    while (cur && ts.isBindingElement(cur)) {
      const next = cur.parent.parent
      if (isScopeBinding(env, cur)) {
        if (cur.dotDotDotToken) return true
        const key = cur.propertyName ? propName(env, cur.propertyName) : undefined
        return Boolean(key && SCOPE_STATE.has(key))
      }
      cur = next
    }
    return false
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

  const isPureAnswered = (node: TS.CallExpression): boolean =>
    isAnswered(env, node.expression, library) &&
    (node.arguments.length === 1 || Boolean(node.arguments[1] && isUndefined(env, node.arguments[1])))

  const isSimpleFallbackExpr = (expr: TS.Expression): boolean => {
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

  const asStmts = (stmt: TS.Statement): readonly TS.Statement[] => (ts.isBlock(stmt) ? stmt.statements : [stmt])

  const alwaysExits = (stmt: TS.Statement): boolean =>
    ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt) || (ts.isBlock(stmt) && stmt.statements.some(alwaysExits))

  /**
   * Semantic purity predicate for pass-through child trampolines (`on` via `tell`, `answers` via `ask`):
   * requires exactly one `tell(child(slot), ...)` / `ask(child(slot), ...)`, zero parent scope state reads,
   * zero disallowed calls, no state moves/edits or payload transforms, and only polarity-consistent `res.ok` branching in `answers`.
   */
  const passThroughSlot = (body: TS.ConciseBody, table: 'on' | 'answers'): string | undefined => {
    const isAnswers = table === 'answers'
    const answeredCalls = new Set<TS.CallExpression>()
    let forward: ChildForward | undefined
    let pure = true

    const scanExpr = (node: TS.Node): void => {
      if (ts.isFunctionLike(node) || readsScopeState(node)) pure = false
      if (ts.isCallExpression(node)) {
        const callee = unwrapParens(ts, node.expression)!
        if (memberOf(env, callee, isAnswers ? ASK_ONLY : TELL_ONLY)) {
          if (forward) pure = false
          else forward = { slot: childSlotOf(node.arguments[0]), call: node }
        } else if (isAnswers && isPureAnswered(node)) {
          answeredCalls.add(node)
        } else if (!memberOf(env, callee, ALLOWED_INNER_CALLS)) {
          pure = false
        }
      }
      ts.forEachChild(node, scanExpr)
    }
    scanExpr(body)
    if (!pure || !forward?.slot) return undefined

    const forwardCall = forward.call
    const matchesForward = (expr: TS.Expression): boolean => unwrapForwardExpr(expr, isAnswers) === forwardCall

    if (!isAnswers) {
      const checkOnStmt = (stmt: TS.Statement): boolean => {
        if (ts.isBlock(stmt)) return stmt.statements.every(checkOnStmt)
        if (ts.isVariableStatement(stmt)) {
          return stmt.declarationList.declarations.every(
            (decl) => ts.isIdentifier(decl.name) && childSlotOf(decl.initializer) !== undefined,
          )
        }
        if (ts.isExpressionStatement(stmt)) return matchesForward(stmt.expression)
        if (ts.isReturnStatement(stmt)) {
          return !stmt.expression || isUndefined(env, stmt.expression) || matchesForward(stmt.expression)
        }
        return false
      }
      if (!ts.isBlock(body)) return matchesForward(body) ? forward.slot : undefined
      return checkOnStmt(body) ? forward.slot : undefined
    }

    const usedAnswered = new Set<TS.CallExpression>()
    const peelAnswered = (expr: TS.Expression): TS.Expression => {
      const inner = unwrapParens(ts, expr)!
      if (ts.isCallExpression(inner) && answeredCalls.has(inner)) {
        usedAnswered.add(inner)
        return inner.arguments[0]!
      }
      return expr
    }

    const isSimpleFallback = (raw: TS.Expression, allowAnswered: boolean): boolean =>
      isSimpleFallbackExpr(allowAnswered ? peelAnswered(raw) : raw)

    let askBinding: { readonly symbol: TS.Symbol } | undefined
    let returnsAsk = false

    const isAskReturnExpr = (raw: TS.Expression, allowAnswered: boolean): boolean => {
      const expr = allowAnswered ? peelAnswered(raw) : raw
      if (matchesForward(expr)) return true
      const inner = unwrapParens(ts, expr)!
      if (ts.isPropertyAccessExpression(inner) && inner.name.text === 'ok' && matchesForward(inner.expression))
        return true
      return Boolean(askBinding && isDirectResult(inner, askBinding.symbol))
    }

    const checkAnswerExpr = (raw: TS.Expression): boolean => {
      const expr = peelAnswered(raw)
      const peeled = expr !== raw
      if (isAskReturnExpr(expr, false)) {
        returnsAsk = true
        return true
      }
      const inner = unwrapParens(ts, expr)!
      if (!askBinding || !ts.isConditionalExpression(inner)) return false
      const polarity = okConditionPolarity(inner.condition, askBinding.symbol)
      if (polarity === undefined) return false
      const [okBranch, failBranch] = polarity ? [inner.whenTrue, inner.whenFalse] : [inner.whenFalse, inner.whenTrue]
      if (!isAskReturnExpr(okBranch, !peeled) || !isSimpleFallback(failBranch, !peeled)) return false
      returnsAsk = true
      return true
    }

    const checkAnswerVarDecl = (decl: TS.VariableDeclaration): boolean => {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) return false
      if (childSlotOf(decl.initializer) !== undefined) return true
      if (matchesForward(decl.initializer)) {
        askBinding = { symbol: checker.getSymbolAtLocation(decl.name)! }
        return true
      }
      return false
    }

    const checkAnswerStmts = (stmts: readonly TS.Statement[], mode: 'any' | 'ok' | 'fail'): boolean => {
      let curMode = mode
      for (const stmt of stmts) {
        if (ts.isVariableStatement(stmt)) {
          if (!stmt.declarationList.declarations.every(checkAnswerVarDecl)) return false
          continue
        }
        if (ts.isReturnStatement(stmt)) {
          if (!stmt.expression) return false
          if (curMode === 'fail') {
            if (!isSimpleFallback(stmt.expression, true)) return false
          } else if (!checkAnswerExpr(stmt.expression)) {
            return false
          }
          continue
        }
        if (ts.isThrowStatement(stmt)) {
          if (curMode !== 'fail') return false
          continue
        }
        if (ts.isIfStatement(stmt)) {
          if (curMode !== 'any' || !askBinding) return false
          const polarity = okConditionPolarity(stmt.expression, askBinding.symbol)
          if (polarity === undefined) return false
          const [thenMode, elseMode] = polarity ? (['ok', 'fail'] as const) : (['fail', 'ok'] as const)
          if (!checkAnswerStmts(asStmts(stmt.thenStatement), thenMode)) return false
          if (stmt.elseStatement) {
            if (!checkAnswerStmts(asStmts(stmt.elseStatement), elseMode)) return false
          } else if (alwaysExits(stmt.thenStatement)) {
            curMode = elseMode
          }
          continue
        }
        return false
      }
      return true
    }

    const matched = !ts.isBlock(body) ? checkAnswerExpr(body) : checkAnswerStmts(body.statements, 'any') && returnsAsk
    return matched && usedAnswered.size === answeredCalls.size ? forward.slot : undefined
  }

  const collectCancelledCalls = (body: TS.ConciseBody): string[] => {
    let bestNested: CancelSets = EMPTY

    const walkExpr = (node: TS.Node): CancelSets => {
      if (ts.isFunctionLike(node)) {
        const fnBody = (node as TS.FunctionLikeDeclaration).body
        if (fnBody) bestNested = joinSets(bestNested, walkBody(fnBody))
        return UNIT
      }
      if (ts.isConditionalExpression(node)) {
        return concatSets(walkExpr(node.condition), joinSets(walkExpr(node.whenTrue), walkExpr(node.whenFalse)))
      }
      let out: CancelSets = UNIT
      if (ts.isCallExpression(node) && node.arguments.length) {
        const callee = unwrapParens(ts, node.expression)!
        if (memberOf(env, callee, CANCEL_ONLY)) {
          const name = writtenKey(env, node.arguments[0]!)
          if (name !== undefined) out = new Map([[name, new Set([name])]])
        }
      }
      ts.forEachChild(node, (child) => {
        out = concatSets(out, walkExpr(child))
      })
      return out
    }

    const walkStmts = (stmts: readonly TS.Statement[], start: CancelFlow = makeFlow(UNIT)): CancelFlow => {
      let flow = start
      for (const stmt of stmts) flow = seqFlow(flow, walkStmt(stmt))
      return flow
    }

    const walkStmt = (node: TS.Statement): CancelFlow => {
      if (ts.isBlock(node)) return walkStmts(node.statements)
      if (ts.isReturnStatement(node)) return makeFlow(EMPTY, node.expression ? walkExpr(node.expression) : UNIT)
      if (ts.isThrowStatement(node)) return makeFlow(EMPTY, walkExpr(node.expression))
      if (ts.isBreakStatement(node)) return makeFlow(EMPTY, EMPTY, UNIT)
      if (ts.isContinueStatement(node)) return makeFlow(EMPTY, EMPTY, EMPTY, UNIT)
      if (ts.isIfStatement(node)) {
        const thenFlow = walkStmt(node.thenStatement)
        const elseFlow = node.elseStatement ? walkStmt(node.elseStatement) : makeFlow(UNIT)
        return prefixFlow(walkExpr(node.expression), joinFlow(thenFlow, elseFlow))
      }
      if (ts.isSwitchStatement(node)) {
        let carry: CancelSets = EMPTY
        let terminated: CancelSets = EMPTY
        let broke: CancelSets = EMPTY
        let continued: CancelSets = EMPTY
        let hasDefault = false
        for (const clause of node.caseBlock.clauses) {
          if (ts.isDefaultClause(clause)) hasDefault = true
          const clauseFlow = walkStmts(clause.statements, makeFlow(joinSets(carry, UNIT)))
          terminated = joinSets(terminated, clauseFlow.terminated)
          broke = joinSets(broke, clauseFlow.broke)
          continued = joinSets(continued, clauseFlow.continued)
          carry = clauseFlow.fallthrough
        }
        const fallthrough = joinSets(joinSets(broke, carry), hasDefault ? EMPTY : UNIT)
        return prefixFlow(walkExpr(node.expression), makeFlow(fallthrough, terminated, EMPTY, continued))
      }
      if (ts.isLabeledStatement(node)) {
        const inner = walkStmt(node.statement)
        return makeFlow(joinSets(inner.fallthrough, inner.broke), inner.terminated, EMPTY, inner.continued)
      }
      if (LOOP_KINDS.has(node.kind)) {
        const loop = node as TS.IterationStatement
        let head: CancelSets = UNIT
        ts.forEachChild(loop, (child) => {
          if (child !== loop.statement) head = concatSets(head, walkExpr(child))
        })
        const inner = walkStmt(loop.statement)
        return prefixFlow(
          head,
          makeFlow(
            joinSets(joinSets(inner.fallthrough, inner.broke), joinSets(inner.continued, UNIT)),
            inner.terminated,
          ),
        )
      }
      if (ts.isTryStatement(node)) {
        let base = walkStmt(node.tryBlock)
        if (node.catchClause) {
          base = joinFlow(base, prefixFlow(allSets(base), walkStmt(node.catchClause.block)))
        }
        if (node.finallyBlock) {
          const fin = walkStmt(node.finallyBlock)
          const pre = allSets(base)
          base = makeFlow(
            concatSets(base.fallthrough, fin.fallthrough),
            joinSets(concatSets(base.terminated, fin.fallthrough), concatSets(pre, fin.terminated)),
            joinSets(concatSets(base.broke, fin.fallthrough), concatSets(pre, fin.broke)),
            joinSets(concatSets(base.continued, fin.fallthrough), concatSets(pre, fin.continued)),
          )
        }
        return base
      }
      return makeFlow(walkExpr(node))
    }

    const walkBody = (fnBody: TS.ConciseBody): CancelSets =>
      ts.isBlock(fnBody) ? allSets(walkStmt(fnBody)) : walkExpr(fnBody)

    return [...bestSet(joinSets(walkBody(body), bestNested))]
  }

  const advisories = new Set<AdvisoryFinding>()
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
        advisories.add({
          path,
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
          path,
          node: entries[0]!.node,
          message: `${entries.length} handlers${whereState} forward directly to child '${slot}' (${names}): address child '${slot}' directly (e.g. via a direct child handle or useState) or register it as its own system instead of forwarding through this state`,
        })
      }
      return out
    },
  }
}
