// Whole-app cross-system static graph composition (`composeGraphs` and CLI `--compose`, `--closed`, `--unused`).
//
//   npx vitest run checks/graph-compose-check.mts
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { join } from 'node:path'
import { composeGraphs } from '../src/graph.ts'
import { run } from './checks.mts'
import { graphsIn, root, runCli, written } from './graph-helpers.mts'

await run([
  [
    'detects 2-hop and 3-hop cross-system ask cycles with exact locations while accepting non-cyclic diamonds',
    () => {
      // 1. 2-hop cycle: alpha.SYNC -> beta.REFRESH -> alpha.SYNC
      const twoHop = graphsIn(`
        type Net = {
          systems: {
            alpha: { events: never; asks: { SYNC: { args: {}; answer: string } } }
            beta: { events: never; asks: { REFRESH: { args: {}; answer: string } } }
          }
          surfaces: {}
          views: {}
        }
        const net = forNet<Net>()
        export const alpha = net<{}, never, Net['systems']['alpha']['asks']>()({
          answers: {
            SYNC: async (_, { ask }) => {
              const r = await ask('beta', 'REFRESH', {})
              return r.ok ? r.value : 'err'
            },
          },
        })
        export const beta = net<{}, never, Net['systems']['beta']['asks']>()({
          answers: {
            REFRESH: async (_, { ask }) => {
              const r = await ask('alpha', 'SYNC', {})
              return r.ok ? r.value : 'err'
            },
          },
        })
      `)
      const composed2 = composeGraphs(twoHop)
      strictEqual(composed2.findings.length, 1)
      strictEqual(composed2.findings[0]!.kind, 'defect')
      strictEqual(composed2.findings[0]!.message, 'ask cycle: alpha.SYNC -> beta.REFRESH -> alpha.SYNC')
      ok(composed2.findings[0]!.line > 1)
      ok(composed2.text.includes('alpha -> beta (ask REFRESH)'))
      ok(composed2.text.includes('beta -> alpha (ask SYNC)'))

      // 2. 3-hop cycle: a.X -> b.Y -> c.Z -> a.X
      const threeHop = graphsIn(`
        type Net = {
          systems: {
            a: { events: never; asks: { X: { args: {}; answer: string } } }
            b: { events: never; asks: { Y: { args: {}; answer: string } } }
            c: { events: never; asks: { Z: { args: {}; answer: string } } }
          }
          surfaces: {}
          views: {}
        }
        const net = forNet<Net>()
        export const a = net<{}, never, Net['systems']['a']['asks']>()({
          answers: { X: async (_, { ask }) => ((await ask('b', 'Y', {})).ok ? 'ok' : 'no') },
        })
        export const b = net<{}, never, Net['systems']['b']['asks']>()({
          answers: { Y: async (_, { ask }) => ((await ask('c', 'Z', {})).ok ? 'ok' : 'no') },
        })
        export const c = net<{}, never, Net['systems']['c']['asks']>()({
          answers: { Z: async (_, { ask }) => ((await ask('a', 'X', {})).ok ? 'ok' : 'no') },
        })
      `)
      const composed3 = composeGraphs(threeHop)
      strictEqual(composed3.findings.length, 1)
      strictEqual(composed3.findings[0]!.message, 'ask cycle: a.X -> b.Y -> c.Z -> a.X')

      // 3. Non-cyclic diamond: a -> b -> d, a -> c -> d produces zero findings.
      const diamond = graphsIn(`
        type Net = {
          systems: {
            a: { events: never; asks: { TOP: { args: {}; answer: string } } }
            b: { events: never; asks: { LEFT: { args: {}; answer: string } } }
            c: { events: never; asks: { RIGHT: { args: {}; answer: string } } }
            d: { events: never; asks: { LEAF: { args: {}; answer: string } } }
          }
          surfaces: {}
          views: {}
        }
        const net = forNet<Net>()
        export const a = net<{}, never, Net['systems']['a']['asks']>()({
          answers: {
            TOP: async (_, { ask }) => {
              await ask('b', 'LEFT', {})
              await ask('c', 'RIGHT', {})
              return 'ok'
            },
          },
        })
        export const b = net<{}, never, Net['systems']['b']['asks']>()({
          answers: { LEFT: async (_, { ask }) => ((await ask('d', 'LEAF', {})).ok ? 'ok' : 'no') },
        })
        export const c = net<{}, never, Net['systems']['c']['asks']>()({
          answers: { RIGHT: async (_, { ask }) => ((await ask('d', 'LEAF', {})).ok ? 'ok' : 'no') },
        })
        export const d = net<{}, never, Net['systems']['d']['asks']>()({
          answers: { LEAF: () => 'leaf' },
        })
      `)
      const composedDiamond = composeGraphs(diamond)
      deepStrictEqual(composedDiamond.findings, [])
      strictEqual(composedDiamond.links.length, 4)
    },
  ],
  [
    'closed-world mode flags missing targets and missing endpoints while respecting wiring aliases',
    () => {
      const graphs = graphsIn(`
        type Net = {
          systems: {
            notes: { events: { type: 'PING' } | { type: 'GHOST' }; asks: { READ: { args: {}; answer: string } } }
            missing: { events: { type: 'HELLO' }; asks: {} }
          }
          surfaces: { panel: { events: { type: 'GO' } } }
          views: {}
        }
        const net = forNet<Net>()
        type NotesShape = { data: { count: number } }
        export const notesImpl = net<NotesShape, { type: 'PING' }, { READ: { args: {}; answer: string } }>()({
          data: { count: 0 },
          on: { PING: (_, { data }) => ({ data: { count: data.count + 1 } }) },
          answers: { READ: () => 'hi' },
        })
        export const panel = net<{}, { type: 'GO' }>()({
          on: {
            GO: (_, { tell }) => {
              tell('notes', { type: 'PING' })
              tell('missing', { type: 'HELLO' })
            },
          },
        })
      `)
      // Without `closed`, missing target produces no finding (partial file set safe).
      deepStrictEqual(composeGraphs(graphs, { wiring: { notes: 'NotesShape' } }).findings, [])
      // With `closed` + `wiring`, `notes` resolves cleanly while `missing` is flagged at its exact tell site.
      const closed = composeGraphs(graphs, { wiring: { notes: 'NotesShape' }, closed: true })
      strictEqual(closed.findings.length, 1)
      strictEqual(closed.findings[0]!.kind, 'defect')
      strictEqual(closed.findings[0]!.message, "target 'missing' for tell HELLO is not registered in this system")
    },
  ],
  [
    'detects substate-reachability mismatches when an event or ask is only handled in an unreachable substate',
    () => {
      const graphs = graphsIn(`
        type Net = {
          systems: {
            notes: { events: { type: 'SAVE' }; asks: { EDIT: { args: {}; answer: string } } }
          }
          surfaces: { panel: { events: { type: 'CLICK' } } }
          views: {}
        }
        const net = forNet<Net>()
        export const notes = net<
          { states: { viewing: {}; deadEdit: {} } },
          { type: 'SAVE' },
          { EDIT: { args: {}; answer: string } }
        >()({
          initial: 'viewing',
          states: {
            viewing: {},
            deadEdit: {
              on: { SAVE: () => {} },
              answers: { EDIT: () => 'ok' },
            },
          },
        })
        export const panel = net<{ calls: { edit: 'single' } }, { type: 'CLICK' }>()({
          calls: ({ single }) => ({
            edit: single('notes', 'EDIT', { done: () => {} }),
          }),
          on: {
            CLICK: (_, { tell, call }) => {
              tell('notes', { type: 'SAVE' })
              call('edit')
            },
          },
        })
      `)
      const composed = composeGraphs(graphs)
      deepStrictEqual(composed.findings.map((f) => f.message).sort(), [
        "'notes' only answers 'EDIT' in unreachable state(s): deadEdit",
        "'notes' only handles event 'SAVE' in unreachable state(s): deadEdit",
      ])
    },
  ],
  [
    'checks refusal exhaustiveness on non-exhaustive failure.kind switches/ifs with zero false positives on generic handlers',
    () => {
      const graphs = graphsIn(`
        type NotesAsks = {
          WRITE: { args: {}; answer: string; refuses: 'empty' | 'conflict' }
        }
        type Net = {
          systems: { notes: { events: never; asks: NotesAsks } }
          surfaces: {}
          views: {}
        }
        const net = forNet<Net>()
        export const notes = net<{}, never, NotesAsks>()({
          answers: { WRITE: () => 'ok' },
        })
        export const partialSwitch = net<{ data: { err: string }; calls: { write: 'single' } }>()({
          data: { err: '' },
          calls: ({ single }) => ({
            write: single('notes', 'WRITE', {
              done: (outcome) => {
                if (!outcome.ok) {
                  switch (outcome.failure.kind) {
                    case 'empty':
                      return { data: { err: 'empty' } }
                  }
                }
              },
            }),
          }),
        })
        export const partialIf = net<{ data: { err: string }; calls: { write: 'single' } }>()({
          data: { err: '' },
          calls: ({ single }) => ({
            write: single('notes', 'WRITE', {
              done: (outcome) => {
                if (!outcome.ok) {
                  if (outcome.failure.kind === 'conflict') {
                    return { data: { err: 'conflict' } }
                  }
                }
              },
            }),
          }),
        })
        export const genericOk = net<{ data: { err: string }; calls: { write: 'single' } }>()({
          data: { err: '' },
          calls: ({ single }) => ({
            write: single('notes', 'WRITE', {
              done: (outcome) => (outcome.ok ? undefined : { data: { err: outcome.failure.message } }),
            }),
          }),
        })
        export const exhaustiveSwitch = net<{ data: { err: string }; calls: { write: 'single' } }>()({
          data: { err: '' },
          calls: ({ single }) => ({
            write: single('notes', 'WRITE', {
              done: (outcome) => {
                if (!outcome.ok) {
                  switch (outcome.failure.kind) {
                    case 'empty':
                      return { data: { err: 'empty' } }
                    default:
                      return { data: { err: outcome.failure.message } }
                  }
                }
              },
            }),
          }),
        })
        export const earlyReturnAllKinds = net<{ data: { err: string }; calls: { write: 'single' } }>()({
          data: { err: '' },
          calls: ({ single }) => ({
            write: single('notes', 'WRITE', {
              done: (outcome) => {
                if (outcome.ok) return
                if (outcome.failure.kind === 'empty') return { data: { err: 'empty' } }
                if (outcome.failure.kind === 'conflict') return { data: { err: 'conflict' } }
              },
            }),
          }),
        })
        export const earlyReturnWithFallback = net<{ data: { err: string }; calls: { write: 'single' } }>()({
          data: { err: '' },
          calls: ({ single }) => ({
            write: single('notes', 'WRITE', {
              done: (outcome) => {
                if (outcome.ok) return
                if (outcome.failure.kind === 'empty') return { data: { err: 'empty' } }
                return { data: { err: outcome.failure.message } }
              },
            }),
          }),
        })
        export const earlyReturnMissing = net<{ data: { err: string }; calls: { write: 'single' } }>()({
          data: { err: '' },
          calls: ({ single }) => ({
            write: single('notes', 'WRITE', {
              done: (outcome) => {
                if (outcome.ok) return
                if (outcome.failure.kind === 'empty') return { data: { err: 'empty' } }
              },
            }),
          }),
        })
        export const outerTrailingFallback = net<{ data: { err: string }; calls: { write: 'single' } }>()({
          data: { err: '' },
          calls: ({ single }) => ({
            write: single('notes', 'WRITE', {
              done: (outcome) => {
                if (!outcome.ok) {
                  if (outcome.failure.kind === 'empty') return { data: { err: 'empty' } }
                }
                return { data: { err: 'fallback' } }
              },
            }),
          }),
        })
        export const preBranchGeneric = net<{ data: { err: string }; calls: { write: 'single' } }>()({
          data: { err: '' },
          calls: ({ single }) => ({
            write: single('notes', 'WRITE', {
              done: (outcome, { tell }) => {
                if (!outcome.ok) {
                  tell('notes', { type: 'PING' } as never)
                  if (outcome.failure.kind === 'empty') return { data: { err: 'empty' } }
                }
              },
            }),
          }),
        })
        export const orKindsAndReversed = net<{ data: { err: string }; calls: { write: 'single' } }>()({
          data: { err: '' },
          calls: ({ single }) => ({
            write: single('notes', 'WRITE', {
              done: (outcome) => {
                if (!outcome.ok) {
                  if ('empty' === outcome.failure.kind || outcome.failure.kind === 'conflict') {
                    return { data: { err: 'handled' } }
                  }
                }
              },
            }),
          }),
        })
      `)
      const composed = composeGraphs(graphs)
      strictEqual(composed.findings.length, 3)
      deepStrictEqual(
        composed.findings.map((f) => [f.kind, f.message]),
        [
          ['uncertain', "call 'notes' WRITE does not handle declared refusal(s): conflict"],
          ['uncertain', "call 'notes' WRITE does not handle declared refusal(s): empty"],
          ['uncertain', "call 'notes' WRITE does not handle declared refusal(s): conflict"],
        ],
      )
    },
  ],
  [
    'unused mode emits advisory uncertain findings, skips starts children and publicRefs, and suppresses on dynamic targets',
    () => {
      const staticGraphs = graphsIn(`
        type Net = {
          systems: {
            svc: {
              events: { type: 'USED_EV' } | { type: 'DEAD_EV' }
              asks: { USED_ASK: { args: {}; answer: string }; DEAD_ASK: { args: {}; answer: string } }
            }
          }
          surfaces: { panel: { events: { type: 'GO' } } }
          views: {}
        }
        const net = forNet<Net>()
        const worker = state<{}, { type: 'TICK' }>()({
          on: { TICK: () => {} },
        })
        export const svc = net<{}, Net['systems']['svc']['events'], Net['systems']['svc']['asks']>()({
          on: { USED_EV: () => {}, DEAD_EV: () => {} },
          answers: { USED_ASK: () => 'ok', DEAD_ASK: () => 'dead' },
        })
        export const panel = net<{ calls: { go: 'single' }; starts: { worker: typeof worker } }, { type: 'GO' }>()({
          starts: () => ({ worker }),
          calls: ({ single }) => ({ go: single('svc', 'USED_ASK', { done: () => {} }) }),
          on: {
            GO: (_, { tell, call, child }) => {
              tell(child('worker'), { type: 'TICK' })
              tell('svc', { type: 'USED_EV' })
              call('go')
            },
          },
        })
      `)
      // Note: 'worker' is NOT in publicRefs — composeGraphs automatically skips states started via `starts`.
      const unused = composeGraphs(staticGraphs, { unused: true, publicRefs: ['panel'] })
      deepStrictEqual(
        unused.findings.map((f) => [f.kind, f.message]).sort((a, b) => a[1]!.localeCompare(b[1]!)),
        [
          ['uncertain', "answer 'DEAD_ASK' on 'svc' is never asked by any state in this system"],
          ['uncertain', "event 'DEAD_EV' on 'svc' is never sent by any state in this system"],
        ],
      )

      // Dynamic tell target and open union event type ('A' | (string & {})) suppress unused event findings (zero false positives).
      const dynGraphs = graphsIn(`
        type Net = {
          systems: { svc: { events: { type: 'MAYBE' } | { type: string }; asks: {} } }
          surfaces: { panel: { events: { type: 'GO'; evType: 'MAYBE' | (string & {}) } } }
          views: {}
        }
        const net = forNet<Net>()
        export const svc = net<{}, { type: 'MAYBE' }>()({
          on: { MAYBE: () => {} },
        })
        export const panel = net<{}, { type: 'GO'; evType: 'MAYBE' | (string & {}) }>()({
          on: {
            GO: ({ evType }, { tell }) => {
              tell('svc', { type: evType })
            },
          },
        })
      `)
      const dynComposed = composeGraphs(dynGraphs, { unused: true, publicRefs: ['panel'] })
      deepStrictEqual(dynComposed.findings, [])
    },
  ],
  [
    'skips unreachable ask cycles, accepts StateGraph[] arrays, self-loops, scoped suffix resolution, object-form refuses, and closed missing endpoints on registered targets',
    () => {
      // 1. Unreachable substate ask cycle is NOT reported; reachable self-loop IS reported; accepts StateGraph[] directly.
      const cycleGraphs = graphsIn(`
        type Net = {
          systems: {
            dead: { events: never; asks: { LOOP: { args: {}; answer: string } } }
            live: { events: never; asks: { SELF: { args: {}; answer: string } } }
          }
          surfaces: {}
          views: {}
        }
        const net = forNet<Net>()
        export const dead = net<{ states: { ok: {}; neverEntered: {} } }, never, Net['systems']['dead']['asks']>()({
          initial: 'ok',
          states: {
            ok: {},
            neverEntered: {
              answers: { LOOP: async (_, { ask }) => ((await ask('dead', 'LOOP', {})).ok ? 'a' : 'b') },
            },
          },
        })
        export const live = net<{}, never, Net['systems']['live']['asks']>()({
          answers: { SELF: async (_, { ask }) => ((await ask('live', 'SELF', {})).ok ? 'a' : 'b') },
        })
      `)
      const composed = composeGraphs([...cycleGraphs])
      deepStrictEqual(
        composed.findings.map((f) => f.message),
        ['ask cycle: live.SELF -> live.SELF'],
      )

      // 2. Scoped suffix wiring ('pack:git/svc'), closed missing event/answer on registered target, broadcast/load/surface/peer edges, object-form refuses.
      const fullGraphs = graphsIn(`
        type SvcAsks = {
          FETCH: { args: {}; answer: string; refuses: { locked: {}; stale: {} } }
          GHOST_ASK: { args: {}; answer: string }
        }
        type Net = {
          systems: { svc: { events: { type: 'GHOST_EV' }; asks: SvcAsks } }
          surfaces: { panel: { events: { type: 'PING' } } }
          views: {}
          peers: { ext: { events: { type: 'EXT' } } }
        }
        const net = forNet<Net>()
        type SvcShape = { data: { n: number } }
        export const svc = net<SvcShape, never, { FETCH: SvcAsks['FETCH'] }>()({
          data: { n: 0 },
          answers: { FETCH: () => 'ok' },
          on: {},
        })
        export const panel = net<{ data: { err: string } }, { type: 'PING' }>()({
          data: { err: '' },
          loads: (load) => ({
            item: load('svc', 'FETCH', {
              from: [],
              done: (outcome) => {
                if (outcome.ok) return
                if (outcome.failure.kind === 'locked') return { data: { err: 'locked' } }
              },
            }),
          }),
          on: {
            PING: (_, { tell, ask, broadcast }) => {
              tell('svc', { type: 'GHOST_EV' })
              tell({ peer: 'ext' }, { type: 'EXT' })
              tell({ surface: 'panel' }, { type: 'PING' })
              broadcast('panel', { type: 'PING' })
              void ask('svc', 'GHOST_ASK', {})
            },
          },
        })
      `)
      const composedFull = composeGraphs(fullGraphs, { wiring: { 'pack:git/svc': 'SvcShape' }, closed: true })
      deepStrictEqual(
        composedFull.findings.map((f) => [f.kind, f.message]).sort((a, b) => a[1]!.localeCompare(b[1]!)),
        [
          ['defect', "'pack:git/svc' does not answer 'GHOST_ASK'"],
          ['defect', "'pack:git/svc' does not handle event 'GHOST_EV'"],
          ['uncertain', "load 'pack:git/svc' FETCH does not handle declared refusal(s): stale"],
        ],
      )
    },
  ],
  [
    'CLI --compose, --closed, --unused, and --json emit deterministic output and non-zero exit codes on defects',
    () => {
      written(
        `
        type Net = {
          systems: {
            alpha: { events: never; asks: { SYNC: { args: {}; answer: string } } }
            beta: { events: never; asks: { REFRESH: { args: {}; answer: string } } }
          }
          surfaces: {}
          views: {}
        }
        const net = forNet<Net>()
        export const alpha = net<{ states: { on: {}; dead: {} } }, never, Net['systems']['alpha']['asks']>()({
          initial: 'on',
          states: { on: {}, dead: {} },
          answers: { SYNC: async (_, { ask }) => ((await ask('beta', 'REFRESH', {})).ok ? 'ok' : 'no') },
        })
        export const beta = net<{}, never, Net['systems']['beta']['asks']>()({
          answers: { REFRESH: async (_, { ask }) => ((await ask('alpha', 'SYNC', {})).ok ? 'ok' : 'no') },
        })
      `,
        {},
        (file) => {
          const tsconfig = join(root, 'tsconfig.json')
          const textRes = runCli('--tsconfig', tsconfig, '--compose', file)
          strictEqual(textRes.status, 1)
          ok(textRes.out.includes('ask cycle: alpha.SYNC -> beta.REFRESH -> alpha.SYNC'), textRes.out)

          // --check --compose --json reports BOTH --check and --compose failure summaries on stderr.
          const jsonRes = runCli('--tsconfig', tsconfig, '--check', '--compose', '--json', file)
          strictEqual(jsonRes.status, 1)
          ok(jsonRes.err.includes('--check failed'), jsonRes.err)
          ok(jsonRes.err.includes('--compose failed'), jsonRes.err)
          const parsed = JSON.parse(jsonRes.out) as {
            version: number
            composed: { states: string[]; links: unknown[]; findings: Array<{ message: string }> }
          }
          strictEqual(parsed.version, 1)
          deepStrictEqual(parsed.composed.states, ['alpha', 'beta'])
          strictEqual(parsed.composed.links.length, 2)
          strictEqual(parsed.composed.findings[0]!.message, 'ask cycle: alpha.SYNC -> beta.REFRESH -> alpha.SYNC')
        },
      )

      // Clean --compose exits 0; --unused emits advisory uncertain (exit 0 without --strict, exit 1 with --strict);
      // --compose --strict fails on uncertain refusal findings (exit 1).
      written(
        `
        type SvcAsks = {
          SAVE: { args: {}; answer: string; refuses: 'empty' | 'conflict' }
          ORPHAN: { args: {}; answer: string }
        }
        type Net = {
          systems: {
            svc: { events: never; asks: SvcAsks }
            missing: { events: { type: 'PING' }; asks: {} }
          }
          surfaces: {}
          views: {}
        }
        const net = forNet<Net>()
        export const svc = net<{}, never, SvcAsks>()({
          answers: { SAVE: () => 'ok', ORPHAN: () => 'never' },
        })
        export const caller = net<{ data: { err: string }; calls: { save: 'single' } }>()({
          data: { err: '' },
          calls: ({ single }) => ({
            save: single('svc', 'SAVE', {
              done: (outcome) => {
                if (outcome.ok) return
                if (outcome.failure.kind === 'empty') return { data: { err: 'empty' } }
              },
            }),
          }),
        })
      `,
        {},
        (file) => {
          const tsconfig = join(root, 'tsconfig.json')
          const nonStrict = runCli('--tsconfig', tsconfig, '--compose', file)
          strictEqual(nonStrict.status, 0, nonStrict.err)
          ok(nonStrict.out.includes('findings:'), nonStrict.out)

          const strictRes = runCli('--tsconfig', tsconfig, '--compose', '--strict', file)
          strictEqual(strictRes.status, 1)
          ok(strictRes.out.includes("call 'svc' SAVE does not handle declared refusal(s): conflict"), strictRes.out)

          const strictJsonRes = runCli('--tsconfig', tsconfig, '--compose', '--strict', '--json', file)
          strictEqual(strictJsonRes.status, 1)
          ok(strictJsonRes.err.includes('--strict failed: 1 composed finding(s)'), strictJsonRes.err)

          const unusedAdvisory = runCli('--tsconfig', tsconfig, '--unused', file)
          strictEqual(unusedAdvisory.status, 0, unusedAdvisory.err)
          ok(
            unusedAdvisory.out.includes("answer 'ORPHAN' on 'svc' is never asked by any state in this system"),
            unusedAdvisory.out,
          )

          const unusedStrict = runCli('--tsconfig', tsconfig, '--unused', '--strict', file)
          strictEqual(unusedStrict.status, 1)
          ok(
            unusedStrict.out.includes("answer 'ORPHAN' on 'svc' is never asked by any state in this system"),
            unusedStrict.out,
          )
        },
      )

      written(
        `
        type Net = {
          systems: { missing: { events: { type: 'PING' }; asks: {} } }
          surfaces: { panel: { events: { type: 'GO' } } }
          views: {}
        }
        const net = forNet<Net>()
        export const panel = net<{}, { type: 'GO' }>()({
          on: {
            GO: (_, { tell }) => {
              tell('missing', { type: 'PING' })
            },
          },
        })
      `,
        {},
        (file) => {
          const tsconfig = join(root, 'tsconfig.json')
          const openRes = runCli('--tsconfig', tsconfig, '--compose', file)
          strictEqual(openRes.status, 0, openRes.err)

          const closedRes = runCli('--tsconfig', tsconfig, '--closed', file)
          strictEqual(closedRes.status, 1)
          ok(closedRes.out.includes("target 'missing' for tell PING is not registered in this system"), closedRes.out)
        },
      )
    },
  ],
  [
    'canonical cycle rotation, duplicate titles, dynamic-ask unused suppression, and else-if refusal chains',
    () => {
      // 1. Cycle starting lexically higher rotates canonically to smallest node (z.A -> a.B -> z.A => a.B -> z.A -> a.B).
      const rotGraphs = graphsIn(`
        type Net = {
          systems: {
            z: { events: never; asks: { A: { args: {}; answer: string } } }
            a: { events: never; asks: { B: { args: {}; answer: string } } }
          }
          surfaces: {}
          views: {}
        }
        const net = forNet<Net>()
        export const z = net<{}, never, Net['systems']['z']['asks']>()({
          answers: { A: async (_, { ask }) => ((await ask('a', 'B', {})).ok ? 'ok' : 'no') },
        })
        export const a = net<{}, never, Net['systems']['a']['asks']>()({
          answers: { B: async (_, { ask }) => ((await ask('z', 'A', {})).ok ? 'ok' : 'no') },
        })
      `)
      const rot = composeGraphs(rotGraphs)
      deepStrictEqual(
        rot.findings.map((f) => f.message),
        ['ask cycle: a.B -> z.A -> a.B'],
      )

      // 2. Duplicate state titles receive deterministic `(2)` suffixes and map cleanly via `wiring`.
      const dupGraphs = graphsIn(`
        type Net = {
          systems: { first: { events: never; asks: {} }; second: { events: never; asks: {} } }
          surfaces: {}
          views: {}
        }
        const net = forNet<Net>()
        export const one = net<{ data: { n: number } }>()({ data: { n: 0 } })
      `)
      const sameTitleGraphs = [dupGraphs[0]!, dupGraphs[0]!]
      const unboundDup = composeGraphs(sameTitleGraphs)
      deepStrictEqual([...unboundDup.states.keys()], ['one', 'one (2)'])
      const dupTitle = composeGraphs(sameTitleGraphs, { wiring: { first: 'one', second: 'one (2)' } })
      deepStrictEqual([...dupTitle.states.keys()], ['first', 'second'])

      // 3. `unused: true` suppresses orphan-answer reports when any state has a dynamic ask (or incomplete graph).
      const dynGraphs = graphsIn(`
        type Net = {
          systems: {
            svc: { events: never; asks: { PING: { args: {}; answer: string } } }
          }
          surfaces: {}
          views: {}
        }
        const net = forNet<Net>()
        export const svc = net<{}, never, Net['systems']['svc']['asks']>()({
          answers: { PING: () => 'pong' },
        })
        export const dyn = net<{ data: { target: string } }, { type: 'GO' }>()({
          data: { target: 'svc' },
          on: {
            GO: (_, { data, ask }) => {
              void ask(data.target as 'svc', 'PING', {})
            },
          },
        })
      `)
      const dynComposed = composeGraphs(dynGraphs, { unused: true })
      deepStrictEqual(
        dynComposed.findings.filter((f) => f.message.includes('never asked')),
        [],
      )

      // 4. `else if` refusal chains: partial chain flags missing refusal; chain ending in `else` is exhaustive.
      const chainGraphs = graphsIn(`
        type Asks = {
          DO: { args: {}; answer: string; refuses: 'a' | 'b' | 'c' }
        }
        type Net = {
          systems: { svc: { events: never; asks: Asks } }
          surfaces: {}
          views: {}
        }
        const net = forNet<Net>()
        export const svc = net<{}, never, Asks>()({ answers: { DO: () => 'ok' } })
        export const partial = net<{ data: { msg: string }; calls: { go: 'single' } }>()({
          data: { msg: '' },
          calls: ({ single }) => ({
            go: single('svc', 'DO', {
              done: (outcome) => {
                if (outcome.ok) return
                if (outcome.failure.kind === 'a') return { data: { msg: 'a' } }
                else if (outcome.failure.kind === 'b') return { data: { msg: 'b' } }
              },
            }),
          }),
        })
        export const exhaustive = net<{ data: { msg: string }; calls: { go: 'single' } }>()({
          data: { msg: '' },
          calls: ({ single }) => ({
            go: single('svc', 'DO', {
              done: (outcome) => {
                if (outcome.ok) return
                if (outcome.failure.kind === 'a') return { data: { msg: 'a' } }
                else if (outcome.failure.kind === 'b') return { data: { msg: 'b' } }
                else return { data: { msg: outcome.failure.kind } }
              },
            }),
          }),
        })
      `)
      const chainComposed = composeGraphs(chainGraphs)
      deepStrictEqual(
        chainComposed.findings.map((f) => [f.kind, f.message]),
        [['uncertain', "call 'svc' DO does not handle declared refusal(s): c"]],
      )
    },
  ],
  [
    'disambiguates same-name system vs surface, tracks starts children / report / raise under unused, fixes refusal FPs/FNs, respects overwrittenByUnread, and filters unreachable edges',
    () => {
      // 1. Same-name backend system 'notes' + window surface 'notes': broadcast/tell({ surface }) targets surface without false defects.
      const backendNotes = graphsIn(`
        type Net = {
          systems: { notes: { events: { type: 'RELOAD' }; asks: { LIST: { args: {}; answer: string[] } } } }
          surfaces: { notes: { events: { type: 'SYNCED' } } }
          views: {}
        }
        const net = forNet<Net>()
        export const notes = net<{}, { type: 'RELOAD' }, Net['systems']['notes']['asks']>()({
          answers: { LIST: () => [] },
          on: {
            RELOAD: (_, { broadcast }) => {
              broadcast('notes', { type: 'SYNCED' })
            },
          },
        })
      `)[0]!
      const surfaceNotes = graphsIn(`
        type Net = {
          systems: { notes: { events: { type: 'RELOAD' }; asks: { LIST: { args: {}; answer: string[] } } } }
          surfaces: { notes: { events: { type: 'SYNCED' } } }
          views: {}
        }
        const net = forNet<Net>()
        export const notes = net<{}, { type: 'SYNCED' }>()({
          on: {
            SYNCED: (_, { tell }) => {
              tell('notes', { type: 'RELOAD' })
            },
          },
        })
      `)[0]!
      const paired = composeGraphs([backendNotes, surfaceNotes], { closed: true })
      deepStrictEqual(paired.findings, [])
      deepStrictEqual(
        paired.links.map((l) => `${l.from} -> ${l.to} (${l.edge.kind} ${l.edge.name})`),
        ['notes -> notes (2) (broadcast SYNCED)', 'notes (2) -> notes (tell RELOAD)'],
      )
      // Explicit `surface:notes` wiring works cleanly too.
      const wiredPaired = composeGraphs([backendNotes, surfaceNotes], {
        wiring: { notes: 'notes', 'surface:notes': 'notes (2)' },
        closed: true,
      })
      deepStrictEqual(wiredPaired.findings, [])
      // Backend-only composition does NOT falsely resolve `broadcast('notes', ...)` to backend `notes` itself.
      const backendOnlyOpen = composeGraphs([backendNotes])
      deepStrictEqual(backendOnlyOpen.findings, [])
      deepStrictEqual(backendOnlyOpen.links, [])
      const backendOnlyClosed = composeGraphs([backendNotes], { closed: true })
      deepStrictEqual(
        backendOnlyClosed.findings.map((f) => f.message),
        ["target 'notes' for broadcast SYNCED is not registered in this system"],
      )

      // 2. `--unused`: skips started child by actual title (not slot key), marks parent `on` via child `report()`, and self `on` via `raise()`.
      const unusedFixGraphs = graphsIn(`
        type Net = { systems: {}; surfaces: {}; views: {} }
        const net = forNet<Net>()
        export const draftEditor = net<
          { data: { n: number }; reports: { type: 'CHILD_DONE' } },
          { type: 'EDIT' }
        >()({
          data: { n: 0 },
          on: {
            EDIT: (_, { report }) => {
              report({ type: 'CHILD_DONE' })
            },
          },
        })
        export const parent = net<
          { starts: { currentDraft: typeof draftEditor } },
          { type: 'CHILD_DONE' } | { type: 'SELF_RETRY' }
        >()({
          starts: () => ({ currentDraft: draftEditor }),
          on: {
            CHILD_DONE: (_, { raise }) => {
              raise({ type: 'SELF_RETRY' })
            },
            SELF_RETRY: () => {},
          },
        })
        // Unrelated top-level system whose name happens to equal parent's starts slot key: must NOT be skipped!
        export const currentDraft = net<{}, { type: 'ORPHAN_EV' }>()({
          on: { ORPHAN_EV: () => {} },
        })
      `)
      const unusedFix = composeGraphs(unusedFixGraphs, { unused: true })
      deepStrictEqual(
        unusedFix.findings.map((f) => f.message),
        ["event 'ORPHAN_EV' on 'currentDraft' is never sent by any state in this system"],
      )

      // 3. `readHandledRefusals` FP & FN fixes: pre-nested generic handling, side-effect var init, trailing ok-if, ok === true, destructured kind, asymmetric then/else.
      const refusalFixGraphs = graphsIn(`
        declare function handleFailure(f: unknown): void
        type Asks = {
          DO: { args: {}; answer: string; refuses: 'a' | 'b' }
        }
        type Net = {
          systems: { svc: { events: never; asks: Asks } }
          surfaces: {}
          views: {}
        }
        const net = forNet<Net>()
        export const svc = net<{}, never, Asks>()({ answers: { DO: () => 'ok' } })
        export const fpPreNested = net<{ data: { flag: boolean }; calls: { c: 'single' } }>()({
          data: { flag: true },
          calls: ({ single }) => ({
            c: single('svc', 'DO', {
              done: (outcome, { data }) => {
                if (outcome.ok) return
                handleFailure(outcome.failure)
                if (data.flag) {
                  if (outcome.failure.kind === 'a') return { data: { flag: false } }
                }
              },
            }),
          }),
        })
        export const fpVarCall = net<{ data: { n: number }; calls: { c: 'single' } }>()({
          data: { n: 0 },
          calls: ({ single }) => ({
            c: single('svc', 'DO', {
              done: (outcome) => {
                if (outcome.ok) return
                const _ignored = handleFailure(outcome.failure)
                void _ignored
                if (outcome.failure.kind === 'a') return { data: { n: 1 } }
              },
            }),
          }),
        })
        export const fnTrailingOk = net<{ data: { n: number }; calls: { c: 'single' } }>()({
          data: { n: 0 },
          calls: ({ single }) => ({
            c: single('svc', 'DO', {
              done: (outcome) => {
                if (!outcome.ok) {
                  if (outcome.failure.kind === 'a') return { data: { n: 1 } }
                }
                if (outcome.ok) return { data: { n: 2 } }
              },
            }),
          }),
        })
        export const fnOkTrue = net<{ data: { n: number }; calls: { c: 'single' } }>()({
          data: { n: 0 },
          calls: ({ single }) => ({
            c: single('svc', 'DO', {
              done: (outcome) => {
                if (outcome.ok === true) return
                if (outcome.failure.kind === 'a') return { data: { n: 1 } }
              },
            }),
          }),
        })
        export const fnDestructured = net<{ data: { n: number }; calls: { c: 'single' } }>()({
          data: { n: 0 },
          calls: ({ single }) => ({
            c: single('svc', 'DO', {
              done: (outcome) => {
                if (outcome.ok) return
                const { kind } = outcome.failure
                if (kind === 'a') return { data: { n: 1 } }
              },
            }),
          }),
        })
        export const fnAsymmetricElse = net<{ data: { flag: boolean; n: number }; calls: { c: 'single' } }>()({
          data: { flag: true, n: 0 },
          calls: ({ single }) => ({
            c: single('svc', 'DO', {
              done: (outcome, { data }) => {
                if (outcome.ok) return
                if (data.flag) {
                  switch (outcome.failure.kind) {
                    default:
                      return { data: { n: 9 } }
                  }
                } else {
                  if (outcome.failure.kind === 'a') return { data: { n: 1 } }
                }
              },
            }),
          }),
        })
      `)
      const refFix = composeGraphs(refusalFixGraphs)
      strictEqual(refFix.findings.length, 4)
      for (const f of refFix.findings) {
        strictEqual(f.kind, 'uncertain')
        strictEqual(f.message, "call 'svc' DO does not handle declared refusal(s): b")
      }

      // 4. `overwrittenByUnread`: spreading a dynamic event over `{ type: 'OLD' }` does not emit a false `'OLD'` defect.
      const spreadGraphs = graphsIn(`
        declare const dynEvent: { type: 'A' } | { type: 'B' }
        type Net = {
          systems: { target: { events: { type: 'A' } | { type: 'B' }; asks: {} } }
          surfaces: {}
          views: {}
        }
        const net = forNet<Net>()
        export const target = net<{}, { type: 'A' } | { type: 'B' }>()({
          on: { A: () => {}, B: () => {} },
        })
        export const sender = net<{}, { type: 'GO' }>()({
          on: {
            GO: (_, { tell }) => {
              tell('target', { type: 'OLD' as const, ...dynEvent })
            },
          },
        })
      `)
      const spreadComposed = composeGraphs(spreadGraphs, { closed: true })
      deepStrictEqual(spreadComposed.findings, [])

      // 5. Unreachable non-`answers` substates do not emit links or `--closed` defects.
      const deadSubGraphs = graphsIn(`
        type Net = {
          systems: { ghost: { events: { type: 'PING' }; asks: {} } }
          surfaces: {}
          views: {}
        }
        const net = forNet<Net>()
        export const host = net<{ states: { live: {}; dead: {} } }, { type: 'PING' }>()({
          initial: 'live',
          states: {
            live: {},
            dead: {
              on: {
                PING: (_, { tell }) => {
                  tell('ghost', { type: 'PING' })
                },
              },
            },
          },
        })
      `)
      const deadComposed = composeGraphs(deadSubGraphs, { closed: true })
      deepStrictEqual(deadComposed.links, [])
      deepStrictEqual(deadComposed.findings, [])

      // 6. Ask-cycle reported `line` is canonical regardless of graph input order.
      const cycleOrderGraphs = graphsIn(`
        type Net = {
          systems: {
            z: { events: never; asks: { A: { args: {}; answer: string } } }
            a: { events: never; asks: { B: { args: {}; answer: string } } }
          }
          surfaces: {}
          views: {}
        }
        const net = forNet<Net>()
        export const z = net<{}, never, Net['systems']['z']['asks']>()({
          answers: { A: async (_, { ask }) => ((await ask('a', 'B', {})).ok ? 'ok' : 'no') },
        })
        export const a = net<{}, never, Net['systems']['a']['asks']>()({
          answers: { B: async (_, { ask }) => ((await ask('z', 'A', {})).ok ? 'ok' : 'no') },
        })
      `)
      const c1 = composeGraphs(cycleOrderGraphs)
      const c2 = composeGraphs([...cycleOrderGraphs].reverse())
      strictEqual(c1.findings[0]!.line, c2.findings[0]!.line)
      strictEqual(c1.findings[0]!.column, c2.findings[0]!.column)
    },
  ],
])
