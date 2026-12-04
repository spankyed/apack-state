// Advisory architectural nudges for `@apackdev/state/graph`:
// 1. Pass-through child trampoline clusters (>= 3 pure `on` / `answers` handlers on one state forwarding to the same child slot).
// 2. Multi-call cancel lists (>= 3 distinct call names cancelled in a single handler).
import type * as TS from 'typescript'
import {
  isAnswered,
  isUndefined,
  memberOf,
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

export const createNudgeCollector = (env: GraphEnv, library: TS.SourceFile | undefined) => {
  const { ts } = env
  const NUDGE_THRESHOLD = 3
  const TELL_ONLY = new Set(['tell'])
  const ASK_ONLY = new Set(['ask'])
  const CANCEL_ONLY = new Set(['cancel'])
  const CHILD_ONLY = new Set(['child'])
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
      const stmts = body.statements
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

  const askChildInExpr = (raw: TS.Expression): ChildForward | undefined => {
    const direct = askChildCall(raw)
    if (direct) return direct
    const inner = unwrapParens(ts, raw)!
    if (!ts.isCallExpression(inner)) return undefined
    for (const arg of inner.arguments) {
      const found = askChildCall(arg)
      if (found) return found
    }
    return undefined
  }

  const isExitStatement = (stmt: TS.Statement): boolean => {
    if (ts.isThrowStatement(stmt) || ts.isReturnStatement(stmt)) return true
    if (ts.isBlock(stmt) && stmt.statements.length === 1) {
      const only = stmt.statements[0]!
      return ts.isThrowStatement(only) || ts.isReturnStatement(only)
    }
    return false
  }

  const askChildInVarDecl = (stmt: TS.Statement): ChildForward | undefined => {
    if (!ts.isVariableStatement(stmt) || stmt.declarationList.declarations.length !== 1) return undefined
    const init = stmt.declarationList.declarations[0]!.initializer
    return init ? askChildCall(init) : undefined
  }

  const passThroughAnswer = (body: TS.ConciseBody): string | undefined => {
    let found: ChildForward | undefined
    if (!ts.isBlock(body)) {
      found = askChildInExpr(body)
    } else {
      const stmts = body.statements
      if (stmts.length === 1) {
        const only = stmts[0]!
        if (ts.isReturnStatement(only) && only.expression) found = askChildInExpr(only.expression)
      } else if (stmts.length === 2) {
        const [first, second] = stmts
        if (ts.isReturnStatement(second!) && second.expression) found = askChildInVarDecl(first!)
      } else if (stmts.length === 3) {
        const [first, second, third] = stmts
        if (
          ts.isIfStatement(second!) &&
          !second.elseStatement &&
          isExitStatement(second.thenStatement) &&
          ts.isReturnStatement(third!) &&
          third.expression
        )
          found = askChildInVarDecl(first!)
      }
    }
    return found && !hasExtraOps(body, found.call) ? found.slot : undefined
  }

  const collectCancelledCalls = (body: TS.Node): string[] => {
    const names = new Set<string>()
    const visit = (node: TS.Node): void => {
      if (ts.isCallExpression(node) && node.arguments.length) {
        const callee = unwrapParens(ts, node.expression)!
        if (memberOf(env, callee, CANCEL_ONLY)) {
          const name = writtenKey(env, node.arguments[0]!)
          if (name !== undefined) names.add(name)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(body)
    return [...names]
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
          message: `${entries.length} handlers${whereState} forward directly to child '${slot}' (${names}): address child '${slot}' directly (e.g. via child.send(...) from useState) or register it as its own system instead of forwarding through this state`,
        })
      }
      return out
    },
  }
}
