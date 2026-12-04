// Advisory architectural nudges in `@apackdev/state/graph`:
// - Pass-through child trampoline clusters (>= 3 pure `on` / `answers` handlers on one state forwarding to the same child slot).
// - Multi-call cancel lists (>= 3 distinct call names cancelled on one execution path of a handler).
//
//   npx vitest run checks/graph-nudges-check.mts
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { join } from 'node:path'
import { run } from './checks.mts'
import { findingsIn, graphsIn, root, runCli, written } from './graph-helpers.mts'

const tsconfig = join(root, 'tsconfig.json')
const srcIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')

const childDecl = `
import type { Each, Outcome } from '${srcIndex}'
type ChildShape = { data: { n: number } }
type ChildEvent =
  | { type: 'A'; payload?: unknown }
  | { type: 'B' }
  | { type: 'C' }
  | { type: 'D' }
  | { type: 'E' }
  | { type: 'F' }
type ChildAsks = {
  Q1: { args: {}; answer: { count: number } }
  Q2: { args: {}; answer: number }
  Q3: { args: {}; answer: number }
  Q4: { args: {}; answer: number }
}
const childState = state<ChildShape, ChildEvent, ChildAsks>()({
  data: { n: 0 },
  on: { A: () => {}, B: () => {}, C: () => {}, D: () => {}, E: () => {}, F: () => {} },
  answers: { Q1: () => ({ count: 1 }), Q2: () => 2, Q3: () => 3, Q4: () => 4 },
})
`

await run([
  [
    'three or more pure `on` pass-through handlers to the same child slot emit one advisory finding',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostShape = { starts: { editor: typeof childState } }
type HostEvent =
  | { type: 'A'; meta: Record<string, string> }
  | { type: 'B' }
  | { type: 'C' }
  | { type: 'D' }
  | { type: 'E' }
const SLOT = 'editor'
export const host = state<HostShape, HostEvent>()({
  starts: (start) => ({ editor: start(childState) }),
  on: {
    A: ({ meta }, { tell, child }) => {
      tell(child('editor'), { type: 'A', payload: meta.data })
    },
    B: (_, { tell, child }) => void tell(child(SLOT), { type: 'B' }),
    C(_, scope) {
      scope.tell(scope.child('editor'), { type: 'C' })
      return
    },
    D: (_, { tell, child }) => {
      (tell(child('editor'), { type: 'D' }))
      return undefined
    },
    E: (_, { tell, child }) => {
      const ed = child('editor')
      tell(ed, { type: 'E' })
    },
  },
})`)
      const g = gs[1]!
      strictEqual(g.complete, true, JSON.stringify(g.findings))
      strictEqual(g.findings.length, 1)
      strictEqual(g.findings[0]!.kind, 'advisory')
      strictEqual(
        g.findings[0]!.message,
        "5 handlers forward directly to child 'editor' (A, B, C, D, E): address child 'editor' directly (e.g. via a direct child handle or useState) or register it as its own system instead of forwarding through this state",
      )
      ok(g.text.includes(`findings: ${g.findings[0]!.message}`), g.text)
    },
  ],
  [
    'concise arrow `() => tell(...)` and `return tell(...)` forms also count as pure `on` pass-throughs',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostShape = { starts: { editor: typeof childState } }
type HostEvent = { type: 'A' } | { type: 'B' } | { type: 'C' }
export const host = state<HostShape, HostEvent>()({
  starts: (start) => ({ editor: start(childState) }),
  on: {
    A: (_, { tell, child }) => tell(child('editor'), { type: 'A' }),
    B: (_, { tell, child }) => {
      return tell(child('editor'), { type: 'B' })
    },
    C: (_, { tell, child }) => {
      tell(child('editor'), { type: 'C' })
    },
  },
})`)
      const advisories = gs[1]!.findings.filter((f) => f.kind === 'advisory')
      strictEqual(advisories.length, 1)
      strictEqual(
        advisories[0]!.message,
        "3 handlers forward directly to child 'editor' (A, B, C): address child 'editor' directly (e.g. via a direct child handle or useState) or register it as its own system instead of forwarding through this state",
      )
    },
  ],
  [
    'fewer than three pure `on` pass-through handlers, or handlers split across child slots or states, do not trigger',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostShape = {
  starts: { a: typeof childState; b: typeof childState }
  states: { open: {}; closed: {} }
}
type HostEvent = { type: 'E1' } | { type: 'E2' } | { type: 'E3' } | { type: 'E4' } | { type: 'FLIP' }
export const host = state<HostShape, HostEvent>()({
  initial: 'open',
  starts: (start) => ({ a: start(childState), b: start(childState) }),
  on: {
    E1: (_, { tell, child }) => { tell(child('a'), { type: 'A' }) },
    E2: (_, { tell, child }) => { tell(child('a'), { type: 'B' }) },
    E3: (_, { tell, child }) => { tell(child('b'), { type: 'C' }) },
    E4: (_, { tell, child }) => { tell(child('b'), { type: 'D' }) },
  },
  states: {
    open: {
      on: {
        E1: (_, { tell, child }) => { tell(child('a'), { type: 'A' }) },
        E2: (_, { tell, child }) => { tell(child('a'), { type: 'B' }) },
        FLIP: () => ({ at: 'closed' }),
      },
    },
    closed: {
      on: {
        E1: (_, { tell, child }) => { tell(child('a'), { type: 'A' }) },
        E2: (_, { tell, child }) => { tell(child('a'), { type: 'B' }) },
        FLIP: () => ({ at: 'open' }),
      },
    },
  },
})`)
      const g = gs[1]!
      strictEqual(g.complete, true)
      deepStrictEqual(g.findings, [])
      ok(g.text.includes('findings: none'), g.text)
    },
  ],
  [
    'non-pure `on` handlers (data edit, state move, scope state routing/enrichment, extra scope ops, conditionals, peer tells, or non-const/multi-decl child bindings) do not count as pass-throughs',
    () => {
      const gs = graphsIn(`
${childDecl}
const fakeTell = (_t: unknown, _e: unknown) => {}
const fakeChild = (_name: string): 'peer' => 'peer'
type HostShape = {
  data: { count: number; ok: boolean; activeTabId: string; userId: string; tabs: Record<string, true> }
  starts: { editor: Each<typeof childState> }
  states: { idle: {}; done: {} }
}
type HostEvent =
  | { type: 'WITH_DATA' }
  | { type: 'WITH_MOVE' }
  | { type: 'WITH_TWO_TELLS' }
  | { type: 'WITH_TELL_THEN_DECL' }
  | { type: 'WITH_DECL_THEN_RET' }
  | { type: 'WITH_IF' }
  | { type: 'WITH_READ' }
  | { type: 'ROUTE_BY_DATA' }
  | { type: 'ROUTE_BY_SCOPE_DATA' }
  | { type: 'ROUTE_BY_CONST_DATA' }
  | { type: 'ENRICH_WITH_DATA' }
  | { type: 'ENRICH_WITH_SNAPSHOT' }
  | { type: 'ENRICH_WITH_NOW' }
  | { type: 'MULTI_DECL_CHILD' }
  | { type: 'PEER_TELL' }
  | { type: 'LOCAL_TELL' }
  | { type: 'LOCAL_CHILD' }
  | { type: 'EMPTY_RETURN' }
  | { type: 'EMPTY_BLOCK' }
  | { type: 'PURE_ONE'; id: string }
  | { type: 'PURE_TWO'; id: string }
export const host = state<HostShape, HostEvent>()({
  initial: 'idle',
  data: { count: 0, ok: true, activeTabId: 't1', userId: 'u1', tabs: {} },
  starts: (start) => ({ editor: start(childState, { each: 'tabs' }) }),
  on: {
    WITH_DATA: (_, { tell, child }) => {
      tell(child('editor', 't1'), { type: 'A' })
      return { data: { count: 1 } }
    },
    WITH_MOVE: (_, { tell, child }) => {
      tell(child('editor', 't1'), { type: 'A' })
      return { at: 'done' }
    },
    WITH_TWO_TELLS: (_, { tell, child }) => {
      tell(child('editor', 't1'), { type: 'A' })
      tell(child('editor', 't1'), { type: 'B' })
    },
    WITH_TELL_THEN_DECL: (_, { tell, child }) => {
      tell(child('editor', 't1'), { type: 'A' })
      const _done = 1
    },
    WITH_DECL_THEN_RET: () => {
      const x = 1
      return void x
    },
    WITH_IF: (_, { data, tell, child }) => {
      if (data.ok) tell(child('editor', 't1'), { type: 'A' })
    },
    WITH_READ: (_, { tell, read, child }) => {
      tell(child('editor', 't1'), (read(child('editor', 't1')), { type: 'A' }))
    },
    ROUTE_BY_DATA: (_, { data, tell, child }) => {
      tell(child('editor', data.activeTabId), { type: 'A' })
    },
    ROUTE_BY_SCOPE_DATA: (_, scope) => {
      scope.tell(scope.child('editor', scope.data.activeTabId), { type: 'A' })
    },
    ROUTE_BY_CONST_DATA: (_, { data, tell, child }) => {
      const ed = child('editor', data.activeTabId)
      tell(ed, { type: 'A' })
    },
    ENRICH_WITH_DATA: (_, { data, tell, child }) => {
      tell(child('editor', 't1'), { type: 'A', payload: data.userId })
    },
    ENRICH_WITH_SNAPSHOT: (_, { snapshot, tell, child }) => {
      tell(child('editor', 't1'), { type: 'A', payload: snapshot })
    },
    ENRICH_WITH_NOW: (_, { now, tell, child }) => {
      tell(child('editor', 't1'), { type: 'A', payload: now })
    },
    MULTI_DECL_CHILD: (_, { tell, child }) => {
      const ed = child('editor', 't1'), _extra = 1
      tell(ed, { type: 'A' })
    },
    PEER_TELL: (_, { tell }) => {
      tell('peer', { type: 'A' })
    },
    LOCAL_TELL: (_, { child }) => {
      fakeTell(child('editor', 't1'), { type: 'A' })
    },
    LOCAL_CHILD: (_, { tell }) => {
      tell(fakeChild('editor'), { type: 'A' })
    },
    EMPTY_RETURN: () => {
      return
    },
    EMPTY_BLOCK: () => {},
    PURE_ONE: ({ id }, { tell, child }) => {
      tell(child('editor', id), { type: 'A' })
    },
    PURE_TWO: ({ id }, { tell, child }) => {
      tell(child('editor', id), { type: 'B' })
    },
  },
  run: async ({ ask, child }) => ((await ask(child('editor', 't1'), 'Q2', {})).ok ? undefined : undefined),
  states: { idle: {}, done: {} },
})`)
      const g = gs[1]!
      strictEqual(g.complete, true, JSON.stringify(g.findings))
      deepStrictEqual(
        g.findings.filter((f) => f.kind === 'advisory'),
        [],
      )
    },
  ],
  [
    'substate pass-through cluster names the substate path and handles keyed `child(slot, key)` and pure `answers` delegation forms',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostShape = {
  data: { ids: Record<string, true> }
  states: {
    active: {
      starts: { card: Each<typeof childState> }
    }
  }
}
type HostAsks = {
  A1: { args: { id: string }; answer: Outcome<number> }
  A2: { args: { id: string }; answer: boolean }
  A3: { args: { id: string }; answer: number }
  A4: { args: { id: string }; answer: number | null }
  A5: { args: { id: string }; answer: number; refuses: 'unavailable' }
  A6: { args: { id: string }; answer: number | null }
  A7: { args: { id: string }; answer: number | null }
  A8: { args: { id: string }; answer: number }
  A9: { args: { id: string }; answer: number | null }
  A10: { args: { id: string }; answer: number | null }
  A11: { args: { id: string }; answer: Outcome<number> }
  A12: { args: { id: string }; answer: boolean }
  A13: { args: { id: string }; answer: number | null }
  A14: { args: { id: string }; answer: Outcome<number> }
}
export const host = state<HostShape, never, HostAsks>()({
  initial: 'active',
  data: { ids: {} },
  states: {
    active: {
      starts: (start) => ({ card: start(childState, { each: 'ids' }) }),
      answers: {
        A1: ({ id }, { ask, child }) => ask(child('card', id), 'Q2', {}),
        A2: async ({ id }, { ask, child }) => (await ask(child('card', id), 'Q2', {})).ok,
        A3: async ({ id }, { ask, child }) => {
          return (await ask(child('card', id), 'Q3', {})).ok ? 1 : 0
        },
        A4: async ({ id }, { ask, child }) => {
          const res = await ask(child('card', id), 'Q4', {})
          return res.ok ? res.value : null
        },
        A5: async ({ id }, { ask, child, refuse }) => {
          const res = await ask(child('card', id), 'Q2', {})
          if (!res.ok) throw refuse('unavailable', res.failure.message)
          return res.value
        },
        A6: async ({ id }, { ask, child }) => {
          const res = await ask(child('card', id), 'Q2', {})
          if (res.ok === false) {
            return null
          }
          return res.value
        },
        A7: async ({ id }, { ask, child }) => {
          const res = await ask(child('card', id), 'Q2', {})
          if (false === res.ok) return null
          return res.value
        },
        A8: async ({ id }, { ask, child }) => {
          const res = await ask(child('card', id), 'Q2', {})
          if (res.ok !== true) throw new Error('failed')
          return res.value
        },
        A9: async ({ id }, { ask, child }) => {
          const res = await ask(child('card', id), 'Q2', {})
          return !res.ok ? null : res.value
        },
        A10: async ({ id }, { ask, child }) => {
          const res = await ask(child('card', id), 'Q2', {})
          return res.ok === true ? res.value : null
        },
        A11: async ({ id }, { ask, child }) => {
          const target = child('card', id)
          const res = await ask(target, 'Q2', {})
          return res
        },
        A12: async ({ id }, { ask, child }) => {
          const res = await ask(child('card', id), 'Q2', {})
          return res.ok
        },
        A13: async ({ id }, { ask, child }) => {
          const res = await ask(child('card', id), 'Q2', {})
          return res.ok !== false ? res.value : null
        },
        A14: async ({ id }, { ask, child }) => {
          const target = child('card', id)
          return ask(target, 'Q2', {})
        },
      },
    },
  },
})`)
      const g = gs[1]!
      strictEqual(g.complete, true, JSON.stringify(g.findings))
      strictEqual(g.findings.length, 1)
      strictEqual(g.findings[0]!.kind, 'advisory')
      strictEqual(
        g.findings[0]!.message,
        "14 handlers in active forward directly to child 'card' (A1 (answering), A2 (answering), A3 (answering), A4 (answering), A5 (answering), A6 (answering), A7 (answering), A8 (answering), A9 (answering), A10 (answering), A11 (answering), A12 (answering), A13 (answering), A14 (answering)): address child 'card' directly (e.g. via a direct child handle or useState) or register it as its own system instead of forwarding through this state",
      )
    },
  ],
  [
    'mixed `on` and `answers` pass-throughs combine into one cluster while non-pure, transforming, or stateful `answers` shapes do not count',
    () => {
      const gs = graphsIn(`
${childDecl}
const helper = (x: number) => x
const buildExport = (_header: string, _outcome: Outcome<number>): string => 'export'
const unwrap = (outcome: Outcome<number>): number => (outcome.ok ? outcome.value : 0)
type HostShape = {
  data: { count: number; ready: boolean; canRead: boolean; header: string; owner: string }
  starts: { editor: typeof childState }
  states: { idle: {}; done: {} }
}
type HostEvent = { type: 'E1' } | { type: 'E2' }
type HostAsks = {
  PURE_ASK: { args: {}; answer: Outcome<number> }
  WITH_ANSWERED: { args: {}; answer: number }
  WITH_GUARD_FIRST: { args: {}; answer: Outcome<number> | null }
  WITH_ELSE: { args: {}; answer: number }
  WITH_NON_EXIT_IF: { args: {}; answer: Outcome<number> }
  WITH_NON_EXIT_BLOCK: { args: {}; answer: Outcome<number> }
  WITH_MULTI_BLOCK: { args: {}; answer: number }
  WITH_FOUR_STMTS: { args: {}; answer: number }
  WITH_TWO_NO_RET: { args: {}; answer: undefined }
  WITH_TWO_EMPTY_RET: { args: {}; answer: undefined }
  WITH_TWO_ASKS: { args: {}; answer: Outcome<number> | null }
  WITH_COND_EXPR: { args: {}; answer: Outcome<number> | null }
  WITH_OTHER_CALL: { args: {}; answer: number }
  WITH_TWO_DECLS: { args: {}; answer: Outcome<number> }
  WITH_UNINIT_DECL: { args: {}; answer: number }
  WITH_EMPTY_RET: { args: {}; answer: undefined }
  WITH_PEER_ASK: { args: {}; answer: Outcome<number> }
  WITH_WRAPPER_CALL: { args: {}; answer: string }
  WITH_DATA_WRAPPER: { args: {}; answer: string }
  WITH_UNWRAP_HELPER: { args: {}; answer: number }
  WITH_OBJ_TRANSFORM: { args: {}; answer: { count: number; owner: string } | null }
  WITH_PURE_TRANSFORM: { args: {}; answer: { count: number; tagged: boolean } | null }
  WITH_NEG_TRANSFORM: { args: {}; answer: { count: number; tagged: boolean } | null }
  WITH_THREE_TRANSFORM: { args: {}; answer: { count: number; tagged: boolean } | null }
  WITH_EXTRA_DATA_COND: { args: {}; answer: number | null }
  WITH_EXTRA_ARG_COND: { args: { allow: boolean }; answer: number | null }
  WITH_WRONG_POLARITY: { args: {}; answer: number | null }
  WITH_UNRELATED_COND: { args: { flag: boolean }; answer: Outcome<number> | null }
  WITH_NON_BOOL_CMP: { args: { flag: boolean }; answer: Outcome<number> | null }
  WITH_NON_EQ_OP: { args: {}; answer: Outcome<number> | null }
  WITH_NEQ_NON_BOOL: { args: { flag: boolean }; answer: Outcome<number> | null }
  WITH_OTHER_OK_CMP: { args: { other: { ok: boolean } }; answer: Outcome<number> | null }
  WITH_OTHER_NOT_OK: { args: { other: { ok: boolean } }; answer: Outcome<number> | null }
  WITH_UNARY_PLUS: { args: {}; answer: Outcome<number> | null }
  WITH_OTHER_VAR_RET: { args: { fallback: number }; answer: number }
  WITH_FAILURE_PROP: { args: {}; answer: unknown }
  WITH_NON_OK_PROP: { args: {}; answer: unknown }
  WITH_DESTRUCTURED_ASK: { args: {}; answer: boolean }
  WITH_SIGNAL_USE: { args: {}; answer: Outcome<number> }
}
export const host = state<HostShape, HostEvent, HostAsks>()({
  initial: 'idle',
  data: { count: 0, ready: true, canRead: true, header: 'h', owner: 'me' },
  starts: (start) => ({ editor: start(childState) }),
  on: {
    E1: (_, { tell, child }) => { tell(child('editor'), { type: 'A' }) },
    E2: (_, { tell, child }) => { tell(child('editor'), { type: 'B' }) },
  },
  answers: {
    PURE_ASK: async (_, { ask, child }) => {
      return await ask(child('editor'), 'Q2', {})
    },
    WITH_ANSWERED: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return res.ok ? res.value : answered(0, { at: 'done' })
    },
    WITH_GUARD_FIRST: async (_, { data, ask, child }) => {
      if (!data.ready) return null
      return await ask(child('editor'), 'Q2', {})
    },
    WITH_ELSE: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (!res.ok) return 0
      else void res
      return res.value
    },
    WITH_NON_EXIT_IF: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (!res.ok) void res
      return res
    },
    WITH_NON_EXIT_BLOCK: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (!res.ok) {
        void res
      }
      return res
    },
    WITH_MULTI_BLOCK: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (!res.ok) {
        return 0
        void res
      }
      return res.value
    },
    WITH_FOUR_STMTS: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (!res.ok) return 0
      return res.value
      function unused() {
        return 1
      }
    },
    WITH_TWO_NO_RET: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      void res
    },
    WITH_TWO_EMPTY_RET: async (_, { ask, child }) => {
      const _res = await ask(child('editor'), 'Q2', {})
      return
    },
    WITH_TWO_ASKS: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return res.ok ? await ask(child('editor'), 'Q3', {}) : null
    },
    WITH_COND_EXPR: async (_, { data, ask, child }) => (data.ready ? await ask(child('editor'), 'Q2', {}) : null),
    WITH_OTHER_CALL: () => helper(1),
    WITH_TWO_DECLS: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {}), _extra = 1
      return res
    },
    WITH_UNINIT_DECL: () => {
      let x: number | undefined
      return x ?? 0
    },
    WITH_EMPTY_RET: () => {
      return
    },
    WITH_PEER_ASK: async (_, { ask }) => await ask('other', 'Q2', {}),
    WITH_WRAPPER_CALL: async (_, { ask, child }) => buildExport('hdr', await ask(child('editor'), 'Q2', {})),
    WITH_DATA_WRAPPER: async (_, { data, ask, child }) => buildExport(data.header, await ask(child('editor'), 'Q2', {})),
    WITH_UNWRAP_HELPER: async (_, { ask, child }) => unwrap(await ask(child('editor'), 'Q2', {})),
    WITH_OBJ_TRANSFORM: async (_, { data, ask, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return res.ok ? { ...res.value, owner: data.owner } : null
    },
    WITH_PURE_TRANSFORM: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return res.ok ? { ...res.value, tagged: true } : null
    },
    WITH_NEG_TRANSFORM: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return !res.ok ? null : { ...res.value, tagged: true }
    },
    WITH_THREE_TRANSFORM: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      if (!res.ok) return null
      return { ...res.value, tagged: true }
    },
    WITH_EXTRA_DATA_COND: async (_, { data, ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (!res.ok || !data.canRead) return null
      return res.value
    },
    WITH_EXTRA_ARG_COND: async ({ allow }, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (!res.ok || !allow) return null
      return res.value
    },
    WITH_WRONG_POLARITY: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (res.ok) return null
      return null
    },
    WITH_UNRELATED_COND: async ({ flag }, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return flag ? null : res
    },
    WITH_NON_BOOL_CMP: async ({ flag }, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (res.ok === flag) return null
      return res
    },
    WITH_NON_EQ_OP: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (res.ok && true) return null
      return res
    },
    WITH_NEQ_NON_BOOL: async ({ flag }, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return res.ok !== flag ? res : null
    },
    WITH_OTHER_OK_CMP: async ({ other }, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (other.ok === false) return null
      return res
    },
    WITH_OTHER_NOT_OK: async ({ other }, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (!other.ok) return null
      return res
    },
    WITH_UNARY_PLUS: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (+res.ok) return null
      return res
    },
    WITH_OTHER_VAR_RET: async ({ fallback }, { ask, child }) => {
      const _res = await ask(child('editor'), 'Q2', {})
      return fallback
    },
    WITH_FAILURE_PROP: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return res.toString
    },
    WITH_NON_OK_PROP: async (_, { ask, child }) => (await ask(child('editor'), 'Q2', {})).ok ? 1 : (await ask(child('editor'), 'Q3', {})),
    WITH_DESTRUCTURED_ASK: async (_, { ask, child }) => {
      const { ok } = await ask(child('editor'), 'Q2', {})
      return ok
    },
    WITH_SIGNAL_USE: async (_, { ask, child, signal }) => {
      return ask(child('editor'), 'Q2', (void signal, {}))
    },
  },
  states: { idle: {}, done: {} },
})`)
      const g = gs[1]!
      strictEqual(g.complete, true, JSON.stringify(g.findings))
      const advisories = g.findings.filter((f) => f.kind === 'advisory')
      strictEqual(advisories.length, 1)
      strictEqual(
        advisories[0]!.message,
        "3 handlers forward directly to child 'editor' (E1, E2, PURE_ASK (answering)): address child 'editor' directly (e.g. via a direct child handle or useState) or register it as its own system instead of forwarding through this state",
      )
    },
  ],
  [
    'any extra scope operation inside a delegating `answers` handler disqualifies it from being a pure pass-through',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostShape = {
  starts: { editor: typeof childState }
  calls: { work: 'single' }
  arms: { tick: 'single' }
}
type HostEvent = { type: 'PING' }
type HostAsks = {
  OP_TELL: { args: {}; answer: Outcome<number> }
  OP_BROADCAST: { args: {}; answer: Outcome<number> }
  OP_CALL: { args: {}; answer: Outcome<number> }
  OP_CANCEL: { args: {}; answer: Outcome<number> }
  OP_ARM: { args: {}; answer: Outcome<number> }
  OP_DISARM: { args: {}; answer: Outcome<number> }
  OP_RAISE: { args: {}; answer: Outcome<number> }
  OP_READ: { args: {}; answer: Outcome<number> }
  OP_ON_EXIT: { args: {}; answer: Outcome<number> }
  OP_DEFER: { args: {}; answer: Outcome<number> }
  OP_SLEEP: { args: {}; answer: Outcome<number> }
  OP_OUTSIDE: { args: {}; answer: Outcome<number> }
  OP_REPORT: { args: {}; answer: Outcome<number> }
  OP_PROGRESS: { args: {}; answer: Outcome<number>; progress: number }
  PURE_1: { args: {}; answer: Outcome<number> }
  PURE_2: { args: {}; answer: Outcome<number> }
}
export const host = state<HostShape, HostEvent, HostAsks>()({
  starts: (start) => ({ editor: start(childState) }),
  calls: ({ single }) => ({ work: single({ work: async () => 1 }) }),
  arms: ({ single }) => ({ tick: single({ after: 100 }) }),
  on: { PING: () => {} },
  answers: {
    OP_TELL: async (_, { ask, tell, child }) => ask(child('editor'), 'Q2', (tell('audit', { type: 'LOG' }), {})),
    OP_BROADCAST: async (_, { ask, broadcast, child }) =>
      ask(child('editor'), 'Q2', (broadcast('ch', { type: 'LOG' }), {})),
    OP_CALL: async (_, { ask, call, child }) => ask(child('editor'), 'Q2', (call('work'), {})),
    OP_CANCEL: async (_, { ask, cancel, child }) => ask(child('editor'), 'Q2', (cancel('work'), {})),
    OP_ARM: async (_, { ask, arm, child }) => ask(child('editor'), 'Q2', (arm('tick'), {})),
    OP_DISARM: async (_, { ask, disarm, child }) => ask(child('editor'), 'Q2', (disarm('tick'), {})),
    OP_RAISE: async (_, { ask, raise, child }) => ask(child('editor'), 'Q2', (raise({ type: 'PING' }), {})),
    OP_READ: async (_, { ask, read, child }) => ask(child('editor'), 'Q2', (read(child('editor')), {})),
    OP_ON_EXIT: async (_, { ask, onExit, child }) => ask(child('editor'), 'Q2', (onExit(() => {}), {})),
    OP_DEFER: async (_, { ask, defer, child }) => ask(child('editor'), 'Q2', (defer(() => {}), {})),
    OP_SLEEP: async (_, { ask, sleep, child }) => ask(child('editor'), 'Q2', (void sleep(1), {})),
    OP_OUTSIDE: async (_, { ask, outside, child }) =>
      ask(child('editor'), 'Q2', (void outside(() => Promise.resolve(1)), {})),
    OP_REPORT: async (_, { ask, report, child }) => ask(child('editor'), 'Q2', (report('note'), {})),
    OP_PROGRESS: async (_, { ask, progress, child }) => ask(child('editor'), 'Q2', (progress(1), {})),
    PURE_1: (_, { ask, child }) => ask(child('editor'), 'Q2', {}),
    PURE_2: (_, { ask, child }) => ask(child('editor'), 'Q3', {}),
  },
})`)
      const g = gs[1]!
      deepStrictEqual(
        g.findings.filter((f) => f.kind === 'advisory'),
        [],
      )
    },
  ],
  [
    'fewer than three pure `answers` pass-throughs, or dynamic/zero-arg `tell`/`ask`/`child`, do not trigger an advisory',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostShape = { starts: { editor: typeof childState } }
type HostEvent = { type: 'DYN'; slot: string } | { type: 'ZERO' } | { type: 'LET_CHILD' }
type HostAsks = {
  A1: { args: {}; answer: unknown }
  A2: { args: {}; answer: unknown }
  DYN_ASK: { args: { slot: string }; answer: unknown }
  NON_OK_DIRECT: { args: {}; answer: unknown }
}
export const host = state<HostShape, HostEvent, HostAsks>()({
  starts: (start) => ({ editor: start(childState) }),
  on: {
    DYN: ({ slot }, { tell, child }) => { (tell as any)((child as any)(slot), { type: 'A' }) },
    ZERO: (_, { tell, child }) => { (tell as any)(); (child as any)() },
    LET_CHILD: (_, { tell, child }) => {
      let ed = child('editor')
      tell(ed, { type: 'A' })
    },
  },
  answers: {
    A1: (_, { ask, child }) => ask(child('editor'), 'Q2', {}),
    A2: (_, { ask, child }) => ask(child('editor'), 'Q3', {}),
    DYN_ASK: ({ slot }, { ask, child }) => (ask as any)((child as any)(slot), 'Q2', {}),
    NON_OK_DIRECT: async (_, { ask, child }) => (await ask(child('editor'), 'Q2', {})).toString,
  },
})`)
      const g = gs[1]!
      deepStrictEqual(
        g.findings.filter((f) => f.kind === 'advisory'),
        [],
      )
    },
  ],
  [
    'a single handler cancelling three or more distinct call names emits an advisory finding in `findings` and `text`',
    () => {
      const gs = graphsIn(`
type S = {
  calls: { details: 'single'; comments: 'single'; threads: 'single' }
  states: { viewing: {} }
}
type E = { type: 'RESET' }
const DETAILS = 'details'
export const s = state<S, E>()({
  initial: 'viewing',
  calls: ({ single }) => ({
    details: single({ work: async () => 1 }),
    comments: single({ work: async () => 2 }),
    threads: single({ work: async () => 3 }),
  }),
  states: {
    viewing: {
      on: {
        RESET: (_, { cancel }) => {
          cancel(DETAILS)
          cancel('comments')
          cancel('threads')
        },
      },
    },
  },
})`)
      const g = gs[0]!
      strictEqual(g.complete, true)
      strictEqual(g.findings.length, 1)
      strictEqual(g.findings[0]!.kind, 'advisory')
      strictEqual(
        g.findings[0]!.message,
        'RESET in viewing cancels 3 calls (details, comments, threads): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
      )
      ok(g.text.includes(`findings: ${g.findings[0]!.message}`), g.text)
    },
  ],
  [
    'multi-call cancel advisory triggers across `scope.cancel`, `setup` (inline and named), `run`, `failed`, `answers`, `calls.*.done`, and `arms.*.expired`',
    () => {
      const found = findingsIn(`
import type { EventScope } from '${srcIndex}'
type S = {
  calls: { a: 'single'; b: 'single'; c: 'single' }
  arms: { t: 'single' }
  states: { active: {} }
}
type E = { type: 'ARM' }
type A = { CLEAR: { args: {}; answer: true } }
export const s = state<S, E, A>()({
  initial: 'active',
  calls: ({ single }) => ({
    a: single({
      work: async () => 1,
      done: (_, scope) => {
        scope.cancel('a')
        scope.cancel('b')
        scope.cancel('c')
      },
    }),
    b: single({ work: async () => 2 }),
    c: single({ work: async () => 3 }),
  }),
  arms: ({ single }) => ({
    t: single({
      after: 100,
      expired: ({ cancel }) => {
        cancel('a')
        cancel('b')
        cancel('c')
      },
    }),
  }),
  on: { ARM: (_, { arm }) => { arm('t') } },
  answers: {
    CLEAR: (_, { cancel }) => {
      cancel('a')
      cancel('b')
      cancel('c')
      return true as const
    },
  },
  setup: ({ cancel }) => {
    return () => {
      cancel('a')
      cancel('b')
      cancel('c')
    }
  },
  run: async ({ cancel }) => {
    cancel('a')
    cancel('b')
    cancel('c')
  },
  failed: (_, { cancel }) => {
    cancel('a')
    cancel('b')
    cancel('c')
  },
  states: { active: {} },
})
type NamedS = { calls: { a: 'single'; b: 'single'; c: 'single' } }
const mySetup = ({ cancel }: EventScope<NamedS, '', never, {}>) => {
  cancel('a')
  cancel('b')
  cancel('c')
}
export const named = state<NamedS>()({
  calls: ({ single }) => ({
    a: single({ work: async () => 1 }),
    b: single({ work: async () => 2 }),
    c: single({ work: async () => 3 }),
  }),
  setup: mySetup,
})`)
      deepStrictEqual(found[0], [
        'a (done) cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        't (expired) cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'CLEAR (answering) cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'setup cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'run cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'failed cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
      ])
      deepStrictEqual(found[1], [
        'setup cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
      ])
    },
  ],
  [
    'multi-call cancel is path-sensitive: mutually exclusive branches and separate callbacks do not union, while a single branch or callback cancelling 3 calls does trigger',
    () => {
      const found = findingsIn(`
const listen = (_cb: () => void) => {}
type S = {
  calls: { a: 'single'; b: 'single'; c: 'single'; d: 'single'; e: 'single'; f: 'single' }
}
type E =
  | { type: 'SWITCH_ONE'; job: 'a' | 'b' | 'c' }
  | { type: 'IF_ELSE_ONE'; job: 'a' | 'b' | 'c' }
  | { type: 'TERNARY_ONE'; job: 'a' | 'b' | 'c' }
  | { type: 'SEPARATE_CBS' }
  | { type: 'IF_SINGLE_BRANCH'; flag: boolean }
  | { type: 'ELSE_SINGLE_BRANCH'; flag: boolean }
  | { type: 'EQUAL_BRANCHES'; flag: boolean }
  | { type: 'SWITCH_SINGLE_CASE'; job: 'one' | 'all' }
  | { type: 'TERNARY_BRANCH'; flag: boolean }
  | { type: 'COND_PLUS_BRANCH'; flag: boolean }
  | { type: 'OVERLOAD_CB' }
export const s = state<S, E>()({
  calls: ({ single }) => ({
    a: single({ work: async () => 1 }),
    b: single({ work: async () => 2 }),
    c: single({ work: async () => 3 }),
    d: single({ work: async () => 4 }),
    e: single({ work: async () => 5 }),
    f: single({ work: async () => 6 }),
  }),
  setup: ({ cancel }) => {
    listen(() => { cancel('a') })
    listen(() => { cancel('b') })
    listen(() => { cancel('c') })
  },
  on: {
    SWITCH_ONE: ({ job }, { cancel }) => {
      switch (job) {
        case 'a':
          cancel('a')
          break
        case 'b':
          cancel('b')
          break
        case 'c':
          cancel('c')
          break
      }
    },
    IF_ELSE_ONE: ({ job }, { cancel }) => {
      if (job === 'a') cancel('a')
      else if (job === 'b') cancel('b')
      else cancel('c')
    },
    TERNARY_ONE: ({ job }, { cancel }) => {
      job === 'a' ? cancel('a') : job === 'b' ? cancel('b') : cancel('c')
    },
    SEPARATE_CBS: (_, { cancel, onExit }) => {
      cancel('a')
      cancel('b')
      onExit(() => {
        cancel('c')
        cancel('d')
      })
    },
    IF_SINGLE_BRANCH: ({ flag }, { cancel }) => {
      if (flag) {
        cancel('a')
        cancel('b')
        cancel('c')
      }
    },
    ELSE_SINGLE_BRANCH: ({ flag }, { cancel }) => {
      if (flag) {
        cancel('a')
      } else {
        cancel('b')
        cancel('c')
        cancel('d')
      }
    },
    EQUAL_BRANCHES: ({ flag }, { cancel }) => {
      if (flag) {
        cancel('a')
        cancel('b')
        cancel('c')
      } else {
        cancel('d')
        cancel('e')
        cancel('f')
      }
    },
    SWITCH_SINGLE_CASE: ({ job }, { cancel }) => {
      switch (job) {
        case 'one':
          cancel('a')
          break
        case 'all':
          cancel('a')
          cancel('b')
          cancel('c')
          break
      }
    },
    TERNARY_BRANCH: ({ flag }, { cancel }) => {
      flag ? cancel('a') : (cancel('b'), cancel('c'), cancel('d'))
    },
    COND_PLUS_BRANCH: ({ flag }, { cancel }) => {
      if ((cancel('a'), flag)) {
        cancel('b')
        cancel('c')
      }
    },
    OVERLOAD_CB: (_, { cancel }) => {
      function helper(x: string): void
      function helper(x: number): void
      function helper(_x: string | number): void {
        cancel('a')
        cancel('b')
        cancel('c')
      }
      helper(1)
    },
  },
})`)
      deepStrictEqual(found[0], [
        'IF_SINGLE_BRANCH cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'ELSE_SINGLE_BRANCH cancels 3 calls (b, c, d): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'EQUAL_BRANCHES cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'SWITCH_SINGLE_CASE cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'TERNARY_BRANCH cancels 3 calls (b, c, d): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'COND_PLUS_BRANCH cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'OVERLOAD_CB cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
      ])
    },
  ],
  [
    'cancelling two distinct calls, repeating the same call name, splitting across handlers, or calling non-scope/dynamic `cancel` do not trigger',
    () => {
      const gs = graphsIn(`
type S = {
  calls: { a: 'each'; b: 'single'; c: 'single' }
}
type E =
  | { type: 'TWO' }
  | { type: 'SAME_THREE' }
  | { type: 'ONE_A' }
  | { type: 'ONE_B' }
  | { type: 'ONE_C' }
  | { type: 'LOCAL' }
  | { type: 'TWO_STATIC_ONE_DYN'; name: 'a' | 'b' | 'c' }
export const s = state<S, E>()({
  calls: ({ single, each }) => ({
    a: each({ work: async () => 1 }),
    b: single({ work: async () => 2 }),
    c: single({ work: async () => 3 }),
  }),
  on: {
    TWO: (_, { cancel }) => {
      cancel('a')
      cancel('b')
    },
    SAME_THREE: (_, { cancel }) => {
      cancel('a', 'k1')
      cancel('a', 'k2')
      cancel('a', 'k3')
    },
    ONE_A: (_, { cancel }) => { cancel('a') },
    ONE_B: (_, { cancel }) => { cancel('b') },
    ONE_C: (_, { cancel }) => { cancel('c') },
    LOCAL: () => {
      const cancel = (_name: string) => {}
      cancel('a')
      cancel('b')
      cancel('c')
    },
    TWO_STATIC_ONE_DYN: ({ name }, { cancel }) => {
      cancel('a')
      cancel('b')
      cancel(name)
      ;(cancel as any)()
    },
  },
})`)
      const g = gs[0]!
      deepStrictEqual(
        g.findings.filter((f) => f.kind === 'advisory'),
        [],
      )
    },
  ],
  [
    'CLI `--check` and `--strict` pass on advisory-only complete graphs, while `--json` surfaces the advisory finding',
    () => {
      const advisorySrc = `
type S = { calls: { details: 'single'; comments: 'single'; threads: 'single' } }
type E = { type: 'RESET' }
export const s = state<S, E>()({
  calls: ({ single }) => ({
    details: single({ work: async () => 1 }),
    comments: single({ work: async () => 2 }),
    threads: single({ work: async () => 3 }),
  }),
  on: {
    RESET: (_, { cancel }) => {
      cancel('details')
      cancel('comments')
      cancel('threads')
    },
  },
})`
      const ran = written(advisorySrc, {}, (file) => ({
        plain: runCli('--tsconfig', tsconfig, file),
        check: runCli('--tsconfig', tsconfig, '--check', file),
        strict: runCli('--tsconfig', tsconfig, '--strict', file),
        strictJson: runCli('--tsconfig', tsconfig, '--strict', '--json', file),
      }))
      strictEqual(ran.plain.status, 0, ran.plain.err)
      ok(ran.plain.out.includes('RESET cancels 3 calls (details, comments, threads)'), ran.plain.out)
      strictEqual(ran.check.status, 0, ran.check.err)
      strictEqual(ran.strict.status, 0, ran.strict.err)
      strictEqual(ran.strictJson.status, 0, ran.strictJson.err)
      strictEqual(ran.strictJson.err, '')
      const parsed = JSON.parse(ran.strictJson.out) as {
        version: number
        files: Array<{
          graphs: Array<{ complete: boolean; findings: Array<{ kind: string; message: string }> }>
        }>
      }
      strictEqual(parsed.version, 1)
      strictEqual(parsed.files[0]!.graphs[0]!.complete, true)
      strictEqual(parsed.files[0]!.graphs[0]!.findings.length, 1)
      strictEqual(parsed.files[0]!.graphs[0]!.findings[0]!.kind, 'advisory')
    },
  ],
  [
    'CLI `--strict --json` excludes advisory findings from the blocking finding count when another finding fails the run',
    () => {
      const mixedSrc = `
type S = {
  calls: { details: 'single'; comments: 'single'; threads: 'single' }
  states: { a: {}; dead: {} }
}
type E = { type: 'RESET' }
export const s = state<S, E>()({
  initial: 'a',
  calls: ({ single }) => ({
    details: single({ work: async () => 1 }),
    comments: single({ work: async () => 2 }),
    threads: single({ work: async () => 3 }),
  }),
  on: {
    RESET: (_, { cancel }) => {
      cancel('details')
      cancel('comments')
      cancel('threads')
    },
  },
  states: { a: {}, dead: {} },
})`
      const res = written(mixedSrc, {}, (file) => runCli('--tsconfig', tsconfig, '--strict', '--json', file))
      strictEqual(res.status, 1)
      strictEqual(res.err, 'apack-state-graph --strict failed: 1 finding(s) in 1 file(s)\n')
      const parsed = JSON.parse(res.out) as {
        files: Array<{ graphs: Array<{ findings: Array<{ kind: string }> }> }>
      }
      deepStrictEqual(
        parsed.files[0]!.graphs[0]!.findings.map((f) => f.kind),
        ['defect', 'advisory'],
      )
    },
  ],
  [
    'CLI `--compose --strict`, `--check --compose --json`, and `--strict --compose --json` keep advisory findings non-blocking and preserve composed output',
    () => {
      const advisorySrc = `
type S = { calls: { details: 'single'; comments: 'single'; threads: 'single' } }
type E = { type: 'RESET' }
export const s = state<S, E>()({
  calls: ({ single }) => ({
    details: single({ work: async () => 1 }),
    comments: single({ work: async () => 2 }),
    threads: single({ work: async () => 3 }),
  }),
  on: {
    RESET: (_, { cancel }) => {
      cancel('details')
      cancel('comments')
      cancel('threads')
    },
  },
})`
      const ran = written(advisorySrc, {}, (file) => ({
        composeStrict: runCli('--tsconfig', tsconfig, '--compose', '--strict', file),
        checkComposeJson: runCli('--tsconfig', tsconfig, '--check', '--compose', '--json', file),
        strictComposeJson: runCli('--tsconfig', tsconfig, '--strict', '--compose', '--json', file),
      }))
      strictEqual(ran.composeStrict.status, 0, ran.composeStrict.err)
      strictEqual(ran.composeStrict.err, '')
      strictEqual(ran.checkComposeJson.status, 0, ran.checkComposeJson.err)
      strictEqual(ran.checkComposeJson.err, '')
      strictEqual(ran.strictComposeJson.status, 0, ran.strictComposeJson.err)
      strictEqual(ran.strictComposeJson.err, '')
      for (const res of [ran.checkComposeJson, ran.strictComposeJson]) {
        const parsed = JSON.parse(res.out) as {
          version: number
          files: Array<{
            graphs: Array<{ complete: boolean; findings: Array<{ kind: string; message: string }> }>
          }>
          composed?: { states: string[]; links: unknown[]; findings: unknown[] }
        }
        strictEqual(parsed.version, 1)
        strictEqual(parsed.files[0]!.graphs[0]!.complete, true)
        deepStrictEqual(
          parsed.files[0]!.graphs[0]!.findings.map((f) => f.kind),
          ['advisory'],
        )
        ok(parsed.composed, 'expected composed block in JSON envelope')
        deepStrictEqual(parsed.composed.states, ['S'])
        deepStrictEqual(parsed.composed.findings, [])
      }
    },
  ],
])
