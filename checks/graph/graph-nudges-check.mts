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
      ok(g.text.includes(`findings: [advisory] ${g.findings[0]!.message}`), g.text)
    },
  ],
  [
    'concise arrow `() => tell(...)`, `return tell(...)`, and `as` / `satisfies` child assertions count as pure `on` pass-throughs',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostShape = { starts: { editor: typeof childState } }
type HostEvent =
  | { type: 'A' }
  | { type: 'B' }
  | { type: 'C' }
  | { type: 'D' }
  | { type: 'E' }
  | { type: 'F' }
export const host = state<HostShape, HostEvent>()({
  starts: (start) => ({ editor: start(childState) }),
  on: {
    A: (_, { tell, child }) => tell(child('editor'), { type: 'A' }),
    B: (_, { tell, child }) => {
      return tell(child('editor'), { type: 'B' })
    },
    C: (_, { tell, child }) => {
      tell(child('editor') as never, { type: 'C' })
    },
    D: (_, { tell, child }) => {
      const ed = child('editor') as never
      tell(ed, { type: 'D' })
    },
    E: (_, { tell, child }) => {
      const ed = child('editor')
      tell(ed as never, { type: 'E' })
    },
    F: (_, { tell, child }) => {
      tell(child('editor') satisfies unknown, { type: 'F' })
    },
  },
})`)
      const advisories = gs[1]!.findings.filter((f) => f.kind === 'advisory')
      strictEqual(advisories.length, 1)
      strictEqual(
        advisories[0]!.message,
        "6 handlers forward directly to child 'editor' (A, B, C, D, E, F): address child 'editor' directly (e.g. via a direct child handle or useState) or register it as its own system instead of forwarding through this state",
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
const sanitizeAndLog = (_ev: unknown): { type: 'A' } => ({ type: 'A' })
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
  | { type: 'ENRICH_WITH_ROOT_SIGNAL' }
  | { type: 'MULTI_DECL_CHILD' }
  | { type: 'PEER_TELL' }
  | { type: 'LOCAL_TELL' }
  | { type: 'LOCAL_CHILD' }
  | { type: 'SANITIZE_CALL' }
  | { type: 'WITH_UNINIT_BEFORE_TELL' }
  | { type: 'WITH_CONST_TELL' }
  | { type: 'WITH_NESTED_FN_ARG' }
  | { type: 'WITH_CONCISE_COMMA_MOVE' }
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
    ENRICH_WITH_ROOT_SIGNAL: (_, { rootSignal, tell, child }) => {
      tell(child('editor', 't1'), { type: 'A', payload: rootSignal })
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
    SANITIZE_CALL: (ev, { tell, child }) => {
      tell(child('editor', 't1'), sanitizeAndLog(ev))
    },
    WITH_UNINIT_BEFORE_TELL: (_, { tell, child }) => {
      let _u: number | undefined
      tell(child('editor', 't1'), { type: 'A' })
    },
    WITH_CONST_TELL: (_, { tell, child }) => {
      const _x = tell(child('editor', 't1'), { type: 'A' })
    },
    WITH_NESTED_FN_ARG: (_, { tell, child }) => {
      tell(child('editor', 't1'), { type: 'A', payload: () => 1 })
    },
    WITH_CONCISE_COMMA_MOVE: (_, { tell, child }) => (tell(child('editor', 't1'), { type: 'A' }), { at: 'done' }),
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
  A3: { args: { id: string }; answer: boolean }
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
  A15: { args: { id: string }; answer: number; refuses: 'unavailable' }
  A16: { args: { id: string }; answer: number | null }
  A17: { args: { id: string }; answer: number | null }
  A18: { args: { id: string }; answer: number | undefined }
  A19: { args: { id: string }; answer: number | boolean }
  A20: { args: { id: string }; answer: number }
  A21: { args: { id: string }; answer: number | string }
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
          return (await ask(child('card', id), 'Q3', {})).ok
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
        A15: async ({ id }, { ask, child, refuse }) => {
          const res = await ask(child('card', id), 'Q2', {})
          if (res.ok) return res.value
          throw refuse('unavailable', res.failure.message)
        },
        A16: async ({ id }, { ask, child }) => {
          const res = await ask(child('card', id), 'Q2', {})
          if (res.ok) {
            return res.value
          }
          return null
        },
        A17: async ({ id }, { ask, child }) => {
          const res = await ask(child('card', id), 'Q2', {})
          if (res.ok) {
            return res.value
          } else {
            return null
          }
        },
        A18: async ({ id }, { ask, child }) => {
          const res = await ask(child('card', id), 'Q2', {})
          return res.ok ? res.value : undefined
        },
        A19: async ({ id }, { ask, child }) => {
          const res = await ask(child('card', id), 'Q2', {})
          return res.ok ? res.value : false
        },
        A20: async ({ id }, { ask, child }) => {
          const res = await ask(child('card', id), 'Q2', {})
          return res.ok ? res.value : 0
        },
        A21: async ({ id }, { ask, child }) => {
          const res = await ask(child('card', id), 'Q2', {})
          return res.ok ? res.value : ''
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
        "21 handlers in active forward directly to child 'card' (A1 (answering), A2 (answering), A3 (answering), A4 (answering), A5 (answering), A6 (answering), A7 (answering), A8 (answering), A9 (answering), A10 (answering), A11 (answering), A12 (answering), A13 (answering), A14 (answering), A15 (answering), A16 (answering), A17 (answering), A18 (answering), A19 (answering), A20 (answering), A21 (answering)): address child 'card' directly (e.g. via a direct child handle or useState) or register it as its own system instead of forwarding through this state",
      )
    },
  ],
  [
    'single-arg answered(...) pass-throughs count while stateful, empty, spread, or `on`-side answered(...) calls do not',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostShape = {
  data: { count: number }
  starts: { editor: typeof childState }
}
type HostEvent = { type: 'E1' } | { type: 'E2' } | { type: 'E3' }
type HostAsks = {
  PURE_A: { args: {}; answer: Outcome<number> }
  PURE_B: { args: {}; answer: number | null }
  PURE_C: { args: {}; answer: number | null }
  PURE_D: { args: {}; answer: number | null }
  PURE_E: { args: {}; answer: Outcome<number> }
  NESTED_A: { args: {}; answer: unknown }
  NESTED_B: { args: {}; answer: unknown }
  NESTED_C: { args: {}; answer: unknown }
  NESTED_D: { args: {}; answer: unknown }
  ARG_ANSWERED: { args: {}; answer: Outcome<number> }
  TOO_MANY_ARGS: { args: {}; answer: number }
  SPREAD_SECOND: { args: {}; answer: number }
  STATEFUL: { args: {}; answer: number }
  SPREAD: { args: {}; answer: number }
  EMPTY: { args: {}; answer: unknown }
}
export const host = state<HostShape, HostEvent, HostAsks>()({
  data: { count: 0 },
  starts: (start) => ({ editor: start(childState) }),
  on: {
    E1: (_, { tell, child }) => {
      tell(child('editor'), answered({ type: 'A' }) as never)
    },
    E2: (_, { tell, child }) => {
      tell(child('editor'), answered({ type: 'B' }) as never)
    },
    E3: (_, { tell, child }) => {
      tell(child('editor'), answered({ type: 'C' }) as never)
    },
  },
  answers: {
    PURE_A: async (_, { ask, child }) => answered(await ask(child('editor'), 'Q2', {})),
    PURE_B: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return res.ok ? (answered(res.value)) : answered(null)
    },
    PURE_C: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return answered(res.ok ? res.value : null)
    },
    PURE_D: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (!res.ok) return answered(null)
      return answered(res.value)
    },
    PURE_E: async (_, { ask, child }) => answered(await ask(child('editor'), 'Q2', {}), undefined),
    NESTED_A: async (_, { ask, child }) => answered(answered(await ask(child('editor'), 'Q2', {}))),
    NESTED_B: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return answered(res.ok ? answered(res.value) : answered(null))
    },
    NESTED_C: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return answered(res.ok ? answered(res.value) : null)
    },
    NESTED_D: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return answered(res.ok ? res.value : answered(null))
    },
    ARG_ANSWERED: async (_, { ask, child }) => await ask(child('editor'), 'Q2', answered({}) as never),
    TOO_MANY_ARGS: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return (answered as (a: number, b: undefined, c: number) => number)(res.ok ? res.value : 0, undefined, 1)
    },
    SPREAD_SECOND: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      const rest = [undefined] as const
      return answered(res.ok ? res.value : 0, ...rest)
    },
    STATEFUL: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return answered(res.ok ? res.value : 0, { data: { count: 1 } })
    },
    SPREAD: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      const args = [res.ok ? res.value : 0] as const
      return answered(...args)
    },
    EMPTY: async (_, { ask, child }) => {
      await ask(child('editor'), 'Q2', {})
      return (answered as () => unknown)()
    },
  },
})`)
      const advisories = gs[1]!.findings.filter((f) => f.kind === 'advisory')
      strictEqual(advisories.length, 1)
      strictEqual(
        advisories[0]!.message,
        "5 handlers forward directly to child 'editor' (PURE_A (answering), PURE_B (answering), PURE_C (answering), PURE_D (answering), PURE_E (answering)): address child 'editor' directly (e.g. via a direct child handle or useState) or register it as its own system instead of forwarding through this state",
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
const computeA = (): string => 'rich'
const computeB = (): string => 'fallback'
const computeFallback = (): number => -1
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
  WITH_INLINE_TERNARY: { args: {}; answer: string }
  WITH_INLINE_NUM_TERNARY: { args: {}; answer: number }
  WITH_FALLBACK_CALL: { args: {}; answer: number }
  WITH_POS_NON_EXIT_THIRD: { args: {}; answer: number | undefined }
  WITH_POS_EMPTY_RET: { args: {}; answer: undefined }
  WITH_NEG_EMPTY_RET: { args: {}; answer: undefined }
  WITH_POS_MULTI_BLOCK: { args: {}; answer: number | null }
  WITH_POS_THROW_RES: { args: {}; answer: null }
  WITH_POS_UNRELATED_IF: { args: { flag: boolean }; answer: Outcome<number> | null }
  WITH_NEG_UNRELATED_IF: { args: { flag: boolean }; answer: Outcome<number> | null }
  WITH_THREE_NON_IF: { args: {}; answer: Outcome<number> }
  WITH_FALLBACK_PARAM: { args: { fallback: number }; answer: number }
  WITH_CONCISE_COMMA_NULL: { args: {}; answer: null }
  WITH_IF_BEFORE_ASK: { args: { flag: boolean }; answer: Outcome<number> | null }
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
    WITH_INLINE_TERNARY: async (_, { ask, child }) =>
      (await ask(child('editor'), 'Q2', {})).ok ? computeA() : computeB(),
    WITH_INLINE_NUM_TERNARY: async (_, { ask, child }) => ((await ask(child('editor'), 'Q2', {})).ok ? 1 : 0),
    WITH_FALLBACK_CALL: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (!res.ok) return computeFallback()
      return res.value
    },
    WITH_POS_NON_EXIT_THIRD: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (res.ok) return res.value
      void res
    },
    WITH_POS_EMPTY_RET: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (res.ok) return
      return undefined
    },
    WITH_NEG_EMPTY_RET: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (!res.ok) return undefined
      return
    },
    WITH_POS_MULTI_BLOCK: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (res.ok) {
        return res.value
        void res
      }
      return null
    },
    WITH_POS_THROW_RES: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (res.ok) throw res
      return null
    },
    WITH_POS_UNRELATED_IF: async ({ flag }, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (flag) return res
      return null
    },
    WITH_NEG_UNRELATED_IF: async ({ flag }, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (flag) return null
      return res
    },
    WITH_THREE_NON_IF: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      const _x = 1
      return res
    },
    WITH_FALLBACK_PARAM: async ({ fallback }, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return res.ok ? res.value : fallback
    },
    WITH_CONCISE_COMMA_NULL: async (_, { ask, child }) => (void ask(child('editor'), 'Q2', {}), null),
    WITH_IF_BEFORE_ASK: async ({ flag }, { ask, child }) => {
      if (flag) return null
      return ask(child('editor'), 'Q2', {})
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
      ok(g.text.includes(`findings: [advisory] ${g.findings[0]!.message}`), g.text)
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
  | { type: 'EARLY_RETURN_GUARDS'; job: 'a' | 'b' | 'c' }
  | { type: 'PREFIX_PLUS_GUARD_TWO'; flag: boolean }
  | { type: 'ASYM_IF_RET_TWO'; flag: boolean }
  | { type: 'EARLY_THROW_GUARDS'; job: 'a' | 'b' | 'c' }
  | { type: 'LOOP_BREAK_GUARDS'; jobs: readonly ('a' | 'b' | 'c')[] }
  | { type: 'LOOP_CONTINUE_GUARDS'; jobs: readonly ('a' | 'b' | 'c')[] }
  | { type: 'UNREACHABLE_AFTER_RETURN' }
  | { type: 'UNREACHABLE_AFTER_IF_ELSE'; flag: boolean }
  | { type: 'UNREACHABLE_AFTER_SWITCH_DEFAULT'; job: 'a' | 'b' }
  | { type: 'TRY_CATCH_TWO' }
  | { type: 'TRY_FINALLY_RETURN_TWO' }
  | { type: 'LOOP_TRY_FINALLY_BREAK_TWO'; jobs: readonly ('a' | 'b')[] }
  | { type: 'PREFIX_PLUS_GUARD_THREE'; flag: boolean }
  | { type: 'SWITCH_BREAK_PLUS_OUTER'; job: 'a' | 'b' }
  | { type: 'SWITCH_FALLTHROUGH'; job: 'a' | 'b' | 'c' }
  | { type: 'SWITCH_LAST_CLAUSE_NO_BREAK'; job: 'a' | 'b' }
  | { type: 'SWITCH_NO_DEFAULT_PLUS_OUTER'; job: 'a' | 'b' }
  | { type: 'SWITCH_EXPR_PLUS_CASE'; job: 'a' | 'b' }
  | { type: 'WHILE_COND_PLUS_BODY'; flag: boolean }
  | { type: 'LOOP_ZERO_ITER_PLUS_OUTER'; jobs: readonly ('a' | 'b')[] }
  | { type: 'LOOP_RETURN_THREE'; jobs: readonly ('a' | 'b')[] }
  | { type: 'LOOP_BREAK_PLUS_OUTER'; jobs: readonly ('a' | 'b')[] }
  | { type: 'LOOP_IF_COND_BREAK'; flag: boolean; jobs: readonly ('a' | 'b')[] }
  | { type: 'LOOP_IF_ELSE_BREAK'; jobs: readonly ('a' | 'b')[] }
  | { type: 'LOOP_SEQ_BREAK'; jobs: readonly ('a' | 'b')[] }
  | { type: 'RETURN_EXPR_THREE' }
  | { type: 'THROW_EXPR_THREE' }
  | { type: 'TRY_FINALLY_THREE' }
  | { type: 'TRY_RETURN_FINALLY_THREE' }
  | { type: 'TRY_CATCH_THREE' }
  | { type: 'TRY_FINALLY_RETURN_THREE' }
  | { type: 'LOOP_TRY_BREAK_FINALLY_THREE'; jobs: readonly ('a' | 'b')[] }
  | { type: 'IF_SINGLE_BRANCH'; flag: boolean }
  | { type: 'ELSE_SINGLE_BRANCH'; flag: boolean }
  | { type: 'EQUAL_BRANCHES'; flag: boolean }
  | { type: 'SWITCH_SINGLE_CASE'; job: 'one' | 'all' }
  | { type: 'TERNARY_BRANCH'; flag: boolean }
  | { type: 'COND_PLUS_BRANCH'; flag: boolean }
  | { type: 'EARLY_RET_ELSE_BRANCH'; flag: boolean }
  | { type: 'EARLY_RET_COND_PLUS_REST'; flag: boolean }
  | { type: 'IF_RET_ELSE_FALLTHROUGH'; flag: boolean }
  | { type: 'IF_FALLTHROUGH_ELSE_RET'; flag: boolean }
  | { type: 'NON_TERM_IF_PLUS_REST'; flag: boolean }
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
    EARLY_RETURN_GUARDS: ({ job }, { cancel }) => {
      if (job === 'a') {
        cancel('a')
        return
      }
      if (job === 'b') {
        cancel('b')
        return
      }
      cancel('c')
    },
    PREFIX_PLUS_GUARD_TWO: ({ flag }, { cancel }) => {
      cancel('a')
      if (flag) {
        cancel('b')
        return
      }
      cancel('c')
    },
    ASYM_IF_RET_TWO: ({ flag }, { cancel }) => {
      if (flag) {
        cancel('a')
        cancel('b')
        return
      } else {
        cancel('c')
      }
      cancel('d')
    },
    EARLY_THROW_GUARDS: ({ job }, { cancel }) => {
      if (job === 'a') {
        cancel('a')
        throw new Error('a')
      }
      if (job === 'b') {
        cancel('b')
        throw new Error('b')
      }
      cancel('c')
    },
    LOOP_BREAK_GUARDS: ({ jobs }, { cancel }) => {
      for (const job of jobs) {
        if (job === 'a') {
          cancel('a')
          break
        }
        if (job === 'b') {
          cancel('b')
          break
        }
        cancel('c')
      }
    },
    LOOP_CONTINUE_GUARDS: ({ jobs }, { cancel }) => {
      for (const job of jobs) {
        if (job === 'a') {
          cancel('a')
          continue
        }
        if (job === 'b') {
          cancel('b')
          continue
        }
        cancel('c')
      }
    },
    UNREACHABLE_AFTER_RETURN: (_, { cancel }) => {
      cancel('a')
      return
      cancel('b')
      cancel('c')
    },
    UNREACHABLE_AFTER_IF_ELSE: ({ flag }, { cancel }) => {
      if (flag) {
        cancel('a')
        return
      } else {
        cancel('b')
        return
      }
      cancel('c')
      cancel('d')
    },
    UNREACHABLE_AFTER_SWITCH_DEFAULT: ({ job }, { cancel }) => {
      switch (job) {
        case 'a':
          cancel('a')
          return
        default:
          cancel('b')
          return
      }
      cancel('c')
      cancel('d')
    },
    TRY_CATCH_TWO: (_, { cancel }) => {
      try {
        cancel('a')
      } catch {
        cancel('b')
      }
    },
    TRY_FINALLY_RETURN_TWO: (_, { cancel }) => {
      try {
        cancel('a')
        return
      } finally {
        cancel('b')
        return
      }
      cancel('c')
      cancel('d')
    },
    LOOP_TRY_FINALLY_BREAK_TWO: ({ jobs }, { cancel }) => {
      for (const _job of jobs) {
        try {
          cancel('a')
        } finally {
          cancel('b')
          break
        }
        cancel('c')
        cancel('d')
      }
    },
    PREFIX_PLUS_GUARD_THREE: ({ flag }, { cancel }) => {
      cancel('a')
      cancel('b')
      if (flag) {
        cancel('c')
        return
      }
      cancel('d')
    },
    SWITCH_BREAK_PLUS_OUTER: ({ job }, { cancel }) => {
      switch (job) {
        case 'a':
          cancel('a')
          break
        case 'b':
          cancel('b')
          break
      }
      cancel('c')
      cancel('d')
    },
    SWITCH_FALLTHROUGH: ({ job }, { cancel }) => {
      switch (job) {
        case 'a':
          cancel('a')
        // falls through
        case 'b':
          cancel('b')
        // falls through
        case 'c':
          cancel('c')
          break
      }
    },
    SWITCH_LAST_CLAUSE_NO_BREAK: ({ job }, { cancel }) => {
      switch (job) {
        case 'a':
          cancel('a')
          break
        default:
          cancel('b')
          cancel('c')
          cancel('d')
      }
    },
    SWITCH_NO_DEFAULT_PLUS_OUTER: ({ job }, { cancel }) => {
      switch (job) {
        case 'a':
          cancel('a')
          return
      }
      cancel('b')
      cancel('c')
      cancel('d')
    },
    SWITCH_EXPR_PLUS_CASE: ({ job }, { cancel }) => {
      switch ((cancel('a'), job)) {
        case 'b':
          cancel('b')
          cancel('c')
          break
      }
    },
    WHILE_COND_PLUS_BODY: ({ flag }, { cancel }) => {
      while ((cancel('a'), flag)) {
        cancel('b')
        cancel('c')
        break
      }
    },
    LOOP_ZERO_ITER_PLUS_OUTER: ({ jobs }, { cancel }) => {
      for (const _job of jobs) {
        cancel('a')
        return
      }
      cancel('b')
      cancel('c')
      cancel('d')
    },
    LOOP_RETURN_THREE: ({ jobs }, { cancel }) => {
      for (const _job of jobs) {
        cancel('a')
        cancel('b')
        cancel('c')
        return
      }
    },
    LOOP_BREAK_PLUS_OUTER: ({ jobs }, { cancel }) => {
      for (const _job of jobs) {
        cancel('a')
        break
      }
      cancel('b')
      cancel('c')
    },
    LOOP_IF_COND_BREAK: ({ flag, jobs }, { cancel }) => {
      for (const _job of jobs) {
        if ((cancel('a'), flag)) {
          cancel('b')
          cancel('c')
          break
        }
      }
    },
    LOOP_IF_ELSE_BREAK: ({ jobs }, { cancel }) => {
      for (const job of jobs) {
        if (job === 'a') {
          cancel('a')
          break
        } else {
          cancel('b')
          cancel('c')
          cancel('d')
          break
        }
      }
    },
    LOOP_SEQ_BREAK: ({ jobs }, { cancel }) => {
      for (const job of jobs) {
        cancel('a')
        if (job === 'b') {
          cancel('b')
          cancel('c')
          break
        }
      }
    },
    RETURN_EXPR_THREE: (_, { cancel }) => {
      return (cancel('a'), cancel('b'), cancel('c'), undefined)
    },
    THROW_EXPR_THREE: (_, { cancel }) => {
      throw (cancel('a'), cancel('b'), cancel('c'), new Error('boom'))
    },
    TRY_FINALLY_THREE: (_, { cancel }) => {
      try {
        cancel('a')
        cancel('b')
      } finally {
        cancel('c')
      }
    },
    TRY_RETURN_FINALLY_THREE: (_, { cancel }) => {
      try {
        cancel('a')
        return
      } finally {
        cancel('b')
        cancel('c')
      }
    },
    TRY_CATCH_THREE: (_, { cancel }) => {
      try {
        cancel('a')
        cancel('b')
      } catch {
        cancel('c')
      }
    },
    TRY_FINALLY_RETURN_THREE: (_, { cancel }) => {
      try {
        cancel('a')
      } finally {
        cancel('b')
        cancel('c')
        return
      }
      cancel('d')
    },
    LOOP_TRY_BREAK_FINALLY_THREE: ({ jobs }, { cancel }) => {
      for (const _job of jobs) {
        try {
          cancel('a')
          break
        } finally {
          cancel('b')
          cancel('c')
        }
      }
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
    EARLY_RET_ELSE_BRANCH: ({ flag }, { cancel }) => {
      if (flag) {
        cancel('a')
        return
      } else {
        cancel('b')
        cancel('c')
        cancel('d')
      }
    },
    EARLY_RET_COND_PLUS_REST: ({ flag }, { cancel }) => {
      if ((cancel('a'), flag)) {
        cancel('b')
        return
      }
      cancel('c')
      cancel('d')
    },
    IF_RET_ELSE_FALLTHROUGH: ({ flag }, { cancel }) => {
      if (flag) {
        cancel('a')
        return
      } else {
        cancel('b')
      }
      cancel('c')
      cancel('d')
    },
    IF_FALLTHROUGH_ELSE_RET: ({ flag }, { cancel }) => {
      if (flag) {
        cancel('a')
      } else {
        cancel('b')
        return
      }
      cancel('c')
      cancel('d')
    },
    NON_TERM_IF_PLUS_REST: ({ flag }, { cancel }) => {
      if (flag) {
        cancel('a')
      }
      cancel('b')
      cancel('c')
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
        'PREFIX_PLUS_GUARD_THREE cancels 3 calls (a, b, d): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'SWITCH_BREAK_PLUS_OUTER cancels 3 calls (a, c, d): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'SWITCH_FALLTHROUGH cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'SWITCH_LAST_CLAUSE_NO_BREAK cancels 3 calls (b, c, d): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'SWITCH_NO_DEFAULT_PLUS_OUTER cancels 3 calls (b, c, d): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'SWITCH_EXPR_PLUS_CASE cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'WHILE_COND_PLUS_BODY cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'LOOP_ZERO_ITER_PLUS_OUTER cancels 3 calls (b, c, d): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'LOOP_RETURN_THREE cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'LOOP_BREAK_PLUS_OUTER cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'LOOP_IF_COND_BREAK cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'LOOP_IF_ELSE_BREAK cancels 3 calls (b, c, d): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'LOOP_SEQ_BREAK cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'RETURN_EXPR_THREE cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'THROW_EXPR_THREE cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'TRY_FINALLY_THREE cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'TRY_RETURN_FINALLY_THREE cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'TRY_CATCH_THREE cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'TRY_FINALLY_RETURN_THREE cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'LOOP_TRY_BREAK_FINALLY_THREE cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'IF_SINGLE_BRANCH cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'ELSE_SINGLE_BRANCH cancels 3 calls (b, c, d): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'EQUAL_BRANCHES cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'SWITCH_SINGLE_CASE cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'TERNARY_BRANCH cancels 3 calls (b, c, d): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'COND_PLUS_BRANCH cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'EARLY_RET_ELSE_BRANCH cancels 3 calls (b, c, d): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'EARLY_RET_COND_PLUS_REST cancels 3 calls (a, c, d): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'IF_RET_ELSE_FALLTHROUGH cancels 3 calls (b, c, d): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'IF_FALLTHROUGH_ELSE_RET cancels 3 calls (a, c, d): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'NON_TERM_IF_PLUS_REST cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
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
      ok(
        ran.plain.out.includes('findings: [advisory] RESET cancels 3 calls (details, comments, threads)'),
        ran.plain.out,
      )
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
        files: Array<{ graphs: Array<{ text: string; findings: Array<{ kind: string }> }> }>
      }
      deepStrictEqual(
        parsed.files[0]!.graphs[0]!.findings.map((f) => f.kind),
        ['defect', 'advisory'],
      )
      ok(
        parsed.files[0]!.graphs[0]!.text.includes(
          'findings: dead is never entered; [advisory] RESET cancels 3 calls (details, comments, threads)',
        ),
        parsed.files[0]!.graphs[0]!.text,
      )
    },
  ],
  [
    'CLI `--compose --strict`, `--check --compose --json`, and `--strict --compose --json` keep advisory findings non-blocking and preserve composed output',
    () => {
      const advisorySrc = `
type Target = { data: { n: number } }
type TargetEvent = { type: 'PING' }
export const target = state<Target, TargetEvent>()({
  data: { n: 0 },
  on: { PING: () => {} },
})
type S = { calls: { details: 'single'; comments: 'single'; threads: 'single' } }
type E = { type: 'RESET' }
export const s = state<S, E>()({
  calls: ({ single }) => ({
    details: single({ work: async () => 1 }),
    comments: single({ work: async () => 2 }),
    threads: single({ work: async () => 3 }),
  }),
  on: {
    RESET: (_, { cancel, tell }) => {
      cancel('details')
      cancel('comments')
      cancel('threads')
      tell('Target', { type: 'PING' })
    },
  },
})`
      const ran = written(advisorySrc, {}, (file) => ({
        composeStrict: runCli('--tsconfig', tsconfig, '--compose', '--strict', file),
        checkComposeJson: runCli('--tsconfig', tsconfig, '--check', '--compose', '--json', file),
        strictComposeJson: runCli('--tsconfig', tsconfig, '--strict', '--compose', '--json', file),
        unusedStrictJson: runCli('--tsconfig', tsconfig, '--unused', '--strict', '--json', file),
      }))
      strictEqual(ran.composeStrict.status, 0, ran.composeStrict.err)
      strictEqual(ran.composeStrict.err, '')
      ok(ran.composeStrict.out.includes('S -> Target (tell PING)'), ran.composeStrict.out)
      ok(
        ran.composeStrict.out.includes('findings: [advisory] RESET cancels 3 calls (details, comments, threads)'),
        ran.composeStrict.out,
      )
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
        strictEqual(parsed.files[0]!.graphs[1]!.complete, true)
        deepStrictEqual(
          parsed.files[0]!.graphs[1]!.findings.map((f) => f.kind),
          ['advisory'],
        )
        ok(parsed.composed, 'expected composed block in JSON envelope')
        deepStrictEqual(parsed.composed.states, ['Target', 'S'])
        strictEqual(parsed.composed.links.length, 1)
        deepStrictEqual(parsed.composed.findings, [])
      }
      // `--unused --strict` still fails on blocking composed `'uncertain'` findings (ignoring non-blocking per-file advisories).
      strictEqual(ran.unusedStrictJson.status, 1)
      strictEqual(ran.unusedStrictJson.err, 'apack-state-graph --strict failed: 1 composed finding(s)\n')
    },
  ],
  [
    'nested and rest destructuring of parent scope state do not false-positive, while aliased scope verbs still count',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostShape = {
  data: { activeTabId: string; items: string[]; tabs: Record<string, true> }
  starts: { editor: Each<typeof childState> }
}
type HostEvent =
  | { type: 'NESTED_DATA' }
  | { type: 'DEEP_ARRAY_DATA' }
  | { type: 'NESTED_SNAPSHOT' }
  | { type: 'REST_SCOPE' }
  | { type: 'NESTED_TWO_TELLS' }
  | { type: 'NESTED_TWO_TELLS_OUTER' }
  | { type: 'EVENT_TRY' }
  | { type: 'ALIAS_1'; id: string }
  | { type: 'ALIAS_2'; id: string }
  | { type: 'ALIAS_3'; id: string }
export const host = state<HostShape, HostEvent>()({
  data: { activeTabId: 't1', items: ['t1'], tabs: {} },
  starts: (start) => ({ editor: start(childState, { each: 'tabs' }) }),
  on: {
    NESTED_DATA: (_, { data: { activeTabId }, tell, child }) => {
      tell(child('editor', activeTabId), { type: 'A' })
    },
    DEEP_ARRAY_DATA: (_, { data: { items: [first] }, tell, child }) => {
      tell(child('editor', first!), { type: 'A' })
    },
    NESTED_SNAPSHOT: (_, { snapshot: { at }, tell, child }) => {
      tell(child('editor', 't1'), { type: 'A', payload: at })
    },
    REST_SCOPE: (_, { tell, child, ...rest }) => {
      tell(child('editor', rest.data.activeTabId), { type: 'A' })
    },
    NESTED_TWO_TELLS: (_, { tell, child }) => {
      const ed = child('editor', (tell(child('editor', 't1'), { type: 'B' }), 't1'))
      tell(ed, { type: 'A' })
    },
    NESTED_TWO_TELLS_OUTER: (_, { tell, child }) => {
      const ed = child('editor', 't1')
      tell(ed, { type: 'A', payload: tell(ed, { type: 'B' }) })
    },
    EVENT_TRY: (_, { tell, child }) => {
      try {
        tell(child('editor', 't1'), { type: 'A' })
      } catch {}
    },
    ALIAS_1: ({ id }, { tell: sendTo, child: getChild }) => {
      sendTo(getChild('editor', id), { type: 'A' })
    },
    ALIAS_2: ({ id }, { tell: sendTo, child: getChild }) => {
      sendTo(getChild('editor', id), { type: 'B' })
    },
    ALIAS_3: ({ id }, { tell: sendTo, child: getChild }) => {
      sendTo(getChild('editor', id), { type: 'C' })
    },
  },
})`)
      const advisories = gs[1]!.findings.filter((f) => f.kind === 'advisory')
      strictEqual(advisories.length, 1)
      ok(
        advisories[0]!.message.startsWith("3 handlers forward directly to child 'editor' (ALIAS_1, ALIAS_2, ALIAS_3):"),
        advisories[0]!.message,
      )
    },
  ],
  [
    'answers if-statement polarity rejects inverted transforms/throws and refuse() const initializers, while internal handlers are excluded from trampolines',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostInternal = { type: 'I1' } | { type: 'I2' } | { type: 'I3' }
type HostShape = {
  internal: HostInternal
  starts: { editor: typeof childState }
}
type HostEvent = { type: 'GO' }
type HostAsks = {
  FAIL_RETURNS_RES: { args: {}; answer: Outcome<number> | number }
  OK_RETURNS_LIT: { args: {}; answer: number | string | null }
  OK_THROWS: { args: {}; answer: number | null; refuses: 'unavailable' }
  REFUSE_CONST: { args: {}; answer: Outcome<number>; refuses: 'unavailable' }
  ONLY_GUARD_FALLBACK: { args: {}; answer: null | undefined }
  EMPTY_RET: { args: {}; answer: number | undefined }
  TERNARY_BAD_COND: { args: { ok: boolean }; answer: number | null }
  TERNARY_BAD_BRANCH: { args: {}; answer: number | string | null }
  UNCOND_LIT: { args: {}; answer: number | null }
  DESTRUCT_ASK: { args: {}; answer: Outcome<number> }
  UNINIT_VAR: { args: {}; answer: Outcome<number> }
  EXTRA_CONST: { args: {}; answer: Outcome<number> }
  EXPR_STMT_RES_OK: { args: {}; answer: Outcome<number> }
  NESTED_IF: { args: {}; answer: number | null }
  IF_BAD_COND: { args: { ok: boolean }; answer: number | null }
  IF_BAD_ELSE: { args: {}; answer: number | Outcome<number> }
  EMPTY_GUARD_PURE: { args: {}; answer: number | null }
  TWO_STMT_OK_BLOCK_PURE: { args: {}; answer: number | null }
  IF_ELSE_PURE_1: { args: {}; answer: number | null }
  IF_ELSE_PURE_2: { args: {}; answer: number | null }
}
export const host = state<HostShape, HostEvent, HostAsks>()({
  starts: (start) => ({ editor: start(childState) }),
  on: {
    GO: (_, { raise }) => {
      raise({ type: 'I1' })
      raise({ type: 'I2' })
      raise({ type: 'I3' })
    },
  },
  internal: {
    I1: (_, { tell, child }) => void tell(child('editor'), { type: 'A' }),
    I2: (_, { tell, child }) => void tell(child('editor'), { type: 'B' }),
    I3: (_, { tell, child }) => void tell(child('editor'), { type: 'C' }),
  },
  answers: {
    FAIL_RETURNS_RES: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (!res.ok) return res
      return res.value
    },
    OK_RETURNS_LIT: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (res.ok) {
        return res.value
        return 'FOUND'
      }
      return null
    },
    OK_THROWS: async (_, { ask, child, refuse }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (res.ok) {
        return res.value
        throw refuse('unavailable', 'bad')
      }
      return null
    },
    REFUSE_CONST: async (_, { ask, child, refuse }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return res
      const _err = refuse('unavailable', 'no')
    },
    ONLY_GUARD_FALLBACK: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (!res.ok) return null
    },
    EMPTY_RET: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (res.ok) return res.value
      return
    },
    TERNARY_BAD_COND: async ({ ok }, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (res.ok) {
        return res.value
      } else {
      }
      return ok ? res.value : null
    },
    TERNARY_BAD_BRANCH: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (res.ok) {
        return res.value
      } else {
      }
      return res.ok ? 'X' : null
    },
    UNCOND_LIT: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (res.ok) {
        return res.value
      } else {
      }
      return null
    },
    DESTRUCT_ASK: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return res
      const { ok: _ok } = res
    },
    UNINIT_VAR: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return res
      let _x: number | undefined
    },
    EXTRA_CONST: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return res
      const _x = 1
    },
    EXPR_STMT_RES_OK: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      res.ok
      return res
    },
    NESTED_IF: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (res.ok) {
        return res.value
        if (res.ok) return res.value
      }
      return null
    },
    IF_BAD_COND: async ({ ok }, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      return res.value
      if (ok) return null
    },
    IF_BAD_ELSE: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (res.ok) {
        return res.value
      } else {
        return res
      }
    },
    EMPTY_GUARD_PURE: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (!res.ok) {
      }
      if (res.ok) return res.value
      return null
    },
    TWO_STMT_OK_BLOCK_PURE: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (res.ok) {
        const _c = child('editor')
        return res.value
      }
      return null
    },
    IF_ELSE_PURE_1: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (res.ok) {
        return res.value
      } else {
        return null
      }
    },
    IF_ELSE_PURE_2: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q2', {})
      if (!res.ok) {
        return null
      } else {
        return res.value
      }
    },
  },
})`)
      const advisories = gs[1]!.findings.filter((f) => f.kind === 'advisory')
      strictEqual(advisories.length, 1, JSON.stringify(advisories))
      ok(
        advisories[0]!.message.startsWith(
          "4 handlers forward directly to child 'editor' (EMPTY_GUARD_PURE (answering), TWO_STMT_OK_BLOCK_PURE (answering), IF_ELSE_PURE_1 (answering), IF_ELSE_PURE_2 (answering)):",
        ),
        advisories[0]!.message,
      )
    },
  ],
  [
    'cancel flow handles switch+continue inside loops, exhaustive vs non-exhaustive switch defaults, labeled loops/blocks, and disjoint multi-path merges',
    () => {
      const gs = graphsIn(`
type S = {
  calls: {
    a: 'single'
    b: 'single'
    c: 'single'
    d: 'single'
    e: 'single'
    f: 'single'
    ab: 'single'
    bc: 'single'
  }
}
type E =
  | { type: 'SWITCH_CONT'; jobs: string[] }
  | { type: 'SWITCH_DEFAULT_EXITS'; mode: string }
  | { type: 'SWITCH_NO_DEFAULT'; mode: string }
  | { type: 'LABELED_LOOP'; jobs: string[] }
  | { type: 'LABELED_BLOCK_SAFE'; a: boolean; b: boolean }
  | { type: 'LABELED_BLOCK_COMBINED'; a: boolean }
  | { type: 'DISJOINT_MERGE'; flag: boolean }
  | { type: 'TIE_BREAK_MERGE'; flag: boolean }
  | { type: 'EQUAL_SIZE_ORDER'; flag: boolean }
  | { type: 'KEY_SEP_MERGE'; flag: boolean }
export const s = state<S, E>()({
  calls: ({ single }) => ({
    a: single({ work: async () => 1 }),
    b: single({ work: async () => 2 }),
    c: single({ work: async () => 3 }),
    d: single({ work: async () => 4 }),
    e: single({ work: async () => 5 }),
    f: single({ work: async () => 6 }),
    ab: single({ work: async () => 7 }),
    bc: single({ work: async () => 8 }),
  }),
  on: {
    SWITCH_CONT: ({ jobs }, { cancel }) => {
      for (const job of jobs) {
        switch (job) {
          case 'a':
            cancel('a')
            continue
          case 'b':
            cancel('b')
            continue
        }
        cancel('c')
        cancel('d')
      }
    },
    SWITCH_DEFAULT_EXITS: ({ mode }, { cancel }) => {
      cancel('a')
      switch (mode) {
        case 'x':
          return
        default:
          return
      }
      cancel('b')
      cancel('c')
    },
    SWITCH_NO_DEFAULT: ({ mode }, { cancel }) => {
      cancel('a')
      switch (mode) {
        case 'x':
          return
      }
      cancel('b')
      cancel('c')
    },
    LABELED_LOOP: ({ jobs }, { cancel }) => {
      outer: for (const job of jobs) {
        if (job === 'a') {
          cancel('a')
          break outer
        }
        if (job === 'b') {
          cancel('b')
          break outer
        }
        cancel('c')
      }
    },
    LABELED_BLOCK_SAFE: ({ a, b }, { cancel }) => {
      done: {
        if (a) {
          cancel('a')
          break done
        }
        if (b) {
          cancel('b')
          break done
        }
        cancel('c')
      }
    },
    LABELED_BLOCK_COMBINED: ({ a }, { cancel }) => {
      done: {
        if (a) {
          cancel('a')
          break done
        }
        return
      }
      cancel('b')
      cancel('c')
    },
    DISJOINT_MERGE: ({ flag }, { cancel }) => {
      if (flag) {
        cancel('a')
        cancel('b')
      } else {
        cancel('c')
      }
      cancel('a')
      cancel('b')
    },
    TIE_BREAK_MERGE: ({ flag }, { cancel }) => {
      if (flag) cancel('a')
      else cancel('b')
      cancel('a')
      cancel('c')
    },
    EQUAL_SIZE_ORDER: ({ flag }, { cancel }) => {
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
    KEY_SEP_MERGE: ({ flag }, { cancel }) => {
      if (flag) {
        cancel('a')
        cancel('bc')
      } else {
        cancel('ab')
        cancel('c')
      }
      cancel('ab')
    },
  },
})`)
      const msgs = gs[0]!.findings.filter((f) => f.kind === 'advisory').map((f) => f.message)
      deepStrictEqual(msgs, [
        'SWITCH_NO_DEFAULT cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'LABELED_BLOCK_COMBINED cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'DISJOINT_MERGE cancels 3 calls (c, a, b): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'TIE_BREAK_MERGE cancels 3 calls (b, a, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'EQUAL_SIZE_ORDER cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'KEY_SEP_MERGE cancels 3 calls (a, bc, ab): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
      ])
    },
  ],
  [
    'unreachable substates do not emit advisory nudges alongside their never-entered defect',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostShape = {
  starts: { editor: typeof childState }
  calls: { a: 'single'; b: 'single'; c: 'single' }
  states: { live: {}; dead: {} }
}
type HostEvent = { type: 'E1' } | { type: 'E2' } | { type: 'E3' } | { type: 'RESET' }
export const host = state<HostShape, HostEvent>()({
  initial: 'live',
  starts: (start) => ({ editor: start(childState) }),
  calls: ({ single }) => ({
    a: single({ work: async () => 1 }),
    b: single({ work: async () => 2 }),
    c: single({ work: async () => 3 }),
  }),
  states: {
    live: {
      on: { E1: () => {}, E2: () => {}, E3: () => {}, RESET: () => {} },
    },
    dead: {
      on: {
        E1: (_, { tell, child }) => void tell(child('editor'), { type: 'A' }),
        E2: (_, { tell, child }) => void tell(child('editor'), { type: 'B' }),
        E3: (_, { tell, child }) => void tell(child('editor'), { type: 'C' }),
        RESET: (_, { cancel }) => {
          cancel('a')
          cancel('b')
          cancel('c')
        },
      },
    },
  },
})`)
      const g = gs[1]!
      deepStrictEqual(
        g.findings.map((f) => ({ kind: f.kind, message: f.message })),
        [{ kind: 'defect', message: 'dead is never entered' }],
      )
    },
  ],
])
