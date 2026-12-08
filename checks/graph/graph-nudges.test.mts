// The advisory nudge of `@apackdev/state/graph`: three or more pure `on` handlers on one state that each only forward
// to the same child slot are named, as a sign the child is better addressed directly. An advisory finding never fails
// `--check` or `--strict`.
//
//   node --test checks/graph/graph-nudges.test.mts
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { run } from './cases.mts'
import { graphsIn, runCli, tsconfig, written } from './graph-helpers.mts'

const childDecl = `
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
}
const childState = state<ChildShape, ChildEvent, ChildAsks>()({
  data: { n: 0 },
  on: { A: () => {}, B: () => {}, C: () => {}, D: () => {}, E: () => {}, F: () => {} },
  answers: { Q1: () => ({ count: 1 }), Q2: () => 2 },
})
`
/** What the nudge says of `n` handlers that forward to the child `slot`, in `path` where it is not the root. */
const forwarding = (n: number, slot: string, names: string, path = ''): string =>
  `${n} handlers${path ? ` in ${path}` : ''} forward directly to child '${slot}' (${names}): address child '${slot}' directly (e.g. via a direct child handle or useState) or register it as its own system instead of forwarding through this state`

/**
 * A state that starts `editor` and forwards three events to it, with `more` written into its `on` table and `rest`
 * after it. Its substate `dead` is entered only where `live` says so.
 */
const trampoline = ({ more = '', rest = '', live = false } = {}): string => `
${childDecl}
type HostEvent = { type: 'E1' } | { type: 'E2' } | { type: 'E3' }${more ? " | { type: 'GO' }" : ''}
type HostShape = { states: { a: {}; dead: {} } }
export const s = state<HostShape, HostEvent>()({
  initial: 'a',
  starts: (start) => ({ editor: start({ state: childState }) }),
  on: {
    E1: (_, { tell, child }) => { tell(child('editor'), { type: 'A' }) },
    E2: (_, { tell, child }) => { tell(child('editor'), { type: 'B' }) },
    E3: (_, { tell, child }) => { tell(child('editor'), { type: 'C' }) },
${more}
  },
  states: { a: ${live ? "{ on: { E1: () => ({ at: 'dead' }) } }" : '{}'}, dead: {} },
})
${rest}`

run([
  [
    'three or more pure `on` pass-through handlers to the same child slot emit one advisory finding',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostEvent =
  | { type: 'A'; meta: Record<string, string> }
  | { type: 'B' }
  | { type: 'C' }
  | { type: 'D' }
  | { type: 'E' }
const SLOT = 'editor'
export const host = state<{}, HostEvent>()({
  starts: (start) => ({ editor: start({ state: childState }) }),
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
      strictEqual(g.findings[0]!.message, forwarding(5, 'editor', 'A, B, C, D, E'))
      ok(g.text.includes(`findings: [advisory] ${g.findings[0]!.message}`), g.text)
    },
  ],
  [
    'concise arrow `() => tell(...)`, `return tell(...)`, and `as` / `satisfies` child assertions count as pure `on` pass-throughs',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostEvent =
  | { type: 'A' }
  | { type: 'B' }
  | { type: 'C' }
  | { type: 'D' }
  | { type: 'E' }
  | { type: 'F' }
export const host = state<{}, HostEvent>()({
  starts: (start) => ({ editor: start({ state: childState }) }),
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
      strictEqual(advisories[0]!.message, forwarding(6, 'editor', 'A, B, C, D, E, F'))
    },
  ],
  [
    'fewer than three pure `on` pass-through handlers, or handlers split across child slots or states, do not trigger',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostShape = { states: { open: {}; closed: {} } }
type HostEvent = { type: 'E1' } | { type: 'E2' } | { type: 'E3' } | { type: 'E4' } | { type: 'FLIP' }
export const host = state<HostShape, HostEvent>()({
  initial: 'open',
  starts: (start) => ({ a: start({ state: childState }), b: start({ state: childState }) }),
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
  states: { idle: {}; done: {} }
}
type HostEvent =
  | { type: 'WITH_DATA' }
  | { type: 'WITH_MOVE' }
  | { type: 'WITH_TWO_TELLS' }
  | { type: 'WITH_TELL_THEN_DECL' }
  | { type: 'WITH_DECL_THEN_RET' }
  | { type: 'WITH_IF' }
  | { type: 'WITH_RAISE' }
  | { type: 'ROUTE_BY_DATA' }
  | { type: 'ROUTE_BY_SCOPE_DATA' }
  | { type: 'ROUTE_BY_CONST_DATA' }
  | { type: 'ENRICH_WITH_DATA' }
  | { type: 'ENRICH_WITH_NOW' }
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
  starts: (start) => ({ editor: start({ state: childState, from: ['tabs'], each: (d) => Object.keys(d.tabs) }) }),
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
    WITH_RAISE: (_, { tell, raise, child }) => {
      tell(child('editor', 't1'), (raise({ type: 'EMPTY_BLOCK' }), { type: 'A' }))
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
    'a substate pass-through cluster names the substate path, and keyed `child(slot, key)` forwards count',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostShape = { data: { ids: Record<string, true> }; states: { active: {} } }
type HostEvent = { type: 'E1'; id: string } | { type: 'E2'; id: string } | { type: 'E3'; id: string }
export const host = state<HostShape, HostEvent>()({
  initial: 'active',
  data: { ids: {} },
  states: {
    active: {
      starts: (start) => ({ card: start({ state: childState, from: ['ids'], each: (d) => Object.keys(d.ids) }) }),
      on: {
        E1: ({ id }, { tell, child }) => { tell(child('card', id), { type: 'A' }) },
        E2: ({ id }, { tell, child }) => { tell(child('card', id), { type: 'B' }) },
        E3: ({ id }, { tell, child }) => { tell(child('card', id), { type: 'C' }) },
      },
    },
  },
})`)
      const g = gs[1]!
      strictEqual(g.complete, true, JSON.stringify(g.findings))
      strictEqual(g.findings.length, 1)
      strictEqual(g.findings[0]!.kind, 'advisory')
      strictEqual(g.findings[0]!.message, forwarding(3, 'card', 'E1, E2, E3', 'active'))
    },
  ],
  [
    'an `answered(...)` call in an `on` handler is no pure pass-through',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostEvent = { type: 'E1' } | { type: 'E2' } | { type: 'E3' }
export const host = state<{}, HostEvent>()({
  starts: (start) => ({ editor: start({ state: childState }) }),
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
})`)
      deepStrictEqual(
        gs[1]!.findings.filter((f) => f.kind === 'advisory'),
        [],
      )
    },
  ],
  [
    'any other scope operation inside a forwarding `on` handler disqualifies it from being a pure pass-through',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostEvent =
  | { type: 'OP_TELL' }
  | { type: 'OP_ARM' }
  | { type: 'OP_DISARM' }
  | { type: 'OP_RAISE' }
  | { type: 'OP_REPORT' }
  | { type: 'OP_RELOAD' }
  | { type: 'PURE_1' }
  | { type: 'PURE_2' }
type HostShape = { arms: { tick: 'single' }; reports: { type: 'NOTE' } }
export const host = state<HostShape, HostEvent>()({
  starts: (start) => ({ editor: start({ state: childState }) }),
  arms: ({ single }) => ({ tick: single({ after: 100, expired: () => {} }) }),
  loads: (load) => ({ list: load({ work: async () => 1, done: () => {} }) }),
  on: {
    OP_TELL: (_, { tell, child }) => tell(child('editor'), (tell('audit', { type: 'LOG' }), { type: 'A' })),
    OP_ARM: (_, { tell, arm, child }) => tell(child('editor'), (arm('tick'), { type: 'A' })),
    OP_DISARM: (_, { tell, disarm, child }) => tell(child('editor'), (disarm('tick'), { type: 'A' })),
    OP_RAISE: (_, { tell, raise, child }) => tell(child('editor'), (raise({ type: 'PURE_1' }), { type: 'A' })),
    OP_REPORT: (_, { tell, report, child }) => tell(child('editor'), (report({ type: 'NOTE' }), { type: 'A' })),
    OP_RELOAD: (_, { tell, reload, child }) => tell(child('editor'), (reload('list'), { type: 'A' })),
    PURE_1: (_, { tell, child }) => tell(child('editor'), { type: 'B' }),
    PURE_2: (_, { tell, child }) => tell(child('editor'), { type: 'C' }),
  },
})`)
      deepStrictEqual(
        gs[1]!.findings.filter((f) => f.kind === 'advisory'),
        [],
      )
    },
  ],
  [
    'dynamic or zero-arg `tell`/`child`, and a child bound with `let`, do not count as pass-throughs',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostEvent = { type: 'DYN'; slot: string } | { type: 'ZERO' } | { type: 'LET_CHILD' }
export const host = state<{}, HostEvent>()({
  starts: (start) => ({ editor: start({ state: childState }) }),
  on: {
    DYN: ({ slot }, { tell, child }) => { (tell as any)((child as any)(slot), { type: 'A' }) },
    ZERO: (_, { tell, child }) => { (tell as any)(); (child as any)() },
    LET_CHILD: (_, { tell, child }) => {
      let ed = child('editor')
      tell(ed, { type: 'A' })
    },
  },
})`)
      deepStrictEqual(
        gs[1]!.findings.filter((f) => f.kind === 'advisory'),
        [],
      )
    },
  ],
  // holds: graph.exits
  [
    'CLI `--check` and `--strict` pass on advisory-only complete graphs, while `--json` surfaces the advisory finding',
    () => {
      const ran = written(trampoline({ live: true }), {}, (file) => ({
        plain: runCli('--tsconfig', tsconfig, file),
        check: runCli('--tsconfig', tsconfig, '--check', file),
        strict: runCli('--tsconfig', tsconfig, '--strict', file),
        strictJson: runCli('--tsconfig', tsconfig, '--strict', '--json', file),
      }))
      strictEqual(ran.plain.status, 0, ran.plain.err)
      ok(ran.plain.out.includes(`findings: [advisory] ${forwarding(3, 'editor', 'E1, E2, E3')}`), ran.plain.out)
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
      strictEqual(parsed.files[0]!.graphs[1]!.complete, true)
      strictEqual(parsed.files[0]!.graphs[1]!.findings.length, 1)
      strictEqual(parsed.files[0]!.graphs[1]!.findings[0]!.kind, 'advisory')
    },
  ],
  [
    'CLI `--strict --json` excludes advisory findings from the blocking finding count when another finding fails the run',
    () => {
      const res = written(trampoline(), {}, (file) => runCli('--tsconfig', tsconfig, '--strict', '--json', file))
      strictEqual(res.status, 1)
      strictEqual(res.err, 'apack-state-graph --strict failed: 1 finding(s) in 1 file(s)\n')
      const parsed = JSON.parse(res.out) as {
        files: Array<{ graphs: Array<{ text: string; findings: Array<{ kind: string }> }> }>
      }
      deepStrictEqual(
        parsed.files[0]!.graphs[1]!.findings.map((f) => f.kind),
        ['defect', 'advisory'],
      )
      ok(
        parsed.files[0]!.graphs[1]!.text.includes(
          `findings: dead is never entered; [advisory] ${forwarding(3, 'editor', 'E1, E2, E3')}`,
        ),
        parsed.files[0]!.graphs[1]!.text,
      )
    },
  ],
  [
    'CLI `--compose --strict`, `--check --compose --json`, and `--strict --compose --json` keep advisory findings non-blocking and preserve composed output',
    () => {
      const advisorySrc = trampoline({
        more: `    GO: (_, { tell }) => { tell('Target', { type: 'PING' }) },`,
        rest: `type Target = { data: { n: number } }
type TargetEvent = { type: 'PING' }
export const target = state<Target, TargetEvent>()({
  data: { n: 0 },
  on: { PING: () => {} },
})`,
        live: true,
      })
      const ran = written(advisorySrc, {}, (file) => ({
        composeStrict: runCli('--tsconfig', tsconfig, '--compose', '--strict', file),
        checkComposeJson: runCli('--tsconfig', tsconfig, '--check', '--compose', '--json', file),
        strictComposeJson: runCli('--tsconfig', tsconfig, '--strict', '--compose', '--json', file),
        unusedStrictJson: runCli('--tsconfig', tsconfig, '--unused', '--strict', '--json', file),
      }))
      strictEqual(ran.composeStrict.status, 0, ran.composeStrict.err)
      strictEqual(ran.composeStrict.err, '')
      ok(ran.composeStrict.out.includes('HostShape -> Target (tell PING)'), ran.composeStrict.out)
      ok(ran.composeStrict.out.includes(`[advisory] ${forwarding(3, 'editor', 'E1, E2, E3')}`), ran.composeStrict.out)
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
        deepStrictEqual(parsed.composed.states, ['ChildShape', 'HostShape', 'Target'])
        strictEqual(parsed.composed.links.length, 1)
        deepStrictEqual(parsed.composed.findings, [])
      }
      // `--unused --strict` still fails on blocking composed `'uncertain'` findings (ignoring non-blocking per-file advisories).
      strictEqual(ran.unusedStrictJson.status, 1)
      // The four events of `HostShape` no state sends: the composed findings, without its advisory.
      strictEqual(ran.unusedStrictJson.err, 'apack-state-graph --strict failed: 4 composed finding(s)\n')
    },
  ],
  [
    'nested and rest destructuring of parent scope state do not false-positive, while aliased scope verbs still count',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostShape = { data: { activeTabId: string; items: string[]; tabs: Record<string, true> } }
type HostEvent =
  | { type: 'NESTED_DATA' }
  | { type: 'DEEP_ARRAY_DATA' }
  | { type: 'REST_SCOPE' }
  | { type: 'NESTED_TWO_TELLS' }
  | { type: 'NESTED_TWO_TELLS_OUTER' }
  | { type: 'EVENT_TRY' }
  | { type: 'ALIAS_1'; id: string }
  | { type: 'ALIAS_2'; id: string }
  | { type: 'ALIAS_3'; id: string }
export const host = state<HostShape, HostEvent>()({
  data: { activeTabId: 't1', items: ['t1'], tabs: {} },
  starts: (start) => ({ editor: start({ state: childState, from: ['tabs'], each: (d) => Object.keys(d.tabs) }) }),
  on: {
    NESTED_DATA: (_, { data: { activeTabId }, tell, child }) => {
      tell(child('editor', activeTabId), { type: 'A' })
    },
    DEEP_ARRAY_DATA: (_, { data: { items: [first] }, tell, child }) => {
      tell(child('editor', first!), { type: 'A' })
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
    'internal handlers that forward to a child are not counted as pass-throughs',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostInternal = { type: 'I1' } | { type: 'I2' } | { type: 'I3' }
type HostEvent = { type: 'GO' }
export const host = state<{}, HostEvent, {}, HostInternal>()({
  starts: (start) => ({ editor: start({ state: childState }) }),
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
})`)
      deepStrictEqual(
        gs[1]!.findings.filter((f) => f.kind === 'advisory'),
        [],
      )
    },
  ],
  [
    'unreachable substates do not emit advisory nudges alongside their never-entered defect',
    () => {
      const gs = graphsIn(`
${childDecl}
type HostShape = { states: { live: {}; dead: {} } }
type HostEvent = { type: 'E1' } | { type: 'E2' } | { type: 'E3' }
export const host = state<HostShape, HostEvent>()({
  initial: 'live',
  starts: (start) => ({ editor: start({ state: childState }) }),
  states: {
    live: {
      on: { E1: () => {}, E2: () => {}, E3: () => {} },
    },
    dead: {
      on: {
        E1: (_, { tell, child }) => void tell(child('editor'), { type: 'A' }),
        E2: (_, { tell, child }) => void tell(child('editor'), { type: 'B' }),
        E3: (_, { tell, child }) => void tell(child('editor'), { type: 'C' }),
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
