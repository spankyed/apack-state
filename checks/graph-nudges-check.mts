// Advisory architectural nudges in `@apackdev/state/graph`:
// - Pass-through child trampoline clusters (>= 3 pure `on` / `answers` handlers on one state forwarding to the same child slot).
// - Multi-call cancel lists (>= 3 distinct call names cancelled in one handler).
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
  | { type: 'A' }
  | { type: 'B' }
  | { type: 'C' }
  | { type: 'D' }
  | { type: 'E' }
  | { type: 'F' }
type ChildAsks = {
  Q1: { args: {}; answer: number }
  Q2: { args: {}; answer: number }
  Q3: { args: {}; answer: number }
  Q4: { args: {}; answer: number }
}
const childState = state<ChildShape, ChildEvent, ChildAsks>()({
  data: { n: 0 },
  on: { A: () => {}, B: () => {}, C: () => {}, D: () => {}, E: () => {}, F: () => {} },
  answers: { Q1: () => 1, Q2: () => 2, Q3: () => 3, Q4: () => 4 },
})
`

await run([
  [
    'three or more pure `on` pass-through handlers to the same child slot emit one advisory finding',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostShape = { starts: { editor: typeof childState } }
type HostEvent = { type: 'A' } | { type: 'B' } | { type: 'C' } | { type: 'D' }
const SLOT = 'editor'
export const host = state<HostShape, HostEvent>()({
  starts: (start) => ({ editor: start(childState) }),
  on: {
    A: (_, { tell, child }) => {
      tell(child('editor'), { type: 'A' })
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
  },
})`)
      const g = gs[1]!
      strictEqual(g.complete, true, JSON.stringify(g.findings))
      strictEqual(g.findings.length, 1)
      strictEqual(g.findings[0]!.kind, 'advisory')
      strictEqual(
        g.findings[0]!.message,
        "4 handlers forward directly to child 'editor' (A, B, C, D): address child 'editor' directly (e.g. via child.send(...) from useState) or register it as its own system instead of forwarding through this state",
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
        "3 handlers forward directly to child 'editor' (A, B, C): address child 'editor' directly (e.g. via child.send(...) from useState) or register it as its own system instead of forwarding through this state",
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
    'non-pure `on` handlers (data edit, state move, extra scope ops, conditionals, peer tells, or non-scope calls) do not count as pass-throughs',
    () => {
      const gs = graphsIn(`
${childDecl}
const fakeTell = (_t: unknown, _e: unknown) => {}
const fakeChild = (_name: string): 'peer' => 'peer'
type HostShape = {
  data: { count: number; ok: boolean }
  starts: { editor: typeof childState }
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
  | { type: 'PEER_TELL' }
  | { type: 'LOCAL_TELL' }
  | { type: 'LOCAL_CHILD' }
  | { type: 'EMPTY_RETURN' }
  | { type: 'PURE_ONE' }
  | { type: 'PURE_TWO' }
export const host = state<HostShape, HostEvent>()({
  initial: 'idle',
  data: { count: 0, ok: true },
  starts: (start) => ({ editor: start(childState) }),
  on: {
    WITH_DATA: (_, { tell, child }) => {
      tell(child('editor'), { type: 'A' })
      return { data: { count: 1 } }
    },
    WITH_MOVE: (_, { tell, child }) => {
      tell(child('editor'), { type: 'A' })
      return { at: 'done' }
    },
    WITH_TWO_TELLS: (_, { tell, child }) => {
      tell(child('editor'), { type: 'A' })
      tell(child('editor'), { type: 'B' })
    },
    WITH_TELL_THEN_DECL: (_, { tell, child }) => {
      tell(child('editor'), { type: 'A' })
      const _done = 1
    },
    WITH_DECL_THEN_RET: () => {
      const x = 1
      return void x
    },
    WITH_IF: (_, { data, tell, child }) => {
      if (data.ok) tell(child('editor'), { type: 'A' })
    },
    WITH_READ: (_, { tell, read, child }) => {
      tell(child('editor'), (read(child('editor')), { type: 'A' }))
    },
    PEER_TELL: (_, { tell }) => {
      tell('peer', { type: 'A' })
    },
    LOCAL_TELL: (_, { child }) => {
      fakeTell(child('editor'), { type: 'A' })
    },
    LOCAL_CHILD: (_, { tell }) => {
      tell(fakeChild('editor'), { type: 'A' })
    },
    EMPTY_RETURN: () => {
      return
    },
    PURE_ONE: (_, { tell, child }) => {
      tell(child('editor'), { type: 'A' })
    },
    PURE_TWO: (_, { tell, child }) => {
      tell(child('editor'), { type: 'B' })
    },
  },
  run: async ({ ask, child }) => {
    const r = await ask(child('editor'), 'Q1', {})
    return r.ok ? undefined : undefined
  },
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
    'substate pass-through cluster names the substate path and handles keyed `child(slot, key)` and `answers` delegation',
    () => {
      const gs = graphsIn(`
${childDecl}
const unwrap = (outcome: Outcome<number>): number => {
  if (!outcome.ok) throw new Error('failed')
  return outcome.value
}
const unwrapSecond = (_tag: number, outcome: Outcome<number>): number => unwrap(outcome)
const tag = (n: number) => n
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
  A2: { args: { id: string }; answer: number }
  A3: { args: { id: string }; answer: number }
  A4: { args: { id: string }; answer: number | null }
  A5: { args: { id: string }; answer: number; refuses: 'unavailable' }
  A6: { args: { id: string }; answer: number | null }
}
export const host = state<HostShape, never, HostAsks>()({
  initial: 'active',
  data: { ids: {} },
  states: {
    active: {
      starts: (start) => ({ card: start(childState, { each: 'ids' }) }),
      answers: {
        A1: ({ id }, { ask, child }) => ask(child('card', id), 'Q1', {}),
        A2: async ({ id }, { ask, child }) => (unwrapSecond(tag(1), await ask(child('card', id), 'Q2', {}))),
        A3: async ({ id }, { ask, child }) => {
          return unwrap(await ask(child('card', id), 'Q3', {}))
        },
        A4: async ({ id }, { ask, child }) => {
          const res = await ask(child('card', id), 'Q4', {})
          return res.ok ? res.value : null
        },
        A5: async ({ id }, { ask, child, refuse }) => {
          const res = await ask(child('card', id), 'Q1', {})
          if (!res.ok) throw refuse('unavailable', res.failure.message)
          return res.value
        },
        A6: async ({ id }, { ask, child }) => {
          const res = await ask(child('card', id), 'Q2', {})
          if (!res.ok) {
            return null
          }
          return res.value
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
        "6 handlers in active forward directly to child 'card' (A1 (answering), A2 (answering), A3 (answering), A4 (answering), A5 (answering), A6 (answering)): address child 'card' directly (e.g. via child.send(...) from useState) or register it as its own system instead of forwarding through this state",
      )
    },
  ],
  [
    'mixed `on` and `answers` pass-throughs combine into one cluster while non-pure `answers` shapes do not count',
    () => {
      const gs = graphsIn(`
${childDecl}
const helper = (x: number) => x
type HostShape = {
  data: { count: number; ready: boolean }
  starts: { editor: typeof childState }
  states: { idle: {}; done: {} }
}
type HostEvent = { type: 'E1' } | { type: 'E2' }
type HostAsks = {
  PURE_ASK: { args: {}; answer: Outcome<number> }
  WITH_ANSWERED: { args: {}; answer: number }
  WITH_GUARD_FIRST: { args: {}; answer: Outcome<number> | null }
  WITH_ELSE: { args: {}; answer: number }
  WITH_NON_EXIT_IF: { args: {}; answer: number }
  WITH_NON_EXIT_BLOCK: { args: {}; answer: number }
  WITH_MULTI_BLOCK: { args: {}; answer: number }
  WITH_FOUR_STMTS: { args: {}; answer: number }
  WITH_TWO_NO_RET: { args: {}; answer: undefined }
  WITH_TWO_EMPTY_RET: { args: {}; answer: undefined }
  WITH_TWO_ASKS: { args: {}; answer: Outcome<number> | null }
  WITH_COND_EXPR: { args: {}; answer: Outcome<number> | null }
  WITH_OTHER_CALL: { args: {}; answer: number }
  WITH_TWO_DECLS: { args: {}; answer: number }
  WITH_UNINIT_DECL: { args: {}; answer: number }
  WITH_EMPTY_RET: { args: {}; answer: undefined }
  WITH_PEER_ASK: { args: {}; answer: Outcome<number> }
}
export const host = state<HostShape, HostEvent, HostAsks>()({
  initial: 'idle',
  data: { count: 0, ready: true },
  starts: (start) => ({ editor: start(childState) }),
  on: {
    E1: (_, { tell, child }) => { tell(child('editor'), { type: 'A' }) },
    E2: (_, { tell, child }) => { tell(child('editor'), { type: 'B' }) },
  },
  answers: {
    PURE_ASK: async (_, { ask, child }) => {
      return await ask(child('editor'), 'Q1', {})
    },
    WITH_ANSWERED: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return answered(res.ok ? res.value : 0, { at: 'done' })
    },
    WITH_GUARD_FIRST: async (_, { data, ask, child }) => {
      if (!data.ready) return null
      return await ask(child('editor'), 'Q1', {})
    },
    WITH_ELSE: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      if (!res.ok) return 0
      else void res
      return res.value
    },
    WITH_NON_EXIT_IF: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      if (!res.ok) void res
      return res.ok ? res.value : 0
    },
    WITH_NON_EXIT_BLOCK: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      if (!res.ok) {
        void res
      }
      return res.ok ? res.value : 0
    },
    WITH_MULTI_BLOCK: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      if (!res.ok) {
        return 0
        void res
      }
      return res.value
    },
    WITH_FOUR_STMTS: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      if (!res.ok) return 0
      return res.value
      function unused() {
        return 1
      }
    },
    WITH_TWO_NO_RET: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      void res
    },
    WITH_TWO_EMPTY_RET: async (_, { ask, child }) => {
      const _res = await ask(child('editor'), 'Q1', {})
      return
    },
    WITH_TWO_ASKS: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return res.ok ? await ask(child('editor'), 'Q2', {}) : null
    },
    WITH_COND_EXPR: async (_, { data, ask, child }) => (data.ready ? await ask(child('editor'), 'Q1', {}) : null),
    WITH_OTHER_CALL: () => helper(1),
    WITH_TWO_DECLS: async (_, { ask, child }) => {
      const res = await ask(child('editor'), 'Q1', {}), extra = 1
      return res.ok ? res.value + extra : 0
    },
    WITH_UNINIT_DECL: () => {
      let x: number | undefined
      return x ?? 0
    },
    WITH_EMPTY_RET: () => {
      return
    },
    WITH_PEER_ASK: async (_, { ask }) => await ask('other', 'Q1', {}),
  },
  states: { idle: {}, done: {} },
})`)
      const g = gs[1]!
      strictEqual(g.complete, true, JSON.stringify(g.findings))
      const advisories = g.findings.filter((f) => f.kind === 'advisory')
      strictEqual(advisories.length, 1)
      strictEqual(
        advisories[0]!.message,
        "3 handlers forward directly to child 'editor' (E1, E2, PURE_ASK (answering)): address child 'editor' directly (e.g. via child.send(...) from useState) or register it as its own system instead of forwarding through this state",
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
    OP_TELL: async (_, { ask, tell, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return (tell('audit', { type: 'LOG' }), res)
    },
    OP_BROADCAST: async (_, { ask, broadcast, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return (broadcast('ch', { type: 'LOG' }), res)
    },
    OP_CALL: async (_, { ask, call, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return (call('work'), res)
    },
    OP_CANCEL: async (_, { ask, cancel, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return (cancel('work'), res)
    },
    OP_ARM: async (_, { ask, arm, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return (arm('tick'), res)
    },
    OP_DISARM: async (_, { ask, disarm, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return (disarm('tick'), res)
    },
    OP_RAISE: async (_, { ask, raise, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return (raise({ type: 'PING' }), res)
    },
    OP_READ: async (_, { ask, read, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return (read(child('editor')), res)
    },
    OP_ON_EXIT: async (_, { ask, onExit, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return (onExit(() => {}), res)
    },
    OP_DEFER: async (_, { ask, defer, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return (defer(() => {}), res)
    },
    OP_SLEEP: async (_, { ask, sleep, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return (void sleep(1), res)
    },
    OP_OUTSIDE: async (_, { ask, outside, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return (void outside(() => Promise.resolve(1)), res)
    },
    OP_REPORT: async (_, { ask, report, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return (report('note'), res)
    },
    OP_PROGRESS: async (_, { ask, progress, child }) => {
      const res = await ask(child('editor'), 'Q1', {})
      return (progress(1), res)
    },
    PURE_1: (_, { ask, child }) => ask(child('editor'), 'Q1', {}),
    PURE_2: (_, { ask, child }) => ask(child('editor'), 'Q2', {}),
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
type HostEvent = { type: 'DYN'; slot: string } | { type: 'ZERO' }
type HostAsks = {
  A1: { args: {}; answer: unknown }
  A2: { args: {}; answer: unknown }
  DYN_ASK: { args: { slot: string }; answer: unknown }
}
export const host = state<HostShape, HostEvent, HostAsks>()({
  starts: (start) => ({ editor: start(childState) }),
  on: {
    DYN: ({ slot }, { tell, child }) => { (tell as any)((child as any)(slot), { type: 'A' }) },
    ZERO: (_, { tell, child }) => { (tell as any)(); (child as any)() },
  },
  answers: {
    A1: (_, { ask, child }) => ask(child('editor'), 'Q1', {}),
    A2: (_, { ask, child }) => ask(child('editor'), 'Q2', {}),
    DYN_ASK: ({ slot }, { ask, child }) => (ask as any)((child as any)(slot), 'Q1', {}),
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
    'multi-call cancel advisory triggers across `scope.cancel`, `setup`, `run`, `failed`, `answers`, `calls.*.done`, and `arms.*.expired`',
    () => {
      const found = findingsIn(`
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
})`)
      deepStrictEqual(found[0], [
        'a (done) cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        't (expired) cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'CLEAR (answering) cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'setup cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'run cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
        'failed cancels 3 calls (a, b, c): consider declaring these calls on a child substate so leaving or re-entering cancels the group automatically',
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
])
