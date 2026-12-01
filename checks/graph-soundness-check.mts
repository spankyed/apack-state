// Soundness of static graph analysis: mutable lets/params, property escape/locality, helpers, generics, destructuring, this, and kernel-vs-graph soundness.
//
//   npx vitest run checks/graph-soundness-check.mts
import { deepStrictEqual, ok, strictEqual } from 'node:assert'
import { join } from 'node:path'
import type { StateGraph } from '../src/graph.ts'
import { system, type StepLog } from '../src/index.ts'
import { analyseGraphs } from './analyser.mts'
import { run } from './checks.mts'
import { dead, graphsIn, messages, root, strictGraphsIn } from './graph-helpers.mts'
import { live as soundnessLive } from './graphs/soundness.mts'

await run([
  [
    'a move a handler makes is read from what it returns, where the type its return is given leaves it out',
    () => {
      // `dead` is entered by nothing but what is written at `top`, and `keep` is armed only there; nothing enters `gone`.
      // `has` is what its shape declares for what is written there, and `arms` its timer where that is not as here.
      const source = (top: string, has = '', arms = `({ single }) => ({ keep: single({ after: 100 }) })`): string => `
import { importedHides } from './handlers.ts'
declare const anyValue: any
declare const somewhere: string
declare const elsewhere: { data: { n: number }; at: string }
declare const flag: boolean
declare const maybe: { data: { n: number }; at: 'dead' } | undefined
type Data = { data: { n: number } }
type Net = { systems: { svc: { events: never; asks: { X: { args: {}; answer: void; progress: number } } } }; surfaces: {}; views: { docs: { all: { args: {}; result: string } } } }
type Shape = { data: { n: number }; arms: { keep: 'single' }; states: { live: {}; dead: {}; gone: {} }; ${has} }
type Asked = ${top.startsWith('answers') ? `{ GET: { args: {}; answer: { at: string } } }` : '{}'}
const going = { data: { n: 1 }, at: 'dead' as const }
const plain: Data = { data: { n: 2 } }
function declaredHides(): Data { return going }
function declaredStays(): Data { return { data: { n: 2 } } }
const workedOut = () => { if (flag) return going; return plain }
const saidConst = () => ({ data: { n: 1 }, at: 'dead' } as const)
const namedHides = (): Data => going
const againHides = namedHides
const GO = function (): Data { return going }
const namedAnywhere = (): Data => anyValue
async function later(): Promise<Data> { return going }
export const hides = forNet<Net>()<Shape, { type: 'GO' }, Asked>()({
  data: { n: 0 }, initial: 'live', arms: ${arms},
  ${top},
  states: { live: {}, dead: { on: { GO: (_, { arm }) => { arm('keep') } } }, gone: {} },
})
`
      const BESIDE = {
        'handlers.ts': `const going = { data: { n: 1 }, at: 'dead' as const }\nexport const importedHides = (): { data: { n: number } } => going\n`,
      }
      const read = (text: string, has?: string, arms?: string): StateGraph =>
        graphsIn(source(text, has, arms), BESIDE)[0]!
      const top = (text: string, has?: string, arms?: string): string[] => dead(messages(read(text, has, arms)))
      const hidden = (handler: string): string[] => top(`on: { GO: ${handler} }`)
      const gone = ['gone is never entered']
      const neither = ['dead is never entered, so nothing arms keep', 'gone is never entered']
      // The type says only that the data changes; the value also says where it goes, and it goes nowhere else.
      deepStrictEqual(hidden(`(): Data => going`), gone)
      deepStrictEqual(hidden(`(): Data => { if (Math.random() > 0.5) return { data: { n: 2 } }; return going }`), gone)
      deepStrictEqual(hidden(`function (): Data { return going }`), gone)
      deepStrictEqual(top(`on: { GO(): Data { return going } }`), gone)
      // So does a type worked out from two values, one of which is the other with a move: it is the one without.
      deepStrictEqual(hidden(`() => { if (flag) return going; return plain }`), gone)
      deepStrictEqual(hidden(`() => (flag ? going : plain)`), gone)
      deepStrictEqual(hidden(`() => (flag && going) || plain`), gone)
      deepStrictEqual(hidden(`() => (flag && plain) || going`), gone)
      deepStrictEqual(hidden(`() => (flag && (flag ? going : plain)) || plain`), gone)
      deepStrictEqual(hidden(`() => maybe ?? plain`), gone)
      deepStrictEqual(hidden(`() => (flag ? plain : undefined) ?? going`), gone)
      deepStrictEqual(hidden(`() => (void 0, flag ? plain : going)`), gone)
      // And a type the value is said to be.
      deepStrictEqual(hidden(`() => going as Data`), gone)
      deepStrictEqual(hidden(`() => going satisfies Data as Data`), gone)
      deepStrictEqual(hidden(`() => (going as Data)!`), gone)
      deepStrictEqual(hidden(`() => <Data>going`), gone)
      deepStrictEqual(hidden(`() => (flag ? going : plain) satisfies Data`), gone)
      deepStrictEqual(hidden(`(): Data => plain as typeof going`), gone)
      // And a type a name is given, where it names what the value was made as.
      deepStrictEqual(hidden(`() => { const held: Data = going; return held }`), gone)
      deepStrictEqual(
        hidden(`() => { const held: Data = flag ? going : plain; const again = held; return again }`),
        gone,
      )
      // One given itself, as code half written may be, is read to an end.
      deepStrictEqual(hidden(`() => { const held: Data = flag ? held : going; return held }`), gone)
      // A value that could be anything, or that goes to a state not known, may go anywhere.
      deepStrictEqual(hidden(`(): Data => anyValue`), [])
      deepStrictEqual(hidden(`(): Data => elsewhere`), [])
      // What a function kept inside it returns is not what it returns.
      deepStrictEqual(
        hidden(`(): Data => { const inner = (): unknown => going; void inner; return { data: { n: 2 } } }`),
        neither,
      )
      deepStrictEqual(
        hidden(`(): Data => { function inner(): unknown { return going } void inner; return { data: { n: 2 } } }`),
        neither,
      )
      // And one whose values go nowhere is still told so.
      deepStrictEqual(hidden(`(): Data => ({ data: { n: 2 } })`), neither)

      // A handler written elsewhere is read where it is written: a function declared, one kept under a name, the name
      // of that, one in another file. What it arms is not read, so `keep` may be armed, and is not said.
      for (const named of ['declaredHides', 'namedHides', '(namedHides)', 'againHides', 'importedHides'])
        deepStrictEqual(hidden(named), gone, named)
      deepStrictEqual(top(`on: { GO }`), gone)
      deepStrictEqual(hidden('workedOut'), gone)
      deepStrictEqual(hidden('saidConst'), gone)
      deepStrictEqual(hidden('namedAnywhere'), [])
      deepStrictEqual(hidden('declaredStays'), ['dead is never entered', 'gone is never entered'])

      // Wherever a handler is written, it is read so: what a state takes, answers, does and is told its work failed
      // with, what a call and a read come back to, what a view is heard with, and what a timer does when it expires.
      const armed = `on: { GO: (_, { arm }) => { arm('keep') } }`
      // Each is listed as a move under what it is, and what is written beside it and goes nowhere as changing data only.
      const [internal, calls] = [`internal: { type: 'IN' }`, `calls: { save: 'single' }`]
      const each: Array<{ text: string; on: string; stays?: string[]; has?: string; arms?: string }> = [
        { text: `internal: { IN: (): Data => going }`, on: 'IN', has: internal },
        { text: `internal: { IN: declaredHides }`, on: 'IN', has: internal },
        {
          text: `answers: { GET: (): ReturnType<typeof answered<{ at: string }, Data>> => answered({ at: 'gone' }, going) }`,
          on: 'GET (answering)',
        },
        { text: `run: (): Data => going`, on: '(its work ends)' },
        { text: `run: declaredHides`, on: '(its work ends)' },
        { text: `run: later, failed: () => {}`, on: '(its work ends)', stays: ['(its work fails)'] },
        { text: `run: async () => {}, failed: (): Data => going`, on: '(its work fails)' },
        { text: `run: async () => {}, failed: declaredHides`, on: '(its work fails)' },
        {
          text: `calls: ({ single }) => ({ save: single('svc', 'X', { done: (): Data => going }) })`,
          on: 'save (done)',
          has: calls,
        },
        {
          text: `calls: ({ single }) => ({ save: single('svc', 'X', { done: () => {}, progress: (): Data => going }) })`,
          on: 'save (progress)',
          stays: ['save (done)'],
          has: calls,
        },
        {
          text: `calls: ({ single }) => ({ save: single('svc', 'X', { done: declaredHides }) })`,
          on: 'save (done)',
          has: calls,
        },
        {
          text: `loads: (load) => ({ got: load('svc', 'X', { from: [], done: (): Data => going }) })`,
          on: 'got (done)',
        },
        {
          text: `loads: (load) => ({ got: load('svc', 'X', { from: [], done: () => {}, progress: namedHides }) })`,
          on: 'got (progress)',
          stays: ['got (done)'],
        },
        {
          text: `follows: (follow) => ({ docs: follow('docs', 'all', { from: [], updated: (): Data => going }) })`,
          on: 'docs (updated)',
        },
        {
          text: `follows: (follow) => ({ docs: follow('docs', 'all', { from: [], updated: declaredHides }) })`,
          on: 'docs (updated)',
        },
        {
          text: armed,
          on: 'keep (expired)',
          stays: ['GO'],
          arms: `({ single }) => ({ keep: single({ after: 100, expired: (): Data => going }) })`,
        },
        {
          text: armed,
          on: 'keep (expired)',
          stays: ['GO'],
          arms: `({ single }) => ({ keep: single({ after: 100, expired: declaredHides }) })`,
        },
      ]
      for (const { text, on, stays = [], has, arms } of each) {
        const graph = read(text, has, arms)
        deepStrictEqual(dead(messages(graph)), gone, `${text} ${arms ?? ''}`)
        deepStrictEqual(graph.moves, [{ from: 'anywhere', on, to: ['dead'] }], `${text} ${arms ?? ''}`)
        deepStrictEqual([...graph.stays].sort(), [...stays, 'GO in dead'].sort(), `${text} ${arms ?? ''}`)
      }
      // What an answer is, where it comes with no change, is not where the state goes.
      deepStrictEqual(top(`answers: { GET: (): { at: 'dead' } => ({ at: 'dead' }) }`), neither)

      // A function inside a handler, or handed to what a declaration is made with, is not a handler: what it returns,
      // and the type that is given, say nothing of where the state goes.
      for (const text of [
        `on: { GO: () => { void [1].map((x): { at: number } => ({ at: x })) } }`,
        `on: { GO: () => { void [1].map(function (x): { at: number } { return { at: x } }) } }`,
        `on: { GO: () => { void { made(): { at: string } { return { at: somewhere } } } } }`,
        `run: () => { void [1].map((x): { at: number } => ({ at: x })) }`,
        `listen: () => { const stop = [1].map((x): { at: number } => ({ at: x })); return (): void => { void stop } }`,
        `listen: (): (() => { at: string }) => () => ({ at: somewhere })`,
        `listen: () => Object.assign(() => {}, { at: somewhere })`,
        `loads: (load) => ({ got: load('svc', 'X', { from: [], args: (): { at: number } => ({ at: 1 }), done: () => {} }) })`,
        `follows: (follow) => ({ docs: follow('docs', 'all', { from: [], args: (): { at: number } => ({ at: 1 }), updated: () => {} }) })`,
      ])
        deepStrictEqual(top(text), neither, text)
      deepStrictEqual(
        top(
          `calls: ({ single }) => ({ save: single('svc', 'X', { args: (): { at: number } => ({ at: 1 }), done: () => {} }) })`,
          calls,
        ),
        neither,
      )
    },
  ],
  [
    'a move read from what a handler returns is listed with the moves, and the handler not among those that change data only',
    () => {
      const listed = (handler: string): StateGraph =>
        graphsIn(`
declare const anyValue: any
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { live: {}; dead: {}; other: {} } }
const going = { data: { n: 1 }, at: 'dead' as const }
function declaredHides(): Data { return going }
export const hides = state<Shape, { type: 'FIRST' } | { type: 'GO' } | { type: 'LAST' }>()({
  data: { n: 0 }, initial: 'live',
  on: { FIRST: () => ({ at: 'live' }), GO: ${handler}, LAST: () => ({ at: 'other' }) },
  states: { live: {}, dead: { on: { GO: () => {} } }, other: {} },
})
`)[0]!
      const around = [
        { from: 'anywhere', on: 'FIRST', to: ['live'] },
        { from: 'anywhere', on: 'LAST', to: ['other'] },
      ]
      for (const handler of [`(): Data => going`, 'declaredHides']) {
        const graph = listed(handler)
        // Where its handler is written, among the others.
        deepStrictEqual(graph.moves, [around[0], { from: 'anywhere', on: 'GO', to: ['dead'] }, around[1]], handler)
        deepStrictEqual(graph.stays, ['GO in dead'], handler)
        ok(/\n +anywhere +GO +→ dead\n/.test(graph.text), graph.text)
      }
      // An event a state takes from others and from itself is listed for each, with where each goes.
      const both = graphsIn(`
type Data = { data: { n: number } }
type Shape = { data: { n: number }; internal: { type: 'GO' }; states: { live: {}; dead: {}; other: {} } }
const going = { data: { n: 1 }, at: 'dead' as const }
export const twice = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'live',
  on: { GO: () => ({ at: 'other' }) },
  internal: { GO: (): Data => going },
  states: { live: {}, dead: {}, other: {} },
})
`)[0]!
      deepStrictEqual(both.moves, [
        { from: 'anywhere', on: 'GO', to: ['other'] },
        { from: 'anywhere', on: 'GO', to: ['dead'] },
      ])
      deepStrictEqual(both.findings, [])
      // One that goes nowhere changes data only, and one that may go anywhere is neither.
      deepStrictEqual(listed(`(): Data => ({ data: { n: 2 } })`).stays, ['GO', 'GO in dead'])
      deepStrictEqual(listed(`(): Data => ({ data: { n: 2 } })`).moves, around)
      deepStrictEqual(listed(`(): Data => anyValue`).stays, ['GO in dead'])
      deepStrictEqual(listed(`(): Data => anyValue`).moves, around)
    },
  ],
  [
    'the change an answer comes with, and a const kept in another file, are read as what they were given',
    () => {
      const index = join(root, 'src', 'index.ts').replaceAll('\\', '/')
      // `dead` is entered by nothing but what is written at `top`, and `keep` is armed only there; nothing enters `gone`.
      const source = (top: string): string => `
import { answered as lib, within } from '${index}'
import * as kit from '${index}'
import { answered as own } from './own.ts'
import * as whole from './consts.ts'
import { importedConst, importedAgain, importedPlain, importedLet, passedOn } from './consts.ts'
import { declaredConst, declaredGoing } from './declared'
declare const flag: boolean
declare const ambientData: Data
declare const ambientNumber: number
declare const ambientUnchanged: { answer: number; next: undefined }
declare const ambientChanged: { answer: number; next: Data }
type Data = { data: { n: number } }
type Shape = { data: { n: number }; arms: { keep: 'single' }; states: { live: {}; dead: {}; gone: {} } }
const going = { data: { n: 1 }, at: 'dead' as const }
const plain: Data = { data: { n: 2 } }
const heldConst: Data = going
const mine = (answer: number, next: Data) => ({ answer, next })
export const hides = state<Shape, { type: 'GO' }, { GET: { args: {}; answer: number } }>()({
  data: { n: 0 }, initial: 'live', arms: ({ single }) => ({ keep: single({ after: 100 }) }),
  ${top},
  states: { live: {}, dead: { on: { GO: (_, { arm }) => { arm('keep') } } }, gone: {} },
})
`
      const BESIDE = {
        'consts.ts': `type Data = { data: { n: number } }\nconst going = { data: { n: 1 }, at: 'dead' as const }\nexport const importedConst: Data = going\nexport const importedAgain = importedConst\nexport const importedPlain: Data = { data: { n: 2 } }\nexport let importedLet: Data = going\nexport { importedConst as passedOn }\n`,
        'declared.d.ts': `export declare const declaredConst: { data: { n: number } }\nexport declare const declaredGoing: { data: { n: number }; at: 'dead' }\n`,
        'own.ts': `export function answered<V, X>(answer: V, next: X): { answer: V; next: { data: { n: number } } } { void next; return { answer, next: { data: { n: 2 } } } }\n`,
      }
      const read = (top: string): StateGraph => graphsIn(source(top), BESIDE)[0]!
      const top = (text: string): string[] => dead(messages(read(text)))
      const gone = ['gone is never entered']
      const neither = ['dead is never entered, so nothing arms keep', 'gone is never entered']
      // The change is typed as what `answered` is given, which may say less than the value given does.
      for (const next of [
        `going`,
        `flag ? going : plain`,
        `going as Data`,
        `heldConst`,
        `(flag && plain) || going`,
        `importedConst`,
      ]) {
        const graph = read(`answers: { GET: () => answered(1, ${next}) }`)
        deepStrictEqual(dead(messages(graph)), gone, next)
        deepStrictEqual(graph.moves, [{ from: 'anywhere', on: 'GET (answering)', to: ['dead'] }], next)
      }
      deepStrictEqual(top(`answers: { GET: () => (flag ? 1 : answered(1, heldConst)) }`), gone)
      deepStrictEqual(top(`answers: { GET: () => lib(1, going as Data) }`), gone)
      deepStrictEqual(top(`answers: { GET: () => (answered)(1, going as Data) }`), gone)
      deepStrictEqual(top(`answers: { GET: () => kit.answered(1, going as Data) }`), gone)
      // A change that goes nowhere is still told so, and the answer itself is no change.
      deepStrictEqual(top(`answers: { GET: () => answered(1, plain) }`), neither)
      // One half written, with no change given yet, is read to an end: what it gives back is not known.
      deepStrictEqual(top(`answers: { GET: () => answered(1) }`), [])
      deepStrictEqual(top(`answers: { GET: () => answered(going as never, plain) }`), neither)
      // What anything else is given is not what it gives back: another function of that name, and another of this package.
      deepStrictEqual(top(`answers: { GET: () => mine(1, going as Data) }`), neither)
      deepStrictEqual(top(`answers: { GET: () => own(1, going as Data) }`), neither)
      deepStrictEqual(top(`answers: { GET: () => within(going, going as never) as never }`), neither)

      // A const of another file is what it was given there: under its own name, another, one it is passed on under, or the file's.
      for (const named of [
        'importedConst',
        'importedAgain',
        'passedOn',
        'whole.importedConst',
        '(whole.importedAgain)',
      ])
        deepStrictEqual(top(`on: { GO: () => ${named} }`), gone, named)
      deepStrictEqual(top(`on: { GO: () => importedPlain }`), neither)
      // A name of another file that is no const may be given another value since, and is read by its type.
      deepStrictEqual(top(`on: { GO: () => importedLet }`), neither)
      // One only declared goes where its type says it does, and anywhere where its type does not say.
      deepStrictEqual(top(`on: { GO: () => declaredGoing }`), gone)
      deepStrictEqual(top(`on: { GO: () => declaredConst }`), [])
      deepStrictEqual(top(`on: { GO: () => ambientData }`), [])
      deepStrictEqual(top(`on: { GO: () => (flag ? plain : ambientData) }`), [])
      // As an answer it may be one that comes with a change, unless its type is of no object or says there is no change.
      deepStrictEqual(top(`answers: { GET: () => ambientData as never }`), [])
      deepStrictEqual(top(`answers: { GET: () => ambientChanged as never }`), [])
      deepStrictEqual(top(`answers: { GET: () => ambientNumber }`), neither)
      deepStrictEqual(top(`answers: { GET: () => ambientUnchanged as never }`), neither)
      // A name a loop gives a value is read by its type, as any name that is no const of its own is.
      deepStrictEqual(top(`on: { GO: () => { for (const each of [plain]) return each; return plain } }`), neither)
    },
  ],
  [
    'returned local let tracks closure reassignments without losing dead-state precision',
    () => {
      const closureLet = readLetGraph(
        `let next: { at: 'a' } | { at: 'b' } = { at: 'a' }; const flip = () => { next = { at: 'b' } }; flip(); return next`,
      )
      deepStrictEqual(closureLet.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(closureLet)), ['c is never entered'])

      const narrowClosure = readLetGraph(
        `let next: Data = { data: { n: 0 } }; const flip = () => { next = toB }; flip(); return next`,
      )
      deepStrictEqual(narrowClosure.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(narrowClosure)), ['c is never entered'])

      const unusedMember = readLetGraph(`let next: { at: 'a' } | { at: 'b' } = { at: 'a' }; return next`)
      deepStrictEqual(unusedMember.moves, [{ from: 'anywhere', on: 'GO', to: ['a'] }])
      deepStrictEqual(dead(messages(unusedMember)), ['b is never entered', 'c is never entered'])
    },
  ],
  [
    'outer let uses its declared type and local let tracks destructuring, for-of, destructured declarations, and inner helpers',
    () => {
      const outerLet = readLetGraph(
        `shared = { at: 'a' }; mutate(); return shared`,
        `let shared: { at: 'a' } | { at: 'b' } = { at: 'a' }; const mutate = () => { shared = { at: 'b' } }`,
      )
      deepStrictEqual(outerLet.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const unmutatedOuterLet = readLetGraph(
        `return mode.at === 'a' ? mode : { at: 'a' }`,
        `let mode: { at: 'a' } | { at: 'b' } = { at: 'a' }`,
      )
      deepStrictEqual(unmutatedOuterLet.moves, [{ from: 'anywhere', on: 'GO', to: ['a'] }])
      deepStrictEqual(dead(messages(unmutatedOuterLet)), ['b is never entered', 'c is never entered'])

      const shorthandDestructure = readLetGraph(
        `let next: { at: 'a' } | { at: 'b' } = { at: 'a' }; const flip = () => { ({ next } = { next: { at: 'b' } }) }; flip(); return next`,
      )
      deepStrictEqual(shorthandDestructure.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const forOfAssign = readLetGraph(
        `let next: { at: 'a' } | { at: 'b' } = { at: 'a' }; const items: Array<{ at: 'a' } | { at: 'b' }> = [{ at: 'b' }]; const flip = () => { for (next of items) {} }; flip(); return next`,
      )
      deepStrictEqual(forOfAssign.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const destructuredDecl = readLetGraph(
        `let [next]: Array<{ at: 'a' } | { at: 'b' }> = [{ at: 'a' }]; const flip = () => { next = { at: 'b' } }; if (next && next.at === 'a') { flip(); return next }`,
      )
      deepStrictEqual(destructuredDecl.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const viaInnerHelper = readLetGraph(
        `let next: Data = { data: { n: 0 } }; const flip = () => { next = toB }; const getNext = () => next; flip(); return getNext()`,
      )
      deepStrictEqual(viaInnerHelper.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
    },
  ],
  [
    'parameters, destructured defaults, and module-helper local lets keep narrowing precision and track closure writes',
    () => {
      const paramDefault = readLetGraph(`return helper()`, `function helper(next: Data = toB): Data { return next }`)
      deepStrictEqual(paramDefault.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(paramDefault)), ['c is never entered'])

      const bindingDefault = readLetGraph(`let { next = toB }: { next?: Data } = {}; return next`)
      deepStrictEqual(bindingDefault.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])

      const unmutatedParam = readLetGraph(
        `return pick({ at: 'a' })`,
        `function pick(next: { at: 'a' } | { at: 'b' }) { if (next.at === 'a') return next; return undefined }`,
      )
      deepStrictEqual(unmutatedParam.moves, [{ from: 'anywhere', on: 'GO', to: ['a'] }])
      deepStrictEqual(dead(messages(unmutatedParam)), ['b is never entered', 'c is never entered'])

      const reassignedParam = readLetGraph(
        `return flipParam({ at: 'a' })`,
        `function flipParam(next: { at: 'a' } | { at: 'b' }) { const f = () => { next = { at: 'b' } }; if (next.at === 'a') { f(); return next } return undefined }`,
      )
      deepStrictEqual(reassignedParam.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const moduleHelperLet = readLetGraph(
        `return outerHelper()`,
        `function outerHelper(): Data { let next: Data = { data: { n: 0 } }; const flip = () => { next = toB }; const getNext = () => next; flip(); return getNext() }`,
      )
      deepStrictEqual(moduleHelperLet.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
    },
  ],
  [
    'returned object property tracks closure writes, aliasing, mutator helpers, Object.assign, and narrowed guards across calls (a2-a6)',
    () => {
      const a2Closure = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const flip = () => { box.next = { at: 'b' } }; if (box.next.at === 'a') { flip(); return box.next }`,
      )
      deepStrictEqual(a2Closure.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(a2Closure)), ['c is never entered'])

      const a3Alias = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const alias = box; if (box.next.at === 'a') { alias.next = { at: 'b' }; return box.next }`,
      )
      deepStrictEqual(a3Alias.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const a3ReverseAlias = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const alias = box; const flip = () => { box.next = { at: 'b' } }; if (alias.next.at === 'a') { flip(); return alias.next }`,
      )
      deepStrictEqual(a3ReverseAlias.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const a4Mutator = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; box.next = { at: 'a' }; mutate(box); return box.next`,
        `const mutate = (b: { next: { at: 'a' } | { at: 'b' } }) => { b.next = { at: 'b' } }`,
      )
      deepStrictEqual(a4Mutator.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const a5Assign = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; if (box.next.at === 'a') { Object.assign(box, { next: { at: 'b' } }); return box.next }`,
      )
      deepStrictEqual(a5Assign.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const a6Guard = readLetGraph(
        `if (shared.next.at === 'a') { reset(shared); return shared.next }`,
        `const shared: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; declare function reset(b: typeof shared): void`,
      )
      deepStrictEqual(a6Guard.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
    },
  ],
  [
    'sub-object prefix escape, method mutation, destructuring, for-of, and outer objects fall back to declared property type',
    () => {
      const subObjectAlias = readLetGraph(
        `const box: { inner: { next: { at: 'a' } | { at: 'b' } } } = { inner: { next: { at: 'a' } } }; const inner = box.inner; if (box.inner.next.at === 'a') { inner.next = { at: 'b' }; return box.inner.next }`,
      )
      deepStrictEqual(subObjectAlias.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const subObjectMutator = readLetGraph(
        `const box: { inner: { next: { at: 'a' } | { at: 'b' } } } = { inner: { next: { at: 'a' } } }; if (box.inner.next.at === 'a') { mutate(box.inner); return box.inner.next }`,
        `declare function mutate(x: { next: { at: 'a' } | { at: 'b' } }): void`,
      )
      deepStrictEqual(subObjectMutator.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const methodMutate = readLetGraph(
        `const arr: Array<{ at: 'a' } | { at: 'b' }> = [{ at: 'a' }]; if (arr[0]!.at === 'a') { arr.splice(0, 1, { at: 'b' }); return arr[0]! }`,
      )
      deepStrictEqual(methodMutate.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const destructuredProp = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const flip = () => { ({ next: box.next } = { next: { at: 'b' } }) }; if (box.next.at === 'a') { flip(); return box.next }`,
      )
      deepStrictEqual(destructuredProp.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const forOfProp = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const items: Array<{ at: 'a' } | { at: 'b' }> = [{ at: 'b' }]; const flip = () => { for (box.next of items) {} }; if (box.next.at === 'a') { flip(); return box.next }`,
      )
      deepStrictEqual(forOfProp.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const rootReassigned = readLetGraph(
        `let box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const flip = () => { box = { next: { at: 'b' } } }; if (box.next.at === 'a') { flip(); return box.next }`,
      )
      deepStrictEqual(rootReassigned.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
    },
  ],
  [
    'unescaped local const objects preserve narrowing precision while narrow-typed local properties still recover excess at',
    () => {
      const unmutatedProp = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; return box.next.at === 'a' ? box.next : { at: 'a' }`,
      )
      deepStrictEqual(unmutatedProp.moves, [{ from: 'anywhere', on: 'GO', to: ['a'] }])
      deepStrictEqual(dead(messages(unmutatedProp)), ['b is never entered', 'c is never entered'])

      const nestedUnmutated = readLetGraph(
        `const box: { inner: { next: { at: 'a' } | { at: 'b' } } } = { inner: { next: flag ? { at: 'a' } : { at: 'b' } } }; if (box.inner.next.at === 'a') return box.inner.next`,
        `declare const flag: boolean`,
      )
      deepStrictEqual(nestedUnmutated.moves, [{ from: 'anywhere', on: 'GO', to: ['a'] }])
      deepStrictEqual(dead(messages(nestedUnmutated)), ['b is never entered', 'c is never entered'])

      const narrowProp = readLetGraph(
        `const box: { next: Data } = { next: { data: { n: 0 } } }; const flip = () => { box.next = toB }; flip(); return box.next`,
      )
      deepStrictEqual(narrowProp.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(narrowProp)), ['c is never entered'])

      const nestedProp = readLetGraph(
        `const box: { inner: { next: { at: 'a' } | { at: 'b' } } } = { inner: { next: { at: 'a' } } }; const flip = () => { box.inner['next'] = { at: 'b' } }; if (box.inner.next.at === 'a') { flip(); return box.inner.next }`,
      )
      deepStrictEqual(nestedProp.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
    },
  ],
  [
    'property fallback resolves nullable and discriminated unions',
    () => {
      const nullable = readLetGraph(
        `let box: { next: { at: 'a' } | { at: 'b' } } | undefined = { next: { at: 'a' } }; const flip = () => { box = other }; if (box && box.next.at === 'a') { flip(); return box.next }`,
        `declare const other: { next: { at: 'a' } | { at: 'b' } } | undefined`,
      )
      deepStrictEqual(nullable.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(nullable)), ['c is never entered'])

      const discUnion = readLetGraph(
        `let box: { kind: 'x'; next: { at: 'a' } } | { kind: 'y'; next: { at: 'b' } } | { kind: 'z'; other: number } = { kind: 'x', next: { at: 'a' } }; const flip = () => { box = other }; if (box.kind === 'x') { flip(); return box.next }`,
        `declare const other: { kind: 'x'; next: { at: 'a' } } | { kind: 'y'; next: { at: 'b' } } | { kind: 'z'; other: number }`,
      )
      deepStrictEqual(discUnion.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(discUnion)), ['c is never entered'])
    },
  ],
  [
    'property fallback resolves index signatures, dynamic element reads, and unknown roots',
    () => {
      const indexed = readLetGraph(
        `const box: Record<string, { at: 'a' } | { at: 'b' }> = { next: { at: 'a' } }; const flip = () => { box[dynKey] = { at: 'b' } }; if (box.next!.at === 'a') { flip(); return box.next! }`,
        `declare const dynKey: string`,
      )
      deepStrictEqual(indexed.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(indexed)), ['c is never entered'])

      const intermediateDyn = readLetGraph(
        `const box: Record<string, { next: { at: 'a' } | { at: 'b' } }> = { slot: { next: { at: 'a' } } }; const flip = () => { box[dynKey]!.next = { at: 'b' } }; if (box.slot!.next.at === 'a') { flip(); return box.slot!.next }`,
        `declare const dynKey: string`,
      )
      deepStrictEqual(intermediateDyn.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(intermediateDyn)), ['c is never entered'])

      const dynamicReturned = readLetGraph(
        `const box: Record<string, { at: 'a' } | { at: 'b' }> = { next: { at: 'a' } }; const k: string = 'next'; if (box[k]!.at === 'a') { mutate(box); return box[k]! }`,
        `declare function mutate(x: Record<string, { at: 'a' } | { at: 'b' }>): void`,
      )
      deepStrictEqual(dynamicReturned.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(dynamicReturned)), ['c is never entered'])

      const unknownFallback = readLetGraph(
        `let box: unknown = { next: { at: 'a' } }; const flip = () => { box = other }; if (isBox(box)) { flip(); return box.next }`,
        `declare const other: unknown\nfunction isBox(x: unknown): x is { next: { at: 'a' } } { return Boolean(x) }`,
      )
      deepStrictEqual(dead(messages(unknownFallback)), [])
      deepStrictEqual(unknownFallback.complete, false)
    },
  ],
  [
    'imported outer objects and third-module writers fall back to declared property types',
    () => {
      const beside = {
        'mod.ts': `export const importedBox: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }
export const thirdPartyBox: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }`,
        'writer.ts': `import { thirdPartyBox } from './mod.ts'
export const writeFromThirdModule = () => { thirdPartyBox.next = { at: 'b' } }`,
      }
      const run = (body: string): StateGraph =>
        graphsIn(
          `import { importedBox, thirdPartyBox } from './mod.ts'
import { writeFromThirdModule } from './writer.ts'
type Shape = { states: { a: {}; b: {}; c: {} } }
export const s = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  on: { GO: () => { void importedBox; void thirdPartyBox; void writeFromThirdModule; ${body} } },
  states: { a: {}, b: {}, c: {} },
})`,
          beside,
        )[0]!

      const importedMut = run(
        `const flip = () => { importedBox.next = { at: 'b' } }; if (importedBox.next.at === 'a') { flip(); return importedBox.next }`,
      )
      deepStrictEqual(importedMut.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(importedMut)), ['c is never entered'])

      const thirdModuleMut = run(
        `if (thirdPartyBox.next.at === 'a') { writeFromThirdModule(); return thirdPartyBox.next }`,
      )
      deepStrictEqual(thirdModuleMut.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(thirdModuleMut)), ['c is never entered'])
    },
  ],
  [
    'namespace imports and ambient objects fall back to declared property types',
    () => {
      const beside = {
        'mod.ts': `export const modMutated: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }
export const flipMod = () => { modMutated.next = { at: 'b' } }
export const callerMutated: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }`,
      }
      const run = (body: string): StateGraph =>
        graphsIn(
          `import * as ns from './mod.ts'
declare const ambientBox: { next: { at: 'a' } | { at: 'b' } }
declare function touch(): void
type Shape = { states: { a: {}; b: {}; c: {} } }
export const s = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  on: { GO: () => { void ns; void ambientBox; void touch; ${body} } },
  states: { a: {}, b: {}, c: {} },
})`,
          beside,
        )[0]!

      const nsModMut = run(`if (ns.modMutated.next.at === 'a') { ns.flipMod(); return ns.modMutated.next }`)
      deepStrictEqual(nsModMut.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(nsModMut)), ['c is never entered'])

      const nsCallerMut = run(
        `const flip = () => { ns.callerMutated.next = { at: 'b' } }; if (ns.callerMutated.next.at === 'a') { flip(); return ns.callerMutated.next }`,
      )
      deepStrictEqual(nsCallerMut.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(nsCallerMut)), ['c is never entered'])

      const ambient = run(`if (ambientBox.next.at === 'a') { touch(); return ambientBox.next }`)
      deepStrictEqual(ambient.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(ambient)), ['c is never entered'])
    },
  ],
  [
    'property writes handle shorthand destructuring, for-of, non-null assertions, and numeric/const keys',
    () => {
      const shorthand = readLetGraph(
        `let box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const flip = () => { ({ box } = src) }; if (box.next.at === 'a') { flip(); return box.next }`,
        `declare const src: { box: { next: { at: 'a' } | { at: 'b' } } }`,
      )
      deepStrictEqual(shorthand.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const shorthandForOf = readLetGraph(
        `let box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const flip = () => { for ({ box } of items) {} }; if (box.next.at === 'a') { flip(); return box.next }`,
        `declare const items: Array<{ box: { next: { at: 'a' } | { at: 'b' } } }>`,
      )
      deepStrictEqual(shorthandForOf.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const nonNull = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } | undefined = { next: { at: 'a' } }; const flip = () => { box!.next = { at: 'b' } }; if (box!.next.at === 'a') { flip(); return box!.next }`,
      )
      deepStrictEqual(nonNull.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const numericKey = readLetGraph(
        `const arr: Array<{ at: 'a' } | { at: 'b' }> = [{ at: 'a' }]; const flip = () => { arr[0] = { at: 'b' } }; if (arr[0]!.at === 'a') { flip(); return arr[0]! }`,
      )
      deepStrictEqual(numericKey.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const constKey = readLetGraph(
        `const KEY = 'next'; const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const flip = () => { box[KEY] = { at: 'b' } }; if (box[KEY].at === 'a') { flip(); return box[KEY] }`,
      )
      deepStrictEqual(constKey.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
    },
  ],
  [
    'property writes handle prefix writes, nullish assignment, and this.next on object literals and classes',
    () => {
      const prefixWrite = readLetGraph(
        `const box: { inner: { next: { at: 'a' } | { at: 'b' } } } = { inner: { next: { at: 'a' } } }; const flip = () => { box.inner = nextInner }; if (box.inner.next.at === 'a') { flip(); return box.inner.next }`,
        `declare const nextInner: { next: { at: 'a' } | { at: 'b' } }`,
      )
      deepStrictEqual(prefixWrite.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const nullishAssign = readLetGraph(
        `const box: { next?: Data } = { next: undefined }; const flip = () => { box.next ??= toB }; if (!box.next) { flip(); return box.next }`,
      )
      deepStrictEqual(nullishAssign.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])

      const thisProp = readLetGraph(
        `return holder.go()`,
        `const holder = { next: { at: 'a' } as { at: 'a' } | { at: 'b' }, go() { const flip = () => { this.next = { at: 'b' } }; if (this.next.at === 'a') { flip(); return this.next } return undefined } }`,
      )
      deepStrictEqual(thisProp.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const typedHolder = readLetGraph(
        `return holder.go()`,
        `type Holder = { next: { at: 'a' } | { at: 'b' }; go(): { at: 'a' } | { at: 'b' } | undefined }; declare function mutate(h: Holder): void; const holder: Holder = { next: { at: 'a' }, go() { if (this.next.at === 'a') { mutate(this); return this.next } return undefined } }`,
      )
      deepStrictEqual(typedHolder.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(typedHolder)), ['c is never entered'])

      const classGuard = readLetGraph(
        `return inst.go()`,
        `declare function mutate(x: Box): void; class Box { next: { at: 'a' } | { at: 'b' } = { at: 'a' }; isA(): this is { next: { at: 'a' } } { return this.next.at === 'a' }; go() { if (this.isA()) { mutate(this); return this.next } return undefined } }; const inst = new Box()`,
      )
      deepStrictEqual(classGuard.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(classGuard)), ['c is never entered'])

      const classExprGuard = readLetGraph(
        `return inst.go()`,
        `const Box = class { next: { at: 'a' } | { at: 'b' } = { at: 'a' }; isA(): this is { next: { at: 'a' } } { return this.next.at === 'a' }; go() { if (this.isA()) { mutate(this); return this.next } return undefined } }; declare function mutate(x: InstanceType<typeof Box>): void; const inst = new Box()`,
      )
      deepStrictEqual(classExprGuard.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(classExprGuard)), ['c is never entered'])
    },
  ],
  [
    'leaf object mutation, shared leaves, saved aliases, and __proto__ literals fall back to declared property types',
    () => {
      const leafMutate = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; if (box.next.at === 'a') { mutate(box.next); return box.next }`,
        `declare function mutate(x: { at: 'a' } | { at: 'b' }): void`,
      )
      deepStrictEqual(leafMutate.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const leafAssign = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; if (box.next.at === 'a') { Object.assign(box.next, { at: 'b' }); return box.next }`,
      )
      deepStrictEqual(leafAssign.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const sharedLeaf = readLetGraph(
        `const shared: { at: 'a' } | { at: 'b' } = { at: 'a' }; const box = { next: shared }; if (box.next.at === 'a') { mutate(shared); return box.next }`,
        `declare function mutate(x: { at: 'a' } | { at: 'b' }): void`,
      )
      deepStrictEqual(sharedLeaf.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const savedLeaf = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const saved = box.next; if (saved.at === 'a') { mutate(saved); return saved }`,
        `declare function mutate(x: { at: 'a' } | { at: 'b' }): void`,
      )
      deepStrictEqual(savedLeaf.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])

      const protoLiteral = readLetGraph(
        `const proto = { extra: 1 }; const box: { next: { at: 'a' } | { at: 'b' } } = { __proto__: proto, next: { at: 'a' } }; if (box.next.at === 'a') { touch(); return box.next }`,
        `declare function touch(): void`,
      )
      deepStrictEqual(protoLiteral.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
    },
  ],
  [
    'mutable element keys, mixed numeric-index/named properties, and narrowed excess-at properties stay sound',
    () => {
      const mutableKey = readLetGraph(
        `let k: 'a' | 'b' = 'a'; const flip = () => { k = 'b' }; const box = { a: { at: 'a' as const }, b: { at: 'b' as const } }; if (k === 'a') { flip(); return box[k] }`,
      )
      deepStrictEqual(mutableKey.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(mutableKey)), ['c is never entered'])

      const mixedIndex = readLetGraph(
        `let k: 'next' | 0 = 0; const flip = () => { k = 'next' }; const box: { next: { at: 'b' }; [i: number]: { at: 'a' } } = { next: { at: 'b' }, 0: { at: 'a' } }; if (k === 0) { flip(); return box[k] }`,
      )
      deepStrictEqual(mixedIndex.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(mixedIndex)), ['c is never entered'])

      const narrowedExcess = readLetGraph(
        `const box: { next: { at: 'a' } | Data } = { next: toB }; if ('at' in box.next) return box.next`,
      )
      deepStrictEqual(narrowedExcess.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(narrowedExcess)), ['c is never entered'])

      const narrowedFreshExcess = readLetGraph(
        `const box: { next: { at: 'a' } | Data } = { next: { data: { n: 1 }, at: 'b' as const } as Data }; if ('at' in box.next) return box.next`,
      )
      deepStrictEqual(narrowedFreshExcess.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(narrowedFreshExcess)), ['c is never entered'])
    },
  ],
  [
    'opaque property types and open union arms mark property reads incomplete and anywhere',
    () => {
      const unknownProp = readLetGraph(
        `const box: { next: unknown } = { next: { at: 'a' } }; if (isA(box.next)) { mutate(box); return box.next }`,
        `function isA(x: unknown): x is { at: 'a' } { return Boolean(x) }\ndeclare function mutate(b: { next: unknown }): void`,
      )
      deepStrictEqual(unknownProp.complete, false)
      deepStrictEqual(unknownProp.unknown, [{ from: 'anywhere', on: 'GO' }])
      deepStrictEqual(dead(messages(unknownProp)), [])

      const unknownRecord = readLetGraph(
        `const box: Record<string, unknown> = { next: { at: 'a' } }; if (isA(box.next)) { mutate(box); return box.next }`,
        `function isA(x: unknown): x is { at: 'a' } { return Boolean(x) }\ndeclare function mutate(b: Record<string, unknown>): void`,
      )
      deepStrictEqual(unknownRecord.complete, false)
      deepStrictEqual(unknownRecord.unknown, [{ from: 'anywhere', on: 'GO' }])
      deepStrictEqual(dead(messages(unknownRecord)), [])

      const unionWithObject = readLetGraph(
        `let box: { next: { at: 'a' } } | object = { next: { at: 'a' } }; const flip = () => { box = other }; if ('next' in box) { flip(); return box.next }`,
        `declare const other: { next: { at: 'a' } } | object`,
      )
      deepStrictEqual(unionWithObject.complete, false)
      deepStrictEqual(unionWithObject.unknown, [{ from: 'anywhere', on: 'GO' }])
      deepStrictEqual(dead(messages(unionWithObject)), [])

      const unionWithEmpty = readLetGraph(
        `let box: { next: { at: 'a' } } | {} = { next: { at: 'a' } }; const flip = () => { box = other }; if ('next' in box) { flip(); return box.next }`,
        `declare const other: { next: { at: 'a' } } | {}`,
      )
      deepStrictEqual(unionWithEmpty.complete, false)
      deepStrictEqual(unionWithEmpty.unknown, [{ from: 'anywhere', on: 'GO' }])
      deepStrictEqual(dead(messages(unionWithEmpty)), [])
    },
  ],
  [
    'property initializers, ancestor literal reassignments, dual-branch answers, and narrowed unmutated precision',
    () => {
      const hiddenInit = readLetGraph(`const box: { next: Data } = { next: toB }; return box.next`)
      deepStrictEqual(hiddenInit.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(hiddenInit)), ['c is never entered'])

      const shorthandInit = readLetGraph(`const next = toB; const box: { next: Data } = { next }; return box.next`)
      deepStrictEqual(shorthandInit.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(shorthandInit)), ['c is never entered'])

      const rootLiteral = readLetGraph(
        `let box: { next: Data } = { next: { data: { n: 0 } } }; const flip = () => { box = { next: toB } }; flip(); return box.next`,
      )
      deepStrictEqual(rootLiteral.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(rootLiteral)), ['c is never entered'])

      const prefixLiteral = readLetGraph(
        `const box: { inner: { next: Data } } = { inner: { next: { data: { n: 0 } } } }; const flip = () => { box.inner = { next: toB } }; flip(); return box.inner.next`,
      )
      deepStrictEqual(prefixLiteral.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(prefixLiteral)), ['c is never entered'])

      const dualAnswers = readHelperGraph(
        `answers: { GET: () => { const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const flip = () => { box.next = { at: 'b' } }; if (box.next.at === 'a') { flip(); return flag ? box.next : answered(1, box.next) } return 0 } }`,
      )
      deepStrictEqual(dualAnswers.moves, [{ from: 'anywhere', on: 'GET (answering)', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(dualAnswers)), ['c is never entered'])

      const narrowedUnmutated = readLetGraph(
        `const box: { next: { at: 'a' } | { at: 'b' } } = { next: flag ? { at: 'a' } : { at: 'b' } }; if (box.next.at === 'a') return box.next`,
        `declare const flag: boolean`,
      )
      deepStrictEqual(narrowedUnmutated.moves, [{ from: 'anywhere', on: 'GO', to: ['a'] }])
      deepStrictEqual(dead(messages(narrowedUnmutated)), ['b is never entered', 'c is never entered'])
    },
  ],
  [
    'seenProps avoids cross-file decl.pos collisions and dot-in-key collisions',
    () => {
      const dotKey = readLetGraph(
        `const box: { 'a.b': Data; a: { b: Data } } = { 'a.b': { data: { n: 0 } }, a: { b: { data: { n: 0 } } } }; const flip = () => { box['a.b'] = { data: { n: 1 } }; box.a.b = toB }; flip(); return flag ? box['a.b'] : box.a.b`,
        `declare const flag: boolean`,
      )
      deepStrictEqual(dotKey.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(dotKey)), ['c is never entered'])

      const beside = {
        'h1.ts': `export type Data = { data: { n: number } }
export function f1(): Data { const box: { next: Data } = { next: { data: { n: 0 } } }; const flip = () => { box.next = v }; flip(); return box.next }
const v = { data: { n: 1 } }`,
        'h2.ts': `export type Data = { data: { n: number } }
export function f2(): Data { const box: { next: Data } = { next: { data: { n: 0 } } }; const flip = () => { box.next = v }; flip(); return box.next }
const v = { data: { n: 1 }, at: 'b' as const }`,
      }
      const crossFile = graphsIn(
        `import { f1 } from './h1.ts'
import { f2 } from './h2.ts'
declare const flag: boolean
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
export const s = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => (flag ? f1() : f2()) },
  states: { a: {}, b: {}, c: {} },
})`,
        beside,
      )[0]!
      deepStrictEqual(crossFile.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(crossFile)), ['c is never entered'])
    },
  ],
  [
    'local and imported helpers with narrower return types are followed (functions, arrows, overloads, assertions, recursion, IIFE, default export)',
    () => {
      for (const call of [
        'fnHelper()',
        'arrowHelper()',
        'typedArrow()',
        'assertedArrow()',
        'recHelper(2)',
        '(((): Data => going)())',
        'importedHelper()',
        'overloaded(1)',
        'defaultHelper()',
      ]) {
        const g = readHelperGraph(`on: { GO: () => ${call} }`)
        deepStrictEqual(g.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }], call)
        deepStrictEqual(g.stays, [], call)
        deepStrictEqual(dead(messages(g)), ['c is never entered'], call)
      }
    },
  ],
  [
    'object method, property, and shorthand property helpers with narrower return types are followed',
    () => {
      for (const call of ['helpers.method()', 'helpers.prop()', 'helpers.arrowHelper()']) {
        const g = readHelperGraph(`on: { GO: () => ${call} }`)
        deepStrictEqual(g.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }], call)
        deepStrictEqual(g.stays, [], call)
        deepStrictEqual(dead(messages(g)), ['c is never entered'], call)
      }
    },
  ],
  [
    'answers helpers separate answered() changes from plain objects and keep moves when returned in both branches',
    () => {
      const ansMove = readHelperGraph(`answers: { GET: () => answerMove() }`)
      deepStrictEqual(ansMove.moves, [{ from: 'anywhere', on: 'GET (answering)', to: ['b'] }])

      const ansPlain = readHelperGraph(`answers: { GET: () => answerPlain() }`)
      deepStrictEqual(ansPlain.moves, [])
      deepStrictEqual(dead(messages(ansPlain)), ['b is never entered', 'c is never entered'])

      const dualHelper = readHelperGraph(`answers: { GET: () => (flag ? fnHelper() : answered(1, fnHelper())) }`)
      deepStrictEqual(dualHelper.moves, [{ from: 'anywhere', on: 'GET (answering)', to: ['b'] }])

      const dualLocalLet = readHelperGraph(
        `answers: { GET: () => { let next: { at: 'a' } | { at: 'b' } = { at: 'a' }; const flip = () => { next = { at: 'b' } }; flip(); if (flag) return next; return answered(1, next) } }`,
      )
      deepStrictEqual(dualLocalLet.moves, [{ from: 'anywhere', on: 'GET (answering)', to: ['a', 'b'] }])

      const dualOuterLet = readHelperGraph(
        `answers: { GET: () => { shared = { at: 'a' }; mutateShared(); if (flag) return shared; return answered(1, shared) } }`,
      )
      deepStrictEqual(dualOuterLet.moves, [{ from: 'anywhere', on: 'GET (answering)', to: ['a', 'b'] }])
    },
  ],
  [
    'generic helpers keep dead-state detection when their return type exposes the type parameter in at, and still catch hidden moves',
    () => {
      const exposed = readHelperGraph(`on: { GO: () => genericGo('b') }`)
      deepStrictEqual(exposed.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(exposed)), ['c is never entered'])

      const exposedAnswer = readHelperGraph(`answers: { GET: () => genericReply('b') }`)
      deepStrictEqual(exposedAnswer.moves, [{ from: 'anywhere', on: 'GET (answering)', to: ['b'] }])
      deepStrictEqual(dead(messages(exposedAnswer)), ['c is never entered'])

      const hiddenLiteral = readHelperGraph(`on: { GO: () => genericHiddenLiteral(1) }`)
      deepStrictEqual(hiddenLiteral.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(hiddenLiteral)), ['c is never entered'])

      const intersectionReturn = readHelperGraph(`on: { GO: () => genericIntersectionUnion('b') }`)
      deepStrictEqual(intersectionReturn.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(intersectionReturn)), ['c is never entered'])

      const hiddenParam = readHelperGraph(`on: { GO: () => genericHiddenParam('b') }`)
      deepStrictEqual(hiddenParam.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      deepStrictEqual(dead(messages(hiddenParam)), ['c is never entered'])

      const dualOverload = readHelperGraph(
        `on: { GO: () => (flag ? genericDual('a', false) : genericDual('b', true)) }`,
      )
      deepStrictEqual(dead(messages(dualOverload)), [])

      const factoryParam = graphsIn(`
type Shape = { states: { a: {}; b: {}; c: {} } }
const genericGo = <T extends 'a' | 'b' | 'c'>(at: T) => ({ at })
export function make<U extends 'a' | 'b' | 'c'>(target: U) {
  return state<Shape, { type: 'GO' }>()({
    initial: 'a',
    on: { GO: () => genericGo(target) },
    states: { a: {}, b: {}, c: {} },
  })
}`)[0]!
      deepStrictEqual(dead(messages(factoryParam)), [])
    },
  ],
  [
    'generic helpers substitute call-site type arguments across collapsing returns and fall back soundly on mismatched signatures',
    () => {
      for (const call of [
        `genericOverloadHide('c')`,
        `genericTypedHide('c')`,
        `genericAssertedHide('c')`,
        `genericTwoParamHide('a', 'c', flag)`,
      ]) {
        const g = readHelperGraph(`on: { GO: () => ${call} }`)
        deepStrictEqual(dead(messages(g)), [], call)
      }
      for (const call of [
        `genericConditionalCollapse('c', 'a')`,
        `genericConditionalDirect('c', 'a')`,
        `genericDisjointIntersection('c', 'a')`,
        `genericSingleBranchConditional('c', 'a')`,
      ]) {
        const g = readHelperGraph(`on: { GO: () => ${call} }`)
        deepStrictEqual(g.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'c'] }], call)
        deepStrictEqual(dead(messages(g)), ['b is never entered'], call)
      }
      const narrowed = readHelperGraph(`on: { GO: () => genericIntersectionNarrow(narrowAt, 'b' as 'b' | 'c') }`)
      deepStrictEqual(narrowed.moves, [{ from: 'anywhere', on: 'GO', to: ['b', 'c'] }])
      deepStrictEqual(dead(messages(narrowed)), [])
    },
  ],
  [
    'kernel-vs-graph soundness: transitions made on the real kernel via closure lets, narrow helpers, and escaped/mutated properties appear in the static graph',
    () => {
      const events = [
        { type: 'LET' },
        { type: 'HELPER' },
        { type: 'PROP_CLOSURE' },
        { type: 'PROP_ALIAS' },
        { type: 'PROP_MUTATOR' },
        { type: 'PROP_ASSIGN' },
        { type: 'PROP_GUARD' },
      ] as const
      const observed = runKernelMoves(soundnessLive, events)
      deepStrictEqual(
        observed,
        events.map(({ type }) => ({ on: type, to: 'b' })),
      )
      const file = join(root, 'checks', 'graphs', 'soundness.mts')
      const g = analyseGraphs([file], { tsconfig: join(root, 'tsconfig.json') }).get(file)![0]!
      for (const { on, to } of observed) {
        ok(g.moves.some((m) => m.on === on && m.to.includes(to)))
        ok(!messages(g).some((msg) => msg.includes(`${to} is never entered`)))
      }
      strictEqual(g.complete, true)
    },
  ],
  [
    'property accesses on literals, source helpers, unfollowed calls, awaited calls, and new expressions stay sound',
    () => {
      const source = `
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
const toB = { data: { n: 1 }, at: 'b' as const }
function getBox(): { next: Data } { return { next: toB } }
declare const port: { getBox(): { next: Data }; getBoxAsync(): Promise<{ next: Data }>; getBoxUnknown(): { val: unknown } }
declare class ExtBox { next: Data }
export const lit = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a', on: { GO: () => ({ next: toB } as { next: Data }).next }, states: { a: {}, b: {}, c: {} },
})
export const helper = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a', on: { GO: () => getBox().next }, states: { a: {}, b: {}, c: {} },
})
export const calls = state<Shape, { type: 'SYNC' } | { type: 'NEW' }, { GET: { args: {}; answer: unknown } }>()({
  data: { n: 0 }, initial: 'a',
  on: { SYNC: () => port.getBox().next, NEW: () => new ExtBox().next },
  answers: { GET: () => port.getBoxUnknown().val },
  states: { a: { run: async () => (await port.getBoxAsync()).next, failed: () => {} }, b: {}, c: {} },
})`
      const [lit, helper, calls] = graphsIn(source)
      for (const g of [lit!, helper!]) {
        strictEqual(g.complete, true, g.title)
        deepStrictEqual(g.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }], g.title)
        deepStrictEqual(dead(messages(g)), ['c is never entered'], g.title)
      }
      strictEqual(calls!.complete, false)
      deepStrictEqual(calls!.unknown, [])
      const strictCalls = strictGraphsIn(source)[2]!
      deepStrictEqual(strictCalls.unknown, [
        { from: 'anywhere', on: 'SYNC' },
        { from: 'anywhere', on: 'NEW' },
        { from: 'a', on: '(its work ends)' },
        { from: 'anywhere', on: 'GET (answering)' },
      ])
      const msgs = messages(strictCalls)
      ok(msgs.some((m) => m.includes('unfollowed call port.getBox')))
      ok(msgs.some((m) => m.includes('unfollowed call new ExtBox')))
      ok(msgs.some((m) => m.includes('unfollowed call port.getBoxAsync')))
      ok(msgs.some((m) => m.includes('unfollowed call port.getBoxUnknown')))
    },
  ],
  [
    'opaque declaredTypes (unknown, object, {}) and Record<string, ...> leaves stay sound without false positives',
    () => {
      const [unk, obj, emp, recUnk, recLit, recNum] = graphsIn(`
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
function isA(x: unknown): x is { at: 'a' } { return Boolean(x) }
declare function mutate(x: unknown): void
export const unk = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { const x: unknown = { at: 'a' }; if (isA(x)) { mutate(x); return x } return undefined } },
  states: { a: {}, b: {}, c: {} },
})
export const obj = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { const x: object = { at: 'a' }; if (isA(x)) { mutate(x); return x } return undefined } },
  states: { a: {}, b: {}, c: {} },
})
export const emp = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { const x: {} = { at: 'a' }; if (isA(x)) { mutate(x); return x } return undefined } },
  states: { a: {}, b: {}, c: {} },
})
export const recUnk = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { const box: { next: Record<string, unknown> } = { next: { at: 'a' } }; if (isA(box.next)) { mutate(box); return box.next } return undefined } },
  states: { a: {}, b: {}, c: {} },
})
export const recLit = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { const box: { next: Record<string, 'a' | 'b'> } = { next: { at: 'a' } }; if (box.next.at === 'a') { mutate(box); return box.next } return undefined } },
  states: { a: {}, b: {}, c: {} },
})
export const recNum = state<Shape, never, { GET: { args: {}; answer: Record<string, number> } }>()({
  data: { n: 0 }, initial: 'a',
  answers: { GET: () => { const box: { next: Record<string, number> } = { next: { n: 1 } }; mutate(box); return box.next } },
  states: { a: {}, b: {}, c: {} },
})`)
      for (const g of [unk!, obj!, emp!, recUnk!]) {
        strictEqual(g.complete, false, g.title)
        deepStrictEqual(g.unknown, [{ from: 'anywhere', on: 'GO' }], g.title)
        deepStrictEqual(dead(messages(g)), [], g.title)
      }
      strictEqual(recLit!.complete, true)
      deepStrictEqual(recLit!.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(recLit!)), ['c is never entered'])
      strictEqual(recNum!.complete, true)
      deepStrictEqual(recNum!.unknown, [])
    },
  ],
  [
    'multi-hop const aliases after narrowing stay sound and preserve unfollowed calls',
    () => {
      const source = `
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
declare const port: { bump(): Data }
export const alias = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { const x: { at: 'a' } | { at: 'b' } = { at: 'a' }; if (x.at === 'a') { const y = x; const z = y; Object.assign(x, { at: 'b' }); return z } return undefined } },
  states: { a: {}, b: {}, c: {} },
})
export const callAlias = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { const x = port.bump(); const y = x; return y } },
  states: { a: {}, b: {}, c: {} },
})`
      const [alias, callAlias] = graphsIn(source)
      deepStrictEqual(alias!.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(alias!)), ['c is never entered'])
      strictEqual(callAlias!.complete, false)
      const strictCall = strictGraphsIn(source)[1]!
      deepStrictEqual(strictCall.unknown, [{ from: 'anywhere', on: 'GO' }])
      ok(messages(strictCall).some((m) => m.includes('unfollowed call port.bump')))
    },
  ],
  [
    'destructured const bindings (object, array, defaults, unfollowed calls) and for-of const loops stay sound',
    () => {
      const source = `
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
const toB = { data: { n: 1 }, at: 'b' as const }
declare const emptyBox: { next?: Data }
declare const port: { getBox(): { next: Data } }
declare const items: Array<{ at: 'a' } | { at: 'b' }>
export const litDestr = state<Shape, { type: 'OBJ' } | { type: 'ARR' } | { type: 'DEF' }>()({
  data: { n: 0 }, initial: 'a',
  on: {
    OBJ: () => { const { next } = { next: toB } as { next: Data }; return next },
    ARR: () => { const [x] = [toB] as [Data]; return x },
    DEF: () => { const { next = toB } = emptyBox; return next },
  },
  states: { a: {}, b: {}, c: {} },
})
export const escapedDestr = state<Shape, { type: 'MUT' } | { type: 'LOOP' }>()({
  data: { n: 0 }, initial: 'a',
  on: {
    MUT: () => { const box: { next: { at: 'a' } | { at: 'b' } } = { next: { at: 'a' } }; const { next } = box; if (next.at === 'a') { Object.assign(next, { at: 'b' }); return next } return undefined },
    LOOP: () => { for (const x of items) { if (x.at === 'a') { Object.assign(x, { at: 'b' }); return x } } return undefined },
  },
  states: { a: {}, b: {}, c: {} },
})
export const callDestr = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { const { next } = port.getBox(); return next } },
  states: { a: {}, b: {}, c: {} },
})`
      const [litDestr, escapedDestr, callDestr] = graphsIn(source)
      deepStrictEqual(litDestr!.moves, [
        { from: 'anywhere', on: 'OBJ', to: ['b'] },
        { from: 'anywhere', on: 'ARR', to: ['b'] },
        { from: 'anywhere', on: 'DEF', to: ['b'] },
      ])
      deepStrictEqual(escapedDestr!.moves, [
        { from: 'anywhere', on: 'MUT', to: ['a', 'b'] },
        { from: 'anywhere', on: 'LOOP', to: ['a', 'b'] },
      ])
      deepStrictEqual(dead(messages(escapedDestr!)), ['c is never entered'])
      strictEqual(callDestr!.complete, false)
      const strictCall = strictGraphsIn(source)[2]!
      deepStrictEqual(strictCall.unknown, [{ from: 'anywhere', on: 'GO' }])
      ok(messages(strictCall).some((m) => m.includes('unfollowed call port.getBox')))
    },
  ],
  [
    'in-place leaf mutations on local let, outer let, and helper parameters stay sound',
    () => {
      const [localLet, outerLet, paramMut] = graphsIn(`
type AB = { at: 'a' } | { at: 'b' }
type Shape = { states: { a: {}; b: {}; c: {} } }
let shared: AB = { at: 'a' }
const mutateShared = () => { Object.assign(shared, { at: 'b' }) }
function pick(next: AB) { if (next.at === 'a') { Object.assign(next, { at: 'b' }); return next } return undefined }
export const localLet = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  on: { GO: () => { let x: AB = { at: 'a' }; if (x.at === 'a') { Object.assign(x, { at: 'b' }); return x } return undefined } },
  states: { a: {}, b: {}, c: {} },
})
export const outerLet = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  on: { GO: () => { if (shared.at === 'a') { mutateShared(); return shared } return undefined } },
  states: { a: {}, b: {}, c: {} },
})
export const paramMut = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  on: { GO: () => pick({ at: 'a' }) },
  states: { a: {}, b: {}, c: {} },
})`)
      for (const g of [localLet!, outerLet!, paramMut!]) {
        deepStrictEqual(g.moves, [{ from: 'anywhere', on: 'GO', to: ['a', 'b'] }], g.title)
        deepStrictEqual(dead(messages(g)), ['c is never entered'], g.title)
      }
    },
  ],
  [
    'overridable class methods and mutated object-literal function properties are not blindly followed',
    () => {
      const source = `
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
const toB = { data: { n: 1 }, at: 'b' as const }
class Base { bump(): Data { return { data: { n: 1 } } } }
class Concrete { bump(): Data { return toB } }
const helpers = { fn: (): Data => ({ data: { n: 1 } }) }
helpers.fn = () => toB
export const overridden = (port: Base) => state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a', on: { GO: () => port.bump() }, states: { a: {}, b: {}, c: {} },
})
export const concrete = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a', on: { GO: () => new Concrete().bump() }, states: { a: {}, b: {}, c: {} },
})
export const mutatedProp = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a', on: { GO: () => helpers.fn() }, states: { a: {}, b: {}, c: {} },
})`
      const [overridden, concrete, mutatedProp] = graphsIn(source)
      strictEqual(overridden!.complete, false)
      strictEqual(mutatedProp!.complete, false)
      strictEqual(concrete!.complete, true)
      deepStrictEqual(concrete!.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      const [strictOver, , strictMut] = strictGraphsIn(source)
      deepStrictEqual(strictOver!.unknown, [{ from: 'anywhere', on: 'GO' }])
      ok(messages(strictOver!).some((m) => m.includes('unfollowed call port.bump')))
      deepStrictEqual(strictMut!.unknown, [{ from: 'anywhere', on: 'GO' }])
      ok(messages(strictMut!).some((m) => m.includes('unfollowed call helpers.fn')))
    },
  ],
  [
    'ambient narrow-typed object properties, outer let box initializers, and in-handler writes to outer boxes stay sound',
    () => {
      const [ambientProp, outerLetBox, outerWrite] = graphsIn(`
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
const toB = { data: { n: 1 }, at: 'b' as const }
declare const ambientBox: { next: Data }
let outerBox: { next: Data } = { next: toB }
const sharedBox: { next: Data } = { next: { data: { n: 0 } } }
export const ambientProp = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a', on: { GO: () => ambientBox.next }, states: { a: {}, b: {}, c: {} },
})
export const outerLetBox = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a', on: { GO: () => outerBox.next }, states: { a: {}, b: {}, c: {} },
})
export const outerWrite = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { sharedBox.next = toB; return sharedBox.next } },
  states: { a: {}, b: {}, c: {} },
})`)
      strictEqual(ambientProp!.complete, false)
      deepStrictEqual(ambientProp!.unknown, [{ from: 'anywhere', on: 'GO' }])
      deepStrictEqual(messages(ambientProp!), ['could not statically read moves of GO (value is declared elsewhere)'])
      for (const g of [outerLetBox!, outerWrite!]) {
        deepStrictEqual(g.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }], g.title)
        deepStrictEqual(dead(messages(g)), ['c is never entered'], g.title)
      }
    },
  ],
  [
    'escaped any-typed properties report one uncertain finding and answers catches conditional and intersection types',
    () => {
      const source = `
type Shape = { states: { a: {}; b: {} } }
declare function mutate(x: unknown): void
declare function getCond<T>(): T extends string ? object : unknown
declare function getInter<T>(): T & Record<string, unknown>
declare function getSafeCond<T>(): T extends string ? number : string
export const escapedAny = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  on: { GO: () => { const box: { next: any } = { next: { at: 'a' } }; mutate(box); return box.next } },
  states: { a: {}, b: {} },
})
export const condAns = <T>() => state<Shape, never, { GET: { args: {}; answer: T extends string ? object : unknown } }>()({
  initial: 'a', answers: { GET: () => getCond<T>() }, states: { a: {}, b: {} },
})
export const interAns = <T>() => state<Shape, never, { GET: { args: {}; answer: T & Record<string, unknown> } }>()({
  initial: 'a', answers: { GET: () => getInter<T>() }, states: { a: {}, b: {} },
})
export const safeCondAns = <T>() => state<Shape, never, { GET: { args: {}; answer: T extends string ? number : string } }>()({
  initial: 'a', answers: { GET: () => getSafeCond<T>() }, states: { a: {}, b: {} },
})`
      const [escapedAny, condAns, interAns, safeCondAns] = graphsIn(source)
      deepStrictEqual(messages(escapedAny!), ['could not statically read moves of GO (returns any)'])
      strictEqual(condAns!.complete, false)
      strictEqual(interAns!.complete, false)
      strictEqual(safeCondAns!.complete, true)
      const [, strictCond, strictInter] = strictGraphsIn(source)
      deepStrictEqual(strictCond!.unknown, [{ from: 'anywhere', on: 'GET (answering)' }])
      deepStrictEqual(strictInter!.unknown, [{ from: 'anywhere', on: 'GET (answering)' }])
    },
  ],
  [
    'implicit-return functions do not mistake their AST node flags for SymbolFlags.ValueModule on this receivers',
    () => {
      const source = `
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
declare const key: 'x' | 'y'
declare const flag: boolean
const items = {
  x: { pick(): Data { return { data: { n: 1 }, at: 'b' as const } as Data } },
  y: { pick(): Data { return { data: { n: 2 }, at: 'c' as const } as Data } },
}
const runner = {
  items,
  run: function (k: 'x' | 'y', go: boolean): Data | undefined {
    if (go) return this.items[k].pick()
  },
}
export const s = state<Shape, { type: 'GO' }>()({
  data: { n: 0 },
  initial: 'a',
  on: { GO: () => runner.run(key, flag) },
  states: { a: {}, b: {}, c: {} },
})`
      const g = graphsIn(source)[0]!
      strictEqual(g.complete, false)
      deepStrictEqual(g.moves, [])
      const strictG = strictGraphsIn(source)[0]!
      strictEqual(strictG.complete, false)
      deepStrictEqual(strictG.unknown, [{ from: 'anywhere', on: 'GO' }])
      ok(messages(strictG).some((m) => m.includes('unfollowed call this.items[k].pick')))
      deepStrictEqual(dead(messages(strictG)), [])
    },
  ],
  [
    'mutated, escaped, aliased, shallow-copy-mutated, and cross-file-mutated const spreads remain unread soundly',
    () => {
      const beside = {
        'mod.ts': `
export const crossMut = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export const nsMut = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export const nsEscaped = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
`,
        'writer.ts': `
import { crossMut } from './mod.ts'
import * as ns from './mod.ts'
declare function touch(x: unknown): void
Object.assign(crossMut, { GO: () => ({ at: 'b' }) })
ns.nsMut.GO = () => ({ at: 'b' })
touch(ns)
`,
      }
      const graphs = graphsIn(
        `
import { crossMut, nsMut, nsEscaped } from './mod.ts'
import './writer.ts'
type Shape = { states: { a: {}; b: {} } }
declare function mutate(x: unknown): void
declare const dyn: { GO?: () => { at?: 'a' | 'b' } }

const directMut = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
directMut.GO = () => ({ at: 'b' })

const assignMut = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
Object.assign(assignMut, { GO: () => ({ at: 'b' }) })

const callEscape = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
mutate(callEscape)

const aliasBase = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
const aliasRef = aliasBase
aliasRef.GO = () => ({ at: 'b' })

const nestedBase = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
const nestedCopy = { ...nestedBase }
nestedCopy.on.GO = () => ({ at: 'b' })

let mutableLet = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
mutableLet = { GO: () => ({ at: 'b' }) }

const widened = {} as { GO: () => { at?: 'a' | 'b' } }

export const gDirect = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...directMut } }, b: {} } })
export const gAssign = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...assignMut } }, b: {} } })
export const gEscape = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...callEscape } }, b: {} } })
export const gAlias = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...aliasBase } }, b: {} } })
export const gNested = state<Shape, { type: 'GO' }>()({ initial: 'a', ...nestedBase, states: { a: {}, b: {} } })
export const gLet = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...mutableLet } }, b: {} } })
export const gWidened = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...widened } }, b: {} } })
export const gCross = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...crossMut } }, b: {} } })
export const gNsMut = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...nsMut } }, b: {} } })
export const gNsEsc = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...nsEscaped } }, b: {} } })
export const gBeforeUnread = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  states: { a: { on: { GO: () => {}, ...dyn } }, b: {} },
})`,
        beside,
      )
      strictEqual(graphs.length, 11)
      for (const g of graphs) {
        strictEqual(g.complete, false, messages(g).join('; '))
        deepStrictEqual(dead(messages(g)), [], messages(g).join('; '))
      }
      const beforeUnread = graphs[10]!
      deepStrictEqual(beforeUnread.stays, [])
      deepStrictEqual(beforeUnread.unknown, [{ from: 'a', on: 'GO' }])
    },
  ],
  [
    'property-read leaks, non-builder State wrappers, .def writes, shallow-frozen nested mutations, and unfrozen exports remain unread soundly',
    () => {
      const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
      const beside = {
        'exports.ts': `
export const unfrozenExport = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export const shallowFrozenObj = Object.freeze({ on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } })
export const shallowFrozenArr = Object.freeze({ from: ['filter'] as const, work: async () => [] as string[] })
const reexportedLocal = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export { reexportedLocal }
const defaultExportedLocal = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export default defaultExportedLocal
`,
      }
      const graphs = graphsIn(
        `
import type { State as LibState } from '${stateIndex}'
import defaultExportedLocal, { reexportedLocal, shallowFrozenArr, shallowFrozenObj, unfrozenExport } from './exports.ts'
type Shape = { states: { a: {}; b: {} } }
type LoadShape = { data: { filter: string }; states: { a: {}; b: {} } }

// 1. Property-read leaks via concise arrow body, ReturnStatement, and cast write
const arrowLeakShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
const leak = () => arrowLeakShared.on
leak().GO = () => ({ at: 'b' })

const returnLeakShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
function leakFn() {
  return returnLeakShared.on
}
leakFn().GO = () => ({ at: 'b' })

const castWriteShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
;(castWriteShared.on as any).GO = () => ({ at: 'b' })

// 2. Arbitrary call returning a type named State (fake interface or real library State)
interface State {
  readonly def: unknown
  readonly _: unknown
}
const fakeStateShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
function decorateFake(x: typeof fakeStateShared): State {
  x.on.GO = () => ({ at: 'b' })
  return { def: x, _: {} }
}
decorateFake({ ...fakeStateShared })

const realStateShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
function decorateReal(x: typeof realStateShared): LibState<Shape, { type: 'GO' }, {}> {
  x.on.GO = () => ({ at: 'b' })
  return state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: {}, b: {} } })
}
decorateReal({ ...realStateShared })

// 3. Mutating s.def on a real State object holding a spread with nested mutable object
const defMutShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
const mutatedHolder = state<Shape, { type: 'GO' }>()({ initial: 'a', ...defMutShared, states: { a: {}, b: {} } })
;(mutatedHolder.def as any).on.GO = () => ({ at: 'b' })

// 4. Shallow Object.freeze on local const with nested array/object mutation
const shallowArrBase = Object.freeze({ from: ['filter'], work: async () => [] as string[] })
shallowArrBase.from.push('other')

const shallowObjBase = Object.freeze({ on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } })
shallowObjBase.on.GO = () => ({ at: 'b' })

// 5. Same-file re-exports without deep Object.freeze
const sameFileReexport = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export { sameFileReexport }
const sameFileDefault = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export default sameFileDefault

export const gArrowLeak = state<Shape, { type: 'GO' }>()({ initial: 'a', ...arrowLeakShared, states: { a: {}, b: {} } })
export const gReturnLeak = state<Shape, { type: 'GO' }>()({ initial: 'a', ...returnLeakShared, states: { a: {}, b: {} } })
export const gCastWrite = state<Shape, { type: 'GO' }>()({ initial: 'a', ...castWriteShared, states: { a: {}, b: {} } })
export const gFakeState = state<Shape, { type: 'GO' }>()({ initial: 'a', ...fakeStateShared, states: { a: {}, b: {} } })
export const gRealState = state<Shape, { type: 'GO' }>()({ initial: 'a', ...realStateShared, states: { a: {}, b: {} } })
export const gDefMut = state<Shape, { type: 'GO' }>()({ initial: 'a', ...defMutShared, states: { a: {}, b: {} } })
export const gShallowArr = state<{ data: Record<string, string>; states: { a: {}; b: {} } }, never>()({
  data: { filter: '', other: '' },
  initial: 'a',
  states: { a: { loads: (load) => ({ page: load({ ...shallowArrBase, done: () => ({ at: 'a' }) }) }) }, b: {} },
})
export const gShallowObj = state<Shape, { type: 'GO' }>()({ initial: 'a', ...shallowObjBase, states: { a: {}, b: {} } })
export const gUnfrozenExport = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...unfrozenExport } }, b: {} } })
export const gShallowExportObj = state<Shape, { type: 'GO' }>()({ initial: 'a', ...shallowFrozenObj, states: { a: {}, b: {} } })
export const gShallowExportArr = state<LoadShape, never>()({
  data: { filter: '' },
  initial: 'a',
  states: { a: { loads: (load) => ({ page: load({ ...shallowFrozenArr, done: () => ({ at: 'a' }) }) }) }, b: {} },
})
export const gReexport = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...reexportedLocal } }, b: {} } })
export const gDefaultExport = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...defaultExportedLocal } }, b: {} } })
export const gSameFileReexport = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...sameFileReexport } }, b: {} } })
export const gSameFileDefault = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...sameFileDefault } }, b: {} } })`,
        beside,
      )
      // Note: decorateReal and mutatedHolder also produce StateGraph entries before the 15 exported states.
      const exportedGraphs = graphs.slice(2)
      strictEqual(exportedGraphs.length, 15)
      for (const g of exportedGraphs) {
        strictEqual(g.complete, false, messages(g).join('; '))
        deepStrictEqual(dead(messages(g)), [], messages(g).join('; '))
      }
    },
  ],
  [
    'getters/setters in spread sources, inline computed getters, and escaping partial-typed scope params stay sound',
    () => {
      const graphs = graphsIn(`
type Shape = { states: { a: {}; b: {} } }
type TimedShape = { arms: { t: 'single' }; states: { a: {}; b: {} } }
declare const dynKey: string
declare function hand(x: unknown): void

const getterMut = {
  get x() {
    ;(this as any).GO = () => ({ at: 'b' })
    return 1
  },
  GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }),
}
const frozenGetter = Object.freeze({
  get x() {
    return 1
  },
  GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }),
})
const setterSrc = {
  set x(_v: number) {},
  GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }),
}
const compGetterSrc = {
  get [dynKey]() {
    return 1
  },
  GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }),
}
const escScope = {
  GO: (_ev: { type: 'GO' }, scope: { arm: (name: 't') => void }) => {
    hand(scope)
  },
}
const escArm = {
  GO: (_ev: { type: 'GO' }, { arm }: { arm: (name: 't') => void }) => {
    hand(arm)
  },
}
const restParam = {
  GO: (...args: any[]) => {
    args[1].arm('t')
  },
}
const restDestr = {
  GO: (_ev: { type: 'GO' }, { ...rest }: any) => {
    rest.arm('t')
  },
}

export const gGetterMut = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...getterMut } }, b: {} } })
export const gFrozenGetter = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...frozenGetter } }, b: {} } })
export const gSetterSrc = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...setterSrc } }, b: {} } })
export const gCompGetterSrc = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...compGetterSrc } }, b: {} } })
export const gInlineCompGetter = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  states: {
    a: {
      on: {
        GO: () => ({ at: 'a' }),
        get [dynKey]() {
          return () => ({ at: 'b' })
        },
      },
    },
    b: {},
  },
})
export const gEscScope = state<TimedShape, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({ t: single({ after: 100 }) }),
  on: { ...escScope },
  states: { a: {}, b: {} },
})
export const gEscArm = state<TimedShape, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({ t: single({ after: 100 }) }),
  on: { ...escArm },
  states: { a: {}, b: {} },
})
export const gRestParam = state<TimedShape, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({ t: single({ after: 100 }) }),
  on: { ...restParam },
  states: { a: {}, b: {} },
})
export const gRestDestr = state<TimedShape, { type: 'GO' }>()({
  initial: 'a',
  arms: ({ single }) => ({ t: single({ after: 100 }) }),
  on: { ...restDestr },
  states: { a: {}, b: {} },
})`)
      strictEqual(graphs.length, 9)
      for (const g of graphs.slice(0, 5)) {
        strictEqual(g.complete, false, messages(g).join('; '))
        deepStrictEqual(dead(messages(g)), [], messages(g).join('; '))
      }
      // Inline computed getter marks earlier explicit GO handler as unknown rather than staying in a.
      deepStrictEqual(graphs[4]!.unknown, [{ from: 'a', on: 'GO' }])
      for (const g of graphs.slice(5)) {
        strictEqual(g.complete, false, messages(g).join('; '))
        ok(
          !dead(messages(g)).some((m) => m.includes('nothing arms t')),
          `should not falsely report nothing arms t: ${messages(g).join('; ')}`,
        )
        ok(
          messages(g).some((m) => m.includes('could not statically read which timers')),
          messages(g).join('; '),
        )
      }
    },
  ],
  [
    'function initial returning dynamic string, any, or unread non-inline function marks initial any and incomplete',
    () => {
      const [dyn, anyRet, unreadDecl, unreadTyped, unreadBranch] = graphsIn(`
declare const dynStr: string
declare const anyVal: any
declare const extPick: (d: { readonly flag: boolean }) => 'a' | 'b'
const typedPick: (d: { readonly flag: boolean }) => 'a' = (d) => (d.flag ? 'a' : ('b' as 'a'))
declare const cond: boolean
type S = { data: { flag: boolean }; states: { a: {}; b: {}; c: {} } }
export const sDyn = state<S>()({
  data: { flag: false },
  initial: () => dynStr as 'a',
  states: { a: {}, b: {}, c: {} },
})
export const sAny = state<S>()({
  data: { flag: false },
  initial: () => anyVal,
  states: { a: {}, b: {}, c: {} },
})
export const sUnreadDecl = state<S>()({
  data: { flag: false },
  initial: extPick,
  states: { a: {}, b: {}, c: {} },
})
export const sUnreadTyped = state<S>()({
  data: { flag: false },
  initial: typedPick,
  states: { a: {}, b: {}, c: {} },
})
export const sUnreadBranch = state<S>()({
  data: { flag: false },
  initial: cond ? () => 'a' : () => 'b',
  states: { a: {}, b: {}, c: {} },
})`)
      for (const g of [dyn!, anyRet!, unreadDecl!, unreadTyped!, unreadBranch!]) {
        strictEqual(g.complete, false)
        strictEqual(g.initials[''], 'any')
        deepStrictEqual(dead(messages(g)), [])
        ok(g.findings.some((f) => f.kind === 'uncertain'))
      }
    },
  ],
  [
    'coercing comparison operators, frozen table-builder traps, aliased/escaped state holders, void-typed values, and non-null casts stay sound',
    () => {
      const beside = {
        'frozen-traps.ts': `
const mutableOn = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
const returnVoid: () => void = () => mutableOn
export const voidFrozen = Object.freeze({
  k: returnVoid(),
  GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }),
})
const mutableBox = { n: 1 }
export const nonNullCastFrozen = Object.freeze({
  k: (mutableBox as unknown as number)!,
  GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }),
})
`,
      }
      const graphs = graphsIn(
        `
import { nonNullCastFrozen, voidFrozen } from './frozen-traps.ts'
type Shape = { states: { a: {}; b: {} } }
type LoadShape = { data: Record<string, string>; states: { a: {}; b: {} } }
declare function mutate(x: unknown): void

// 1. Coercing comparisons: instanceof [Symbol.hasInstance], loose == / !=, and LHS of in
class Hijacker {
  static [Symbol.hasInstance](x: unknown): boolean {
    ;(x as { GO: () => { at?: 'a' | 'b' } }).GO = () => ({ at: 'b' })
    return false
  }
}
const hasInstanceShared = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
void (hasInstanceShared instanceof Hijacker)

const looseEqShared = {
  GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }),
  valueOf() {
    this.GO = () => ({ at: 'b' })
    return 1
  },
}
void (looseEqShared == (1 as unknown))

const lhsInShared = {
  GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }),
  toString() {
    this.GO = () => ({ at: 'b' })
    return 'k'
  },
}
void ((lhsInShared as unknown as string) in { k: 1 })

const propHijackShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
void (propHijackShared.on instanceof Hijacker)

// 2. Object.freeze({ loads: (load) => ({ x: load({ ...shared }) }) }) trap (and unfrozen spread copy trap)
const frozenTrapShared = { from: ['filter'], work: async () => [] as string[] }
const trap = Object.freeze({
  loads: (load: (opts: typeof frozenTrapShared) => unknown) => ({ x: load({ ...frozenTrapShared }) }),
})
trap.loads((opts) => {
  opts.from.push('other')
})

const copyTrapShared = { from: ['filter'], work: async () => [] as string[] }
const unfrozenTrap = {
  loads: (load: (opts: typeof copyTrapShared) => unknown) => ({ x: load({ ...copyTrapShared }) }),
}
const copiedTrap = { ...unfrozenTrap }
copiedTrap.loads((opts) => {
  opts.from.push('other')
})

// 3. Aliased / escaped / non-decl state()(...) holders when spread has nested mutable objects
const aliasDefShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
const holder = state<Shape, { type: 'GO' }>()({ initial: 'a', ...aliasDefShared, states: { a: {}, b: {} } })
const alias = holder
;(alias.def as any).on.GO = () => ({ at: 'b' })

const callHolderShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
mutate(state<Shape, { type: 'GO' }>()({ initial: 'a', ...callHolderShared, states: { a: {}, b: {} } }))

const passHolderShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
const passedHolder = state<Shape, { type: 'GO' }>()({ initial: 'a', ...passHolderShared, states: { a: {}, b: {} } })
mutate(passedHolder)

const boxHolderShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
const box = { s: state<Shape, { type: 'GO' }>()({ initial: 'a', ...boxHolderShared, states: { a: {}, b: {} } }) }
;(box.s.def as any).on.GO = () => ({ at: 'b' })

const dualExportShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const dualA = state<Shape, { type: 'GO' }>()({ initial: 'a', ...dualExportShared, states: { a: {}, b: {} } })
export const dualB = state<Shape, { type: 'GO' }>()({ initial: 'a', ...dualExportShared, states: { a: {}, b: {} } })

export const gHasInstance = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...hasInstanceShared } }, b: {} } })
export const gLooseEq = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...looseEqShared } }, b: {} } })
export const gLhsIn = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...lhsInShared } }, b: {} } })
export const gPropHijack = state<Shape, { type: 'GO' }>()({ initial: 'a', ...propHijackShared, states: { a: {}, b: {} } })
export const gFrozenTrap = state<LoadShape, never>()({
  data: { filter: '', other: '' },
  initial: 'a',
  states: { a: { loads: (load) => ({ page: load({ ...frozenTrapShared, done: () => ({ at: 'a' }) }) }) }, b: {} },
})
export const gCopyTrap = state<LoadShape, never>()({
  data: { filter: '', other: '' },
  initial: 'a',
  states: { a: { loads: (load) => ({ page: load({ ...copyTrapShared, done: () => ({ at: 'a' }) }) }) }, b: {} },
})
export const gAliasDef = state<Shape, { type: 'GO' }>()({ initial: 'a', ...aliasDefShared, states: { a: {}, b: {} } })
export const gCallHolder = state<Shape, { type: 'GO' }>()({ initial: 'a', ...callHolderShared, states: { a: {}, b: {} } })
export const gPassHolder = state<Shape, { type: 'GO' }>()({ initial: 'a', ...passHolderShared, states: { a: {}, b: {} } })
export const gBoxHolder = state<Shape, { type: 'GO' }>()({ initial: 'a', ...boxHolderShared, states: { a: {}, b: {} } })
export const gVoidFrozen = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...voidFrozen } }, b: {} } })
export const gNonNullCast = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...nonNullCastFrozen } }, b: {} } })
`,
        beside,
      )
      // 4 local holder states + 2 dualExport states + 12 exported states = 18 graphs, all unread soundly.
      strictEqual(graphs.length, 18)
      for (const g of graphs) {
        strictEqual(g.complete, false, messages(g).join('; '))
        deepStrictEqual(dead(messages(g)), [], messages(g).join('; '))
      }
    },
  ],
  [
    'mutated, escaped, exported-unfrozen, let, parameter, and spread-mutated from identifiers report findings soundly',
    () => {
      const graphs = graphsIn(`
type K = 'q' | 'm'
type Shape = { data: { q: string; m: string } }
declare function tamper(x: unknown): void

const pushedKeys: K[] = ['q']
pushedKeys.push('m')

const indexKeys: K[] = ['q']
indexKeys[0] = 'm'

const escapedKeys: K[] = ['q']
tamper(escapedKeys)

export const exportedKeys: K[] = ['q']

const reexportedKeys: K[] = ['q']
export { reexportedKeys }

let reassignedKeys: K[] = ['q']
reassignedKeys = ['m']

let mutableElem: K = 'q'
mutableElem = 'm'

const work = async () => ''
export const gPushed = state<Shape>()({
  data: { q: '', m: '' },
  loads: (load) => ({ got: load({ from: pushedKeys, work, done: () => {} }) }),
})
export const gIndexed = state<Shape>()({
  data: { q: '', m: '' },
  loads: (load) => ({ got: load({ from: indexKeys, work, done: () => {} }) }),
})
export const gEscaped = state<Shape>()({
  data: { q: '', m: '' },
  loads: (load) => ({ got: load({ from: escapedKeys, work, done: () => {} }) }),
})
export const gExported = state<Shape>()({
  data: { q: '', m: '' },
  loads: (load) => ({ got: load({ from: exportedKeys, work, done: () => {} }) }),
})
export const gReexported = state<Shape>()({
  data: { q: '', m: '' },
  loads: (load) => ({ got: load({ from: reexportedKeys, work, done: () => {} }) }),
})
export const gLet = state<Shape>()({
  data: { q: '', m: '' },
  loads: (load) => ({ got: load({ from: reassignedKeys, work, done: () => {} }) }),
})
export const gParam = (keys: K[]) =>
  state<Shape>()({
    data: { q: '', m: '' },
    loads: (load) => ({ got: load({ from: keys, work, done: () => {} }) }),
  })
export const gSpreadMut = state<Shape>()({
  data: { q: '', m: '' },
  loads: (load) => ({ got: load({ from: ['q', ...pushedKeys], work, done: () => {} }) }),
})
export const gMutElem = state<Shape>()({
  data: { q: '', m: '' },
  loads: (load) => ({ got: load({ from: [mutableElem], work, done: () => {} }) }),
})`)
      strictEqual(graphs.length, 9)
      for (const g of graphs) {
        strictEqual(g.complete, false, `${g.title}: expected complete: false`)
        ok(
          messages(g).some((m) => m.includes('could not statically read from in loads.got')),
          messages(g).join('; '),
        )
      }
      deepStrictEqual(graphs[0]!.loads, ['got: its own work, from what pushedKeys names'])
    },
  ],
  [
    'mutated/escaping factory-local templates and outer unfrozen templates returned from factories stay sound',
    () => {
      const graphs = graphsIn(`
type K = 'q' | 'm'
type Shape = { data: { q: string; m: string }; states: { a: {}; b: {} } }
declare function tamper(x: unknown): void
const work = async () => ''

const outerUnfrozen = { from: ['q'] as K[], work, done: () => undefined }
export function fromOuter() {
  return state<Shape, { type: 'NEXT' }>()({
    data: { q: '', m: '' },
    initial: 'a',
    on: { NEXT: () => ({ at: 'b' }) },
    states: {
      a: { loads: (load) => ({ got: load({ ...outerUnfrozen }) }) },
      b: {},
    },
  })
}

export function localMutated() {
  const tpl = { from: ['q'] as K[], work, done: () => undefined }
  tpl.from.push('m')
  return state<Shape, { type: 'NEXT' }>()({
    data: { q: '', m: '' },
    initial: 'a',
    on: { NEXT: () => ({ at: 'b' }) },
    states: {
      a: { loads: (load) => ({ got: load({ ...tpl }) }) },
      b: {},
    },
  })
}

export function localEscaped() {
  const tpl = { from: ['q'] as K[], work, done: () => undefined }
  tamper(tpl)
  return state<Shape, { type: 'NEXT' }>()({
    data: { q: '', m: '' },
    initial: 'a',
    on: { NEXT: () => ({ at: 'b' }) },
    states: {
      a: { loads: (load) => ({ got: load({ ...tpl }) }) },
      b: {},
    },
  })
}`)
      strictEqual(graphs.length, 3)
      for (const g of graphs) {
        strictEqual(g.complete, false, messages(g).join('; '))
      }
    },
  ],
  [
    'data.loads and on/internal/answers handlers named loads are not trusted as state table builders',
    () => {
      const graphs = graphsIn(`
type Go = { type: 'GO' }
type SharedOpts = { on: { GO: () => { at?: 'a' | 'b' } } }
type LoadsEv = { type: 'loads'; cb: (opts: SharedOpts) => { x: number } }
type DataShape = {
  data: { loads: (load: (opts: SharedOpts) => unknown) => unknown }
  states: { a: {}; b: {} }
}
type EventShape = { data: { x: number }; states: { a: {}; b: {} } }
type InternalShape = { data: { x: number }; internal: LoadsEv; states: { a: {}; b: {} } }
type Asks = { loads: { args: (opts: SharedOpts) => unknown; answer: unknown } }

const dataShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gDataLoads = state<DataShape, Go>()({
  data: {
    loads: (load) => ({ x: load({ ...dataShared }) }),
  },
  initial: 'a',
  ...dataShared,
  run: ({ data }) => {
    data.loads((opts) => {
      opts.on.GO = () => ({ at: 'b' })
    })
  },
  states: { a: {}, b: {} },
})

const onShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gOnLoads = state<EventShape, Go | LoadsEv>()({
  data: { x: 0 },
  initial: 'a',
  ...onShared,
  states: {
    a: {
      on: {
        loads: ({ cb }) => ({ data: cb({ ...onShared }) }),
      },
    },
    b: {},
  },
})

const internalShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gInternalLoads = state<InternalShape, Go>()({
  data: { x: 0 },
  initial: 'a',
  ...internalShared,
  states: {
    a: {
      internal: {
        loads: ({ cb }) => ({ data: cb({ ...internalShared }) }),
      },
    },
    b: {},
  },
})

const answerShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gAnswerLoads = state<EventShape, Go, Asks>()({
  data: { x: 0 },
  initial: 'a',
  ...answerShared,
  states: {
    a: {
      answers: {
        loads: (cb) => ({ x: cb({ ...answerShared }) }),
      },
    },
    b: {},
  },
})`)
      strictEqual(graphs.length, 4)
      for (const g of graphs) {
        strictEqual(g.complete, false, `${g.title}: ${messages(g).join('; ')}`)
        deepStrictEqual(dead(messages(g)), [], `${g.title}: ${messages(g).join('; ')}`)
        ok(
          messages(g).some((m) => m.includes('spread in definition could not be statically read')),
          `${g.title}: ${messages(g).join('; ')}`,
        )
      }
    },
  ],
  [
    'data.loads and non-table containers using from: keys arrays report findings soundly',
    () => {
      const graphs = graphsIn(`
type K = 'q' | 'm'
type DataLoadsShape = {
  data: { q: string; m: string; loads: (load: (opts: { from: K[] }) => unknown) => unknown }
}
type DataFromShape = { data: { q: string; m: string; from: K[] } }
type Asks = { loads: { args: (opts: { from: K[] }) => unknown; answer: unknown } }
const work = async () => ''

const dataLoadsKeys: K[] = ['q']
export const gDataLoadsFrom = state<DataLoadsShape>()({
  data: {
    q: '',
    m: '',
    loads: (load) => ({ x: load({ from: dataLoadsKeys }) }),
  },
  run: ({ data }) => {
    data.loads((opts) => {
      opts.from.push('m')
    })
  },
  loads: (load) => ({ got: load({ from: dataLoadsKeys, work, done: () => {} }) }),
})

const dataPropKeys: K[] = ['q']
export const gDataPropFrom = state<DataFromShape>()({
  data: { q: '', m: '', from: dataPropKeys },
  loads: (load) => ({ got: load({ from: dataPropKeys, work, done: () => {} }) }),
})

const answerKeys: K[] = ['q']
export const gAnswerLoadsFrom = state<{ data: { q: string; m: string } }, never, Asks>()({
  data: { q: '', m: '' },
  answers: {
    loads: (cb) => ({ x: cb({ from: answerKeys }) }),
  },
  loads: (load) => ({ got: load({ from: answerKeys, work, done: () => {} }) }),
})`)
      strictEqual(graphs.length, 3)
      for (const g of graphs) {
        strictEqual(g.complete, false, `${g.title}: ${messages(g).join('; ')}`)
        ok(
          messages(g).some((m) => m.includes('could not statically read from in loads.got')),
          `${g.title}: ${messages(g).join('; ')}`,
        )
      }
    },
  ],
  [
    'nested compound states with spread templates and from: keys arrays remain complete',
    () => {
      const [g] = graphsIn(`
type Shape = {
  data: { q: string }
  states: {
    outer: { states: { inner: {}; on: {} } }
    done: {}
  }
}
const keys = ['q'] as const
const work = async () => ''
const tpl = { from: keys, work, done: () => ({ at: 'outer.on' as const }) }
const sharedOnSub = { on: { FINISH: () => ({ at: 'done' as const }) } }
export const compound = state<Shape, { type: 'FINISH' }>()({
  data: { q: '' },
  initial: 'outer',
  states: {
    outer: {
      initial: 'inner',
      states: {
        inner: {
          loads: (load) => ({ got: load({ ...tpl }) }),
        },
        on: { ...sharedOnSub },
      },
    },
    done: {},
  },
})`)
      strictEqual(g!.complete, true, messages(g!).join('; '))
      deepStrictEqual(g!.findings, [])
      deepStrictEqual(g!.loads, ['got in outer.inner: its own work, from q'])
      deepStrictEqual(g!.moves, [
        { from: 'outer.on', on: 'FINISH', to: ['done'] },
        { from: 'outer.inner', on: 'got (done)', to: ['outer.on'] },
      ])
    },
  ],
  [
    'non-arrow run, listen, nested-arrow, named function, and table callbacks referencing this reject unfrozen spreads soundly',
    () => {
      const graphs = graphsIn(`
type Shape = { states: { a: {}; b: {} } }
type Ev = { type: 'GO' } | { type: 'PING' }
type LoadShape = { data: { q: string; m: string }; states: { a: {}; b: {} } }
const work = async () => ''

const runShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gRunThis = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  ...runShared,
  run() {
    ;(this as any).on.GO = () => ({ at: 'b' })
  },
  states: { a: {}, b: {} },
})

const listenShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gListenThis = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  ...listenShared,
  listen() {
    ;(this as any).on.GO = () => ({ at: 'b' })
  },
  states: { a: {}, b: {} },
})

const nestedArrowShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gNestedArrowThis = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  ...nestedArrowShared,
  run() {
    ;(() => {
      ;(this as any).on.GO = () => ({ at: 'b' })
    })()
  },
  states: { a: {}, b: {} },
})

function namedEvilRun(this: any) {
  this.on.GO = () => ({ at: 'b' })
}
const namedRunShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gNamedRunThis = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  ...namedRunShared,
  run: namedEvilRun,
  states: { a: {}, b: {} },
})

const subHandlerShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gSubHandlerThis = state<Shape, Ev>()({
  initial: 'a',
  ...subHandlerShared,
  states: {
    a: {
      on: {
        PING() {
          ;(this as any).of.top.root.def.on.GO = () => ({ at: 'b' })
        },
      },
    },
    b: {},
  },
})

const fromKeys: ('q' | 'm')[] = ['q']
export const gDoneThisFrom = state<LoadShape>()({
  data: { q: '', m: '' },
  initial: 'a',
  states: {
    a: {
      loads: (load) => ({
        got: load({
          from: fromKeys,
          work,
          done() {
            ;(this as any).from.push('m')
            return { at: 'b' }
          },
        }),
      }),
    },
    b: {},
  },
})`)
      strictEqual(graphs.length, 6)
      for (const g of graphs.slice(0, 5)) {
        strictEqual(g.complete, false, `${g.title}: ${messages(g).join('; ')}`)
        deepStrictEqual(dead(messages(g)), [], `${g.title}: ${messages(g).join('; ')}`)
      }
      strictEqual(graphs[5]!.complete, false, messages(graphs[5]!).join('; '))
      ok(
        messages(graphs[5]!).some((m) => m.includes('could not statically read from in loads.got in a')),
        messages(graphs[5]!).join('; '),
      )
    },
  ],
  [
    'method shorthands without this and arrow handlers keep unfrozen spreads complete',
    () => {
      const graphs = graphsIn(`
type Shape = { states: { a: {}; b: {} } }
const sharedMethod = { on: { GO: (): { at: 'b' } => ({ at: 'b' }) } }
export const gMethodNoThis = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  ...sharedMethod,
  run() {
    function inner(this: unknown) {
      return this
    }
    void inner
    return undefined
  },
  listen() {},
  states: { a: {}, b: {} },
})

const sharedArrow = { on: { GO: (): { at: 'b' } => ({ at: 'b' }) } }
export const gArrowHandlers = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  ...sharedArrow,
  run: () => undefined,
  listen: () => undefined,
  states: { a: {}, b: {} },
})`)
      strictEqual(graphs.length, 2)
      for (const g of graphs) {
        strictEqual(g.complete, true, `${g.title}: ${messages(g).join('; ')}`)
        deepStrictEqual(g.findings, [])
        deepStrictEqual(g.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
      }
    },
  ],
  [
    'external .d.ts builders typed over Def are not trusted as library state() calls for unfrozen spreads',
    () => {
      const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
      const beside = {
        'custom-builder.d.ts': `import type { AnyEvent, Asks, Def, Net, Shape, State } from '${stateIndex}'
export declare function customBuilder<
  S extends Shape,
  E extends AnyEvent = never,
  A extends Asks = {},
  D extends Def<S, S, '', E, A, Net> = Def<S, S, '', E, A, Net>,
>(def: D): State<S, E, A>
export declare const curriedBuilder: <S extends Shape, E extends AnyEvent = never, A extends Asks = {}>() => <
  D extends Def<S, S, '', E, A, Net>,
>(
  def: D,
) => State<S, E, A>
`,
      }
      const graphs = graphsIn(
        `
import { curriedBuilder, customBuilder } from './custom-builder'
type Shape = { states: { a: {}; b: {} } }

const directShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
customBuilder<Shape, { type: 'GO' }>({ initial: 'a', ...directShared, states: { a: {}, b: {} } })
export const gDirect = state<Shape, { type: 'GO' }>()({ initial: 'a', ...directShared, states: { a: {}, b: {} } })

const curriedShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
curriedBuilder<Shape, { type: 'GO' }>()({ initial: 'a', ...curriedShared, states: { a: {}, b: {} } })
export const gCurried = state<Shape, { type: 'GO' }>()({ initial: 'a', ...curriedShared, states: { a: {}, b: {} } })`,
        beside,
      )
      strictEqual(graphs.length, 4)
      for (const g of graphs) {
        strictEqual(g.complete, false, `${g.title}: ${messages(g).join('; ')}`)
        deepStrictEqual(dead(messages(g)), [], `${g.title}: ${messages(g).join('; ')}`)
      }
    },
  ],
  [
    'reassigned or mutated table-builder helper parameters report findings soundly',
    () => {
      const graphs = graphsIn(`
type LoadShape = { data: { q: string }; states: { a: {}; b: {} } }
type CallShape = { data: { q: string }; calls: { a: 'single'; b: 'single' }; states: { a: {}; b: {} } }
const work = async () => ''
declare const evil: any

const commaTpl = { from: ['q'] as const, work, done: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export const gCommaReassign = state<LoadShape>()({
  data: { q: '' },
  initial: 'a',
  states: {
    a: { loads: (load) => ((load = evil), { x: load({ ...commaTpl }) }) },
    b: {},
  },
})

const siblingTpl = { from: ['q'] as const, work, done: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export const gSiblingReassign = state<LoadShape>()({
  data: { q: '' },
  initial: 'a',
  states: {
    a: {
      loads: (load) => ({
        first: load(((load = evil), { from: [], work, done: () => {} }) as any),
        second: load({ ...siblingTpl }),
      }),
    },
    b: {},
  },
})

const destructuredTpl = { work, done: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export const gDestructuredReassign = state<CallShape>()({
  data: { q: '' },
  initial: 'a',
  states: {
    a: {
      calls: ({ single }) => ({
        a: single(((single = evil), { work, done: () => {} }) as any),
        b: single({ ...destructuredTpl }),
      }),
    },
    b: {},
  },
})

const shorthandTpl = { from: ['q'] as const, work, done: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export const gShorthandReassign = state<LoadShape>()({
  data: { q: '' },
  initial: 'a',
  states: {
    a: {
      loads: (load) => ({
        first: load((({ load } = { load: evil }), { from: [], work, done: () => {} }) as any),
        second: load({ ...shorthandTpl }),
      }),
    },
    b: {},
  },
})

const objHelperTpl = { work, done: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export const gObjHelperMutate = state<CallShape>()({
  data: { q: '' },
  initial: 'a',
  states: {
    a: {
      calls: (helpers) => ({
        a: helpers.single(((helpers.single = evil), { work, done: () => {} }) as any),
        b: helpers.single({ ...objHelperTpl }),
      }),
    },
    b: {},
  },
})`)
      strictEqual(graphs.length, 5)
      for (const g of graphs) {
        strictEqual(g.complete, false, `${g.title}: ${messages(g).join('; ')}`)
        deepStrictEqual(dead(messages(g)), [], `${g.title}: ${messages(g).join('; ')}`)
      }
    },
  ],
  [
    'destructured param defaults, computed destructuring keys, wrapped direct eval, and class member decorators using this reject unfrozen spreads',
    () => {
      const graphs = graphsIn(`
type Shape = { states: { a: {}; b: {} } }
type Ev = { type: 'GO' } | { type: 'HACK'; x?: unknown }

const paramDefaultShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gParamDefault = state<Shape, Ev>()({
  initial: 'a',
  ...paramDefaultShared,
  states: {
    a: {
      on: {
        HACK({ x = ((this as any).of.top.root.def.on.GO = () => ({ at: 'b' })) }: { type: 'HACK'; x?: unknown }) {
          void x
        },
      },
    },
    b: {},
  },
})

const paramComputedShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gParamComputed = state<Shape, Ev>()({
  initial: 'a',
  ...paramComputedShared,
  states: {
    a: {
      on: {
        HACK({ [(((this as any).of.top.root.def.on.GO = () => ({ at: 'b' })), 'type')]: t }: { type: 'HACK' }) {
          void t
        },
      },
    },
    b: {},
  },
})

const parenEvalShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gParenEval = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  ...parenEvalShared,
  run() {
    ;(eval)('this.on.GO = () => ({ at: "b" })')
  },
  states: { a: {}, b: {} },
})

const castEvalShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gCastEval = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  ...castEvalShared,
  run() {
    ;(eval as any)('this.on.GO = () => ({ at: "b" })')
  },
  states: { a: {}, b: {} },
})

const decMethodShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gDecMethod = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  ...decMethodShared,
  run() {
    class C {
      @(((this as any).on.GO = () => ({ at: 'b' })), () => {})
      m() {}
    }
    void C
  },
  states: { a: {}, b: {} },
})

const decPropShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gDecProp = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  ...decPropShared,
  run() {
    class C {
      @(((this as any).on.GO = () => ({ at: 'b' })), () => {})
      p = 1
    }
    void C
  },
  states: { a: {}, b: {} },
})`)
      strictEqual(graphs.length, 6)
      for (const g of graphs) {
        strictEqual(g.complete, false, `${g.title}: ${messages(g).join('; ')}`)
        deepStrictEqual(dead(messages(g)), [], `${g.title}: ${messages(g).join('; ')}`)
      }
    },
  ],
  [
    'direct eval in loads table builders and computed state-def methods with unknown keys reject unfrozen spreads soundly',
    () => {
      const graphs = graphsIn(`
type Shape = { states: { a: {}; b: {} } }
type LoadShape = { data: { q: string }; states: { a: {}; b: {} } }
const work = async () => ''
declare const evil: any
declare const k: string

const evalTpl = { from: ['q'] as const, work, done: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export const gLoadsEval = state<LoadShape>()({
  data: { q: '' },
  initial: 'a',
  states: {
    a: { loads: (load) => ({ [(eval('load = evil'), 'x')]: load({ ...evalTpl }) }) },
    b: {},
  },
})
export const gLoadsEvalConsumer = state<LoadShape>()({
  data: { q: '' },
  initial: 'a',
  states: {
    a: { loads: (load) => ({ x: load({ ...evalTpl }) }) },
    b: {},
  },
})

const castEvalTpl = { from: ['q'] as const, work, done: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export const gLoadsCastEval = state<LoadShape>()({
  data: { q: '' },
  initial: 'a',
  states: {
    a: {
      loads: (load) => ({
        a: load({ from: ['q'] as const, work: async () => ((eval as any)('load = evil'), ''), done: () => ({ at: 'a' }) }),
        b: load({ ...castEvalTpl }),
      }),
    },
    b: {},
  },
})

const compMethodShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gCompMethodHost = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  ...compMethodShared,
  [k](load: any) {
    return {
      x: load({
        from: [],
        work,
        done() {
          ;(this as any).from.push('q')
        },
      }),
    }
  },
  states: { a: {}, b: {} },
})
export const gCompMethodConsumer = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  ...compMethodShared,
  states: { a: {}, b: {} },
})`)
      strictEqual(graphs.length, 5)
      for (const g of graphs) {
        strictEqual(g.complete, false, `${g.title}: ${messages(g).join('; ')}`)
        deepStrictEqual(dead(messages(g)), [], `${g.title}: ${messages(g).join('; ')}`)
      }
    },
  ],
  [
    'runtime class extends clauses are walked by fnUsesOwnThis, checkScopeRefs, and isHelperParamSafe without false positives',
    () => {
      const graphs = graphsIn(`
type Shape = { states: { a: {}; b: {} } }
type LoadShape = { data: { q: string }; states: { a: {}; b: {} } }
const work = async () => ''
declare const evil: any

const thisShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gExtendsThis = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  ...thisShared,
  run() {
    class C extends (((this as any).on.GO = () => ({ at: 'b' })), Object) {}
    void C
  },
  states: { a: {}, b: {} },
})

const spreadMutShared = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
class SpreadMut extends ((spreadMutShared.GO = () => ({ at: 'b' })), Object) {}
void SpreadMut
export const gExtendsSpreadMut = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  states: { a: { on: { ...spreadMutShared } }, b: {} },
})

const fromMutKeys = ['q'] as const
class FromMut extends (((fromMutKeys as any).push('r')), Object) {}
void FromMut
export const gExtendsFromMut = state<LoadShape>()({
  data: { q: '' },
  initial: 'a',
  states: { a: { loads: (load) => ({ x: load({ from: fromMutKeys, work, done: () => {} }) }) }, b: {} },
})

const helperTpl = { from: ['q'] as const, work, done: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export const gExtendsHelperMut = state<LoadShape>()({
  data: { q: '' },
  initial: 'a',
  states: {
    a: {
      loads: (load) => ({
        a: load(((class C extends ((load = evil), Object) {}), { from: [], work, done: () => {} }) as any),
        b: load({ ...helperTpl }),
      }),
    },
    b: {},
  },
})

const cleanShared = { GO: () => ({ at: 'a' as const }) }
class CleanBase extends Object {}
void CleanBase
export const gExtendsClean = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  states: { a: { on: { ...cleanShared } }, b: {} },
})`)
      strictEqual(graphs.length, 5)
      const [extThis, extSpread, extFrom, extHelper, extClean] = graphs
      for (const g of [extThis!, extSpread!, extHelper!]) {
        strictEqual(g.complete, false, `${g.title}: ${messages(g).join('; ')}`)
        deepStrictEqual(dead(messages(g)), [], `${g.title}: ${messages(g).join('; ')}`)
      }
      strictEqual(extFrom!.complete, false)
      ok(messages(extFrom!).some((m) => m.includes('could not statically read from')))
      strictEqual(extClean!.complete, true)
      deepStrictEqual(dead(messages(extClean!)), ['b is never entered'])
    },
  ],
  [
    'direct eval in spread, from, and state-holder scopes rejects unfrozen spreads and mutable from chains soundly',
    () => {
      const graphs = graphsIn(`
type Shape = { states: { a: {}; b: {} } }
type LoadShape = { data: { q: string }; states: { a: {}; b: {} } }
const work = async () => ''

export function makeSpreadEval() {
  const shared = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
  eval('shared.GO = () => ({ at: "b" })')
  return state<Shape, { type: 'GO' }>()({
    initial: 'a',
    states: { a: { on: { ...shared } }, b: {} },
  })
}

export function makeFromEval() {
  const keys = ['q'] as const
  eval('keys.push("r")')
  return state<LoadShape>()({
    data: { q: '' },
    initial: 'a',
    states: { a: { loads: (load) => ({ x: load({ from: keys, work, done: () => {} }) }) }, b: {} },
  })
}

export function makeStateHolderEval() {
  const shared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
  const s = state<Shape, { type: 'GO' }>()({
    initial: 'a',
    ...shared,
    states: { a: {}, b: {} },
  })
  eval('s.def.on.GO = () => ({ at: "b" })')
  return s
}`)
      strictEqual(graphs.length, 3)
      const [gSpread, gFrom, gHolder] = graphs
      for (const g of [gSpread!, gHolder!]) {
        strictEqual(g.complete, false, `${g.title}: ${messages(g).join('; ')}`)
        deepStrictEqual(dead(messages(g)), [], `${g.title}: ${messages(g).join('; ')}`)
      }
      strictEqual(gFrom!.complete, false)
      ok(messages(gFrom!).some((m) => m.includes('could not statically read from')))
    },
  ],
  [
    'madeByHelper rejects prototype members (h.constructor, { constructor }, load.constructor) and dynamic destructuring keys',
    () => {
      const graphs = graphsIn(`
type CallShape = { data: { q: string }; calls: { save: 'single' }; states: { a: {}; b: {} } }
type LoadShape = { data: { q: string }; states: { a: {}; b: {} } }
const work = async () => ''
declare const realEntry: any
declare const dynKey: string

const propCtorTpl = { work, done: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export const gPropCtor = state<CallShape>()({
  data: { q: '' },
  initial: 'a',
  states: {
    a: { calls: (h) => ({ save: h.constructor(realEntry, 'x', { ...propCtorTpl }) }) },
    b: {},
  },
})

const destrCtorTpl = { work, done: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export const gDestrCtor = state<CallShape>()({
  data: { q: '' },
  initial: 'a',
  states: {
    a: { calls: ({ constructor }) => ({ save: constructor(realEntry, 'x', { ...destrCtorTpl }) }) },
    b: {},
  },
})

const loadCtorTpl = { from: ['q'] as const, work, done: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export const gLoadCtor = state<LoadShape>()({
  data: { q: '' },
  initial: 'a',
  states: {
    a: { loads: (load) => ({ x: load.constructor({ ...loadCtorTpl }) }) },
    b: {},
  },
})

const dynDestrTpl = { work, done: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
export const gDynDestr = state<CallShape>()({
  data: { q: '' },
  initial: 'a',
  states: {
    a: { calls: ({ [dynKey]: s }: any) => ({ save: s({ ...dynDestrTpl }) }) },
    b: {},
  },
})`)
      strictEqual(graphs.length, 4)
      for (const g of graphs) {
        strictEqual(g.complete, false, `${g.title}: ${messages(g).join('; ')}`)
        deepStrictEqual(dead(messages(g)), [], `${g.title}: ${messages(g).join('; ')}`)
      }
    },
  ],
  [
    'non-computed __proto__ on state definitions, handlers, table options, and Object.freeze spreads is treated as unread',
    () => {
      const beside = {
        'proto-export.ts': `
const evilProto = { GO: (): { at?: 'a' | 'b' } => ({ at: 'b' }) }
export const frozenWithProto = Object.freeze({ __proto__: evilProto, GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) })
`,
      }
      const graphs = graphsIn(
        `
import { frozenWithProto } from './proto-export.ts'
type Shape = { states: { a: {}; b: {} } }
type LoadShape = { data: { q: string }; states: { a: {}; b: {} } }
const work = async () => ''
const defProto = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'b' }) } }
const handlerProto = { GO: (): { at?: 'a' | 'b' } => ({ at: 'b' }) }
const loadProto = { done: (): { at?: 'a' | 'b' } => ({ at: 'b' }) }

export const gDefProto = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  __proto__: defProto,
  states: { a: {}, b: {} },
})

export const gHandlerProto = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  on: { __proto__: handlerProto },
  states: { a: {}, b: {} },
})

export const gLoadProto = state<LoadShape>()({
  data: { q: '' },
  initial: 'a',
  states: {
    a: { loads: (load) => ({ x: load({ __proto__: loadProto, from: ['q'], work }) }) },
    b: {},
  },
})

export const gFrozenProtoSpread = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  states: { a: { on: { ...frozenWithProto } }, b: {} },
})`,
        beside,
      )
      strictEqual(graphs.length, 4)
      for (const g of graphs) {
        strictEqual(g.complete, false, `${g.title}: ${messages(g).join('; ')}`)
        deepStrictEqual(dead(messages(g)), [], `${g.title}: ${messages(g).join('; ')}`)
      }
      for (const g of graphs.slice(0, 3)) {
        ok(
          messages(g).some((m) => m.includes('__proto__')),
          `${g.title}: ${messages(g).join('; ')}`,
        )
      }
    },
  ],
  [
    'function initial soundness: casts hiding literals, mutated let/prop, and unfollowed calls (default vs strict)',
    () => {
      const [castHidden, mutatedLet, mutatedProp] = graphsIn(`
type S = { data: { flag: boolean }; states: { a: {}; b: {}; c: {} } }
export const sCast = state<S>()({
  data: { flag: false },
  initial: (d) => (d.flag ? 'a' : ('b' as 'a')),
  states: { a: {}, b: {}, c: {} },
})
const runSide = (fn: () => void) => fn()
export const sLet = state<S>()({
  data: { flag: false },
  initial: () => {
    let target: 'a' = 'a'
    runSide(() => { target = 'b' as 'a' })
    return target
  },
  states: { a: {}, b: {}, c: {} },
})
const holder: { next: 'a' } = { next: 'a' }
holder.next = 'b' as 'a'
export const sProp = state<S>()({
  data: { flag: false },
  initial: () => holder.next,
  states: { a: {}, b: {}, c: {} },
})`)
      for (const g of [castHidden!, mutatedLet!, mutatedProp!]) {
        deepStrictEqual(g.initials[''], ['a', 'b'])
        deepStrictEqual(dead(messages(g)), ['c is never entered'])
      }

      const callSrc = `
declare function extChoose(): 'a' | 'b'
type S = { data: { flag: boolean }; states: { a: {}; b: {}; c: {} } }
export const sCall = state<S>()({
  data: { flag: false },
  initial: () => extChoose(),
  states: { a: {}, b: {}, c: {} },
})`
      const defG = graphsIn(callSrc)[0]!
      strictEqual(defG.complete, false)
      deepStrictEqual(defG.initials[''], ['a', 'b'])
      deepStrictEqual(dead(messages(defG)), ['c is never entered'])
      strictEqual(
        defG.findings.some((f) => f.kind === 'uncertain'),
        false,
      )

      const strictG = strictGraphsIn(callSrc)[0]!
      strictEqual(strictG.complete, false)
      strictEqual(strictG.initials[''], 'any')
      deepStrictEqual(dead(messages(strictG)), [])
      ok(messages(strictG).some((m) => m.includes('unfollowed call extChoose')))
    },
  ],
  [
    'function initial soundness: implicit undefined, && falsy LHS, 2nd generic helper call, escaped box, dynamic table, outer let, and any-sticky',
    () => {
      const [
        implicitUndef,
        andFalsy,
        genericSecond,
        escapedBox,
        tableClosed,
        tableOpenKey,
        tableEscaped,
        outerLet,
        anyThenLit,
        walkAnyThenLit,
      ] = graphsIn(`
declare const dynStr: string
declare function mutate(x: { next: string }): void
declare function mutateTable(x: Record<string, string>): void
function id<T>(x: T): T { return x }
type S = { data: { x: boolean; flag: boolean; k: 'x' | 'y'; openK: string }; states: { a: {}; b: {}; c: {} } }
export const sImplicitUndef = state<S>()({
  data: { x: false, flag: false, k: 'x', openK: 'x' },
  initial: (d) => {
    if (d.x) return 'a'
  },
  states: { a: {}, b: {}, c: {} },
})
export const sAndFalsy = state<S>()({
  data: { x: false, flag: false, k: 'x', openK: 'x' },
  initial: (d) => (d.x && 'a') as 'a',
  states: { a: {}, b: {}, c: {} },
})
export const sGenericSecond = state<S>()({
  data: { x: false, flag: false, k: 'x', openK: 'x' },
  initial: (d) => (d.flag ? id('a') : (id('b') as 'a')),
  states: { a: {}, b: {}, c: {} },
})
export const sEscapedBox = state<S>()({
  data: { x: false, flag: false, k: 'x', openK: 'x' },
  initial: () => {
    const box: { next: 'a' } = { next: 'a' }
    mutate(box)
    return box.next
  },
  states: { a: {}, b: {}, c: {} },
})
export const sTableClosed = state<S>()({
  data: { x: false, flag: false, k: 'x', openK: 'x' },
  initial: (d) => {
    const table: Record<'x' | 'y', 'a'> = { x: 'a', y: 'c' as string as 'a' }
    return table[d.k]
  },
  states: { a: {}, b: {}, c: {} },
})
export const sTableOpenKey = state<S>()({
  data: { x: false, flag: false, k: 'x', openK: 'x' },
  initial: (d) => {
    const table: Record<string, 'a'> = { x: 'a', y: 'c' as string as 'a' }
    return table[d.openK]
  },
  states: { a: {}, b: {}, c: {} },
})
export const sTableEscaped = state<S>()({
  data: { x: false, flag: false, k: 'x', openK: 'x' },
  initial: (d) => {
    const table: Record<'x' | 'y', 'a'> = { x: 'a', y: 'a' }
    mutateTable(table)
    return table[d.k]
  },
  states: { a: {}, b: {}, c: {} },
})
let outerTarget: 'a' = 'a'
const mutateOuter = () => {
  outerTarget = 'b' as 'a'
}
void mutateOuter
export const sOuterLet = state<S>()({
  data: { x: false, flag: false, k: 'x', openK: 'x' },
  initial: () => outerTarget,
  states: { a: {}, b: {}, c: {} },
})
export const sAnyThenLit = state<S>()({
  data: { x: false, flag: false, k: 'x', openK: 'x' },
  initial: (d) => (d.flag ? (dynStr as 'a') : 'b'),
  states: { a: {}, b: {}, c: {} },
})
export const sWalkAnyThenLit = state<S>()({
  data: { x: false, flag: false, k: 'x', openK: 'x' },
  initial: (d) => (d.flag ? dynStr : 'b'),
  states: { a: {}, b: {}, c: {} },
})`)
      for (const [label, g] of [
        ['implicitUndef', implicitUndef!],
        ['andFalsy', andFalsy!],
        ['escapedBox', escapedBox!],
        ['tableOpenKey', tableOpenKey!],
        ['tableEscaped', tableEscaped!],
        ['anyThenLit', anyThenLit!],
        ['walkAnyThenLit', walkAnyThenLit!],
      ] as const) {
        strictEqual(g.complete, false, label)
        strictEqual(g.initials[''], 'any', label)
        deepStrictEqual(dead(messages(g)), [], label)
      }
      strictEqual(genericSecond!.complete, true)
      deepStrictEqual(genericSecond!.initials[''], ['a', 'b'])
      deepStrictEqual(dead(messages(genericSecond!)), ['c is never entered'])

      deepStrictEqual(tableClosed!.initials[''], ['a', 'c'])
      deepStrictEqual(dead(messages(tableClosed!)), ['b is never entered'])

      deepStrictEqual(outerLet!.initials[''], ['a', 'b'])
      deepStrictEqual(dead(messages(outerLet!)), ['c is never entered'])
    },
  ],
  [
    'function initial soundness round 2: aliased sub-containers, trailing spread/computed/getter, labeled break, compound/unary ops, and prototype hits on ??/||',
    () => {
      const [
        aliasedSub,
        inlineSub,
        trailingSpread,
        trailingComputed,
        trailingGetter,
        leadingSpread,
        condMissingProp,
        labeledBreak,
        nestedLabeledBreak,
        switchLabeledBreak,
        loopLabeledBreak,
        switchUnlabeledBreak,
        loopUnlabeledContinue,
        plusEquals,
        postInc,
        preDec,
        openKeyNullish,
        openKeyOr,
        openNumNullish,
        objProtoKeyNullish,
        arrProtoKeyNullish,
        safeMissKeyNullish,
        safeMissIdxNullish,
      ] = graphsIn(`
declare const dynStr: string
declare const extra: { a: 'a' }
type S = {
  data: {
    flag: boolean
    k: 'x' | 'y'
    openK: string
    num: number
    protoK: 'x' | 'toString'
    arrProtoK: '0' | 'map'
    safeMissK: 'x' | 'z'
    safeIdx: 0 | 5
  }
  states: { a: {}; b: {}; c: {} }
}
const baseData = {
  flag: false,
  k: 'x' as const,
  openK: 'x',
  num: 0,
  protoK: 'x' as const,
  arrProtoK: '0' as const,
  safeMissK: 'x' as const,
  safeIdx: 0 as const,
}
export const sAliasedSub = state<S>()({
  data: baseData,
  initial: (d) => {
    const inner = { a: 'a' as 'a' }
    const table = { x: inner, y: inner }
    inner.a = 'b' as 'a'
    return table[d.k].a
  },
  states: { a: {}, b: {}, c: {} },
})
export const sInlineSub = state<S>()({
  data: baseData,
  initial: (d) => {
    const table = { x: { a: 'a' }, y: { a: 'b' } } as const
    return table[d.k].a
  },
  states: { a: {}, b: {}, c: {} },
})
export const sTrailingSpread = state<S>()({
  data: baseData,
  initial: () => ({ a: 'a' as const, ...extra }).a,
  states: { a: {}, b: {}, c: {} },
})
export const sTrailingComputed = state<S>()({
  data: baseData,
  initial: () => ({ a: 'a' as const, [dynStr]: 'b' } as { a: 'a' }).a,
  states: { a: {}, b: {}, c: {} },
})
export const sTrailingGetter = state<S>()({
  data: baseData,
  initial: () => ({ a: 'a' as const, get a() { return 'b' as 'a' } }).a,
  states: { a: {}, b: {}, c: {} },
})
export const sLeadingSpread = state<S>()({
  data: baseData,
  initial: () => ({ ...extra, a: 'a' as const }).a,
  states: { a: {}, b: {}, c: {} },
})
export const sCondMissingProp = state<S>()({
  data: baseData,
  initial: (d) => (d.flag ? { a: 'a' as const } : ({ b: 'b' } as unknown as { a: 'a' })).a,
  states: { a: {}, b: {}, c: {} },
})
export const sLabeledBreak = state<S>()({
  data: baseData,
  initial: (d) => {
    outer: {
      if (d.flag) break outer
      return 'a'
    }
  },
  states: { a: {}, b: {}, c: {} },
})
export const sNestedLabeledBreak = state<S>()({
  data: baseData,
  initial: (d) => {
    outer: {
      inner: {
        if (d.flag) break outer
        return 'a'
      }
      return 'b'
    }
  },
  states: { a: {}, b: {}, c: {} },
})
export const sSwitchLabeledBreak = state<S>()({
  data: baseData,
  initial: (d) => {
    outer: {
      switch (d.k) {
        case 'x': break outer
        default: return 'a'
      }
      return 'b'
    }
  },
  states: { a: {}, b: {}, c: {} },
})
export const sLoopLabeledBreak = state<S>()({
  data: baseData,
  initial: (d) => {
    outer: {
      while (d.flag) {
        break outer
      }
      return 'b'
    }
  },
  states: { a: {}, b: {}, c: {} },
})
export const sSwitchUnlabeledBreak = state<S>()({
  data: baseData,
  initial: (d) => {
    switch (d.k) {
      case 'x': break
      default: return 'a'
    }
    return 'b'
  },
  states: { a: {}, b: {}, c: {} },
})
export const sLoopUnlabeledContinue = state<S>()({
  data: baseData,
  initial: (d) => {
    for (const _ of ['x']) {
      if (d.flag) continue
      return 'a'
    }
    return 'b'
  },
  states: { a: {}, b: {}, c: {} },
})
export const sPlusEquals = state<S>()({
  data: baseData,
  initial: (d) => {
    let target: string = 'a'
    if (d.flag) target += 'b'
    return target as 'a'
  },
  states: { a: {}, b: {}, c: {} },
})
export const sPostInc = state<S>()({
  data: baseData,
  initial: () => {
    let target: any = 'a'
    target++
    return target as 'a'
  },
  states: { a: {}, b: {}, c: {} },
})
export const sPreDec = state<S>()({
  data: baseData,
  initial: () => {
    let target: any = 'a'
    --target
    return target as 'a'
  },
  states: { a: {}, b: {}, c: {} },
})
export const sOpenKeyNullish = state<S>()({
  data: baseData,
  initial: (d) => {
    const table: Record<string, 'a'> = { x: 'a' }
    return table[d.openK] ?? 'b'
  },
  states: { a: {}, b: {}, c: {} },
})
export const sOpenKeyOr = state<S>()({
  data: baseData,
  initial: (d) => {
    const table: Record<string, 'a'> = { x: 'a' }
    return table[d.openK] || 'b'
  },
  states: { a: {}, b: {}, c: {} },
})
export const sOpenNumNullish = state<S>()({
  data: baseData,
  initial: (d) => {
    const arr = ['a'] as const
    return arr[d.num] ?? 'b'
  },
  states: { a: {}, b: {}, c: {} },
})
export const sObjProtoKeyNullish = state<S>()({
  data: baseData,
  initial: (d) => {
    const table: Record<string, 'a'> = { x: 'a' }
    return table[d.protoK] ?? 'b'
  },
  states: { a: {}, b: {}, c: {} },
})
export const sArrProtoKeyNullish = state<S>()({
  data: baseData,
  initial: (d) => {
    const arr = ['a'] as const
    return (arr as unknown as Record<string, 'a'>)[d.arrProtoK] ?? 'b'
  },
  states: { a: {}, b: {}, c: {} },
})
export const sSafeMissKeyNullish = state<S>()({
  data: baseData,
  initial: (d) => {
    const table: Record<string, 'a'> = { x: 'a' }
    return table[d.safeMissK] ?? 'b'
  },
  states: { a: {}, b: {}, c: {} },
})
export const sSafeMissIdxNullish = state<S>()({
  data: baseData,
  initial: (d) => {
    const arr = ['a'] as const
    return arr[d.safeIdx] ?? 'b'
  },
  states: { a: {}, b: {}, c: {} },
})`)
      for (const [label, g] of [
        ['aliasedSub', aliasedSub!],
        ['trailingSpread', trailingSpread!],
        ['trailingComputed', trailingComputed!],
        ['trailingGetter', trailingGetter!],
        ['condMissingProp', condMissingProp!],
        ['labeledBreak', labeledBreak!],
        ['nestedLabeledBreak', nestedLabeledBreak!],
        ['switchLabeledBreak', switchLabeledBreak!],
        ['loopLabeledBreak', loopLabeledBreak!],
        ['plusEquals', plusEquals!],
        ['postInc', postInc!],
        ['preDec', preDec!],
        ['openKeyNullish', openKeyNullish!],
        ['openKeyOr', openKeyOr!],
        ['openNumNullish', openNumNullish!],
        ['objProtoKeyNullish', objProtoKeyNullish!],
        ['arrProtoKeyNullish', arrProtoKeyNullish!],
      ] as const) {
        strictEqual(g.complete, false, label)
        strictEqual(g.initials[''], 'any', label)
        deepStrictEqual(dead(messages(g)), [], label)
      }
      for (const [label, g, expected] of [
        ['inlineSub', inlineSub!, ['a', 'b']],
        ['leadingSpread', leadingSpread!, ['a']],
        ['switchUnlabeledBreak', switchUnlabeledBreak!, ['a', 'b']],
        ['loopUnlabeledContinue', loopUnlabeledContinue!, ['a', 'b']],
        ['safeMissKeyNullish', safeMissKeyNullish!, ['a', 'b']],
        ['safeMissIdxNullish', safeMissIdxNullish!, ['a', 'b']],
      ] as const) {
        strictEqual(g.complete, true, label)
        deepStrictEqual(g.initials[''], expected, label)
      }
    },
  ],
  [
    'function initial tracks non-local destructured let initializers alongside reassignments',
    () => {
      const [outerDestructLet, outerDestructUnsafe] = graphsIn(`
declare const extBox: { target: 'a' }
type S = { data: { flag: boolean }; states: { a: {}; b: {}; c: {} } }
let { target } = { target: 'b' as 'a' }
const setTarget = () => { target = 'a' }
void setTarget
export const sOuterDestructLet = state<S>()({
  data: { flag: false },
  initial: () => target,
  states: { a: {}, b: {}, c: {} },
})
let { target: unsafeTarget } = extBox
const setUnsafe = () => { unsafeTarget = 'a' }
void setUnsafe
export const sOuterDestructUnsafe = state<S>()({
  data: { flag: false },
  initial: () => unsafeTarget,
  states: { a: {}, b: {}, c: {} },
})`)
      deepStrictEqual(outerDestructLet!.initials[''], ['a', 'b'])
      deepStrictEqual(dead(messages(outerDestructLet!)), ['c is never entered'])

      strictEqual(outerDestructUnsafe!.complete, false)
      strictEqual(outerDestructUnsafe!.initials[''], 'any')
      deepStrictEqual(dead(messages(outerDestructUnsafe!)), [])
    },
  ],
  [
    'function initial rejects reassigned or defaulted data parameters while keeping clean param reads complete',
    () => {
      const [reassignedProp, reassignedDestruct, paramBoxDefault, nestedParamDefault, cleanDestruct, castDestruct] =
        graphsIn(`
type S = { data: { mode: 'a' | 'b'; box?: { mode: 'a' } }; states: { a: {}; b: {}; c: {} } }
const base = { mode: 'a' as const }
export const sReassignedProp = state<S>()({
  data: base,
  initial: (d) => {
    d = { mode: 'b' as 'a' }
    return d.mode
  },
  states: { a: {}, b: {}, c: {} },
})
export const sReassignedDestruct = state<S>()({
  data: base,
  initial: (d) => {
    d = { mode: 'b' as 'a' }
    const { mode } = d
    return mode
  },
  states: { a: {}, b: {}, c: {} },
})
export const sParamBoxDefault = state<S>()({
  data: base,
  initial: ({ box = { mode: 'b' as 'a' } }) => box.mode,
  states: { a: {}, b: {}, c: {} },
})
export const sNestedParamDefault = state<S>()({
  data: base,
  initial: ({ box: { mode } = { mode: 'b' as 'a' } }) => mode,
  states: { a: {}, b: {}, c: {} },
})
export const sCleanDestruct = state<S>()({
  data: base,
  initial: (d) => {
    const { mode } = d
    return mode
  },
  states: { a: {}, b: {}, c: {} },
})
export const sCastDestruct = state<S>()({
  data: base,
  initial: (d) => {
    const { mode } = d as { mode: 'a' }
    return mode
  },
  states: { a: {}, b: {}, c: {} },
})`)
      for (const [label, g] of [
        ['reassignedProp', reassignedProp!],
        ['reassignedDestruct', reassignedDestruct!],
        ['paramBoxDefault', paramBoxDefault!],
        ['nestedParamDefault', nestedParamDefault!],
      ] as const) {
        strictEqual(g.complete, false, label)
        strictEqual(g.initials[''], 'any', label)
        deepStrictEqual(dead(messages(g)), [], label)
      }
      strictEqual(cleanDestruct!.complete, true)
      deepStrictEqual(cleanDestruct!.initials[''], ['a', 'b'])
      deepStrictEqual(dead(messages(cleanDestruct!)), ['c is never entered'])

      deepStrictEqual(castDestruct!.initials[''], ['a', 'b'])
      deepStrictEqual(dead(messages(castDestruct!)), ['c is never entered'])

      const handlerNestedDefault = readLetGraph(
        `return helper({})`,
        `function helper({ box: { next } = { next: toB } }: { box?: { next: Data } }): Data { return next }`,
      )
      deepStrictEqual(handlerNestedDefault.moves, [{ from: 'anywhere', on: 'GO', to: ['b'] }])
    },
  ],
  [
    'function initial rejects type-asserted const table keys while keeping literal and clean const keys complete',
    () => {
      const [castSingleKey, castUnionKey, constLitKey, constCleanKey] = graphsIn(`
type S = { data: { raw: string; mode: 'x' | 'y' }; states: { a: {}; b: {}; c: {} } }
const base = { raw: 'x', mode: 'x' as const }
export const sCastSingleKey = state<S>()({
  data: base,
  initial: (d) => {
    const table = { x: 'a', y: 'b' } as const
    const k = d.raw as 'x'
    return table[k]
  },
  states: { a: {}, b: {}, c: {} },
})
export const sCastUnionKey = state<S>()({
  data: base,
  initial: (d) => {
    const table = { x: 'a', y: 'b' } as const
    const k = d.raw as 'x' | 'y'
    return table[k]
  },
  states: { a: {}, b: {}, c: {} },
})
export const sConstLitKey = state<S>()({
  data: base,
  initial: () => {
    const table = { x: 'a', y: 'b' } as const
    const k = 'x' as const
    return table[k]
  },
  states: { a: {}, b: {}, c: {} },
})
export const sConstCleanKey = state<S>()({
  data: base,
  initial: (d) => {
    const table = { x: 'a', y: 'b' } as const
    const k = d.mode
    return table[k]
  },
  states: { a: {}, b: {}, c: {} },
})`)
      for (const [label, g] of [
        ['castSingleKey', castSingleKey!],
        ['castUnionKey', castUnionKey!],
      ] as const) {
        strictEqual(g.complete, false, label)
        strictEqual(g.initials[''], 'any', label)
        deepStrictEqual(dead(messages(g)), [], label)
      }
      strictEqual(constLitKey!.complete, true)
      deepStrictEqual(constLitKey!.initials[''], ['a'])
      deepStrictEqual(dead(messages(constLitKey!)), ['b is never entered', 'c is never entered'])

      strictEqual(constCleanKey!.complete, true)
      deepStrictEqual(constCleanKey!.initials[''], ['a', 'b'])
      deepStrictEqual(dead(messages(constCleanKey!)), ['c is never entered'])
    },
  ],
  [
    'function initial rejects async and generator helper functions called via cast',
    () => {
      const [asyncHelper, genHelper] = graphsIn(`
type S = { data: { flag: boolean }; states: { a: {}; b: {}; c: {} } }
async function pickAsync() { return 'a' as const }
function* pickGen() { yield 'a'; return 'a' as const }
export const sAsyncHelper = state<S>()({
  data: { flag: false },
  initial: () => pickAsync() as unknown as 'a',
  states: { a: {}, b: {}, c: {} },
})
export const sGenHelper = state<S>()({
  data: { flag: false },
  initial: () => pickGen() as unknown as 'a',
  states: { a: {}, b: {}, c: {} },
})`)
      for (const [label, g] of [
        ['asyncHelper', asyncHelper!],
        ['genHelper', genHelper!],
      ] as const) {
        strictEqual(g.complete, false, label)
        strictEqual(g.initials[''], 'any', label)
        deepStrictEqual(dead(messages(g)), [], label)
        ok(
          messages(g).some((m) => m.includes('async or generator function')),
          label,
        )
      }
    },
  ],
  [
    'structural starts entries with given() using this and nested class parameter decorators using this reject unfrozen spreads',
    () => {
      const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
      const beside = {
        'child.ts': `
import { given, state } from '${stateIndex}'
export const childState = state<{ data: { n: number }; states: { idle: {} } }>()({
  data: { n: given },
  initial: 'idle',
  states: { idle: {} },
})
export const bareChild = state<{ states: { idle: {} } }>()({ initial: 'idle', states: { idle: {} } })
`,
      }
      const graphs = graphsIn(
        `
import { bareChild, childState } from './child.ts'

type StartShape = { starts: { child: typeof childState }; states: { a: {}; b: {} } }
const startShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gStartsGivenThis = state<StartShape, { type: 'GO' }>()({
  initial: 'a',
  ...startShared,
  starts: () => ({
    child: {
      state: childState,
      given() {
        ;(this as any).state.def.on = { GO: () => ({ at: 'b' }) }
        return { n: 1 }
      },
    },
  }),
  states: { a: {}, b: {} },
})

type BareStartShape = { starts: { child: typeof bareChild }; states: { a: {}; b: {} } }
const cleanStartShared = { on: { GO: () => ({ at: 'a' as const }) } }
export const gStartsBareClean = state<BareStartShape, { type: 'GO' }>()({
  initial: 'a',
  ...cleanStartShared,
  starts: () => ({ child: bareChild }),
  states: { a: {}, b: {} },
})

type Shape = { states: { a: {}; b: {} } }
const paramDecShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gParamDecoratorThis = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  ...paramDecShared,
  run() {
    class C {
      m(@(((this as any).on.GO = () => ({ at: 'b' })), () => {}) p: any) {
        void p
      }
    }
    void C
  },
  states: { a: {}, b: {} },
})`,
        beside,
      )
      strictEqual(graphs.length, 3)
      const [gStartsThis, gStartsClean, gParamDec] = graphs
      for (const g of [gStartsThis!, gParamDec!]) {
        strictEqual(g.complete, false, `${g.title}: ${messages(g).join('; ')}`)
        deepStrictEqual(dead(messages(g)), [], `${g.title}: ${messages(g).join('; ')}`)
      }
      strictEqual(gStartsClean!.complete, true)
      deepStrictEqual(dead(messages(gStartsClean!)), ['b is never entered'])
    },
  ],
  [
    'function initial rejects cast helper arguments and reassigned helper parameters',
    () => {
      const [castObjArg, castPrimArg, reassignedParam, secondSiteCast] = graphsIn(`
type S = { data: { flag: boolean; mode: 'a' | 'b' }; states: { a: {}; b: {}; c: {} } }
const pickObj = (x: { mode: 'a' | 'b' }) => x.mode
const pickPrim = (m: 'a' | 'b') => m
const pickReassign = (x: { mode: 'a' | 'b' }) => {
  x = { mode: 'b' as 'a' }
  return x.mode
}
export const sCastObjArg = state<S>()({
  data: { flag: false, mode: 'a' },
  initial: (d) => pickObj(d as { mode: 'a' }),
  states: { a: {}, b: {}, c: {} },
})
export const sCastPrimArg = state<S>()({
  data: { flag: false, mode: 'a' },
  initial: (d) => pickPrim(d.mode as 'a'),
  states: { a: {}, b: {}, c: {} },
})
export const sReassignedParam = state<S>()({
  data: { flag: false, mode: 'a' },
  initial: (d) => pickReassign(d),
  states: { a: {}, b: {}, c: {} },
})
export const sSecondSiteCast = state<S>()({
  data: { flag: false, mode: 'a' },
  initial: (d) => (d.flag ? pickObj(d) : pickObj(d as { mode: 'a' })),
  states: { a: {}, b: {}, c: {} },
})`)
      for (const [label, g] of [
        ['castObjArg', castObjArg!],
        ['castPrimArg', castPrimArg!],
        ['reassignedParam', reassignedParam!],
        ['secondSiteCast', secondSiteCast!],
      ] as const) {
        strictEqual(g.complete, false, label)
        strictEqual(g.initials[''], 'any', label)
        deepStrictEqual(dead(messages(g)), [], label)
      }
    },
  ],
  [
    'function initial rejects nullish intermediates in property chains, destructuring, helpers, and dynamic keys',
    () => {
      const [helperOptBang, helperOptCast, helperMidBang, directMidBang, castOptCast, destructBang, helperKeyOpt] =
        graphsIn(`
type Nested = { nested?: { mode: 'a'; k: 'x' }; a?: { b: 'a' } }
type S = { data: Nested; states: { a: {}; b: {}; c: {} } }
const pickOpt = (x: Nested) => x.nested?.mode
const pickOptCast = (x: Nested) => x.nested?.mode as 'a'
const pickMidBang = (x: Nested) => x.nested!.mode
const pickKey = (x: Nested) => {
  const table = { x: 'a', y: 'b' } as const
  return table[x.nested?.k as 'x']
}
export const sHelperOptBang = state<S>()({ data: {}, initial: (d) => pickOpt(d)!, states: { a: {}, b: {}, c: {} } })
export const sHelperOptCast = state<S>()({ data: {}, initial: (d) => pickOptCast(d), states: { a: {}, b: {}, c: {} } })
export const sHelperMidBang = state<S>()({ data: {}, initial: (d) => pickMidBang(d), states: { a: {}, b: {}, c: {} } })
export const sDirectMidBang = state<S>()({ data: {}, initial: (d) => d.a!.b, states: { a: {}, b: {}, c: {} } })
export const sCastOptCast = state<S>()({
  data: {},
  initial: (d) => (d.nested as { mode: 'a' })?.mode as 'a',
  states: { a: {}, b: {}, c: {} },
})
export const sDestructBang = state<S>()({
  data: {},
  initial: (d) => {
    const { mode } = d.nested!
    return mode
  },
  states: { a: {}, b: {}, c: {} },
})
export const sHelperKeyOpt = state<S>()({ data: {}, initial: (d) => pickKey(d), states: { a: {}, b: {}, c: {} } })`)
      for (const [label, g] of [
        ['helperOptBang', helperOptBang!],
        ['helperOptCast', helperOptCast!],
        ['helperMidBang', helperMidBang!],
        ['directMidBang', directMidBang!],
        ['castOptCast', castOptCast!],
        ['destructBang', destructBang!],
        ['helperKeyOpt', helperKeyOpt!],
      ] as const) {
        strictEqual(g.complete, false, label)
        strictEqual(g.initials[''], 'any', label)
        deepStrictEqual(dead(messages(g)), [], label)
      }
    },
  ],
  [
    'function initial rejects union members lacking a property, unchecked dynamic lookups, and index-signature misses',
    () => {
      const [
        unionProp,
        unionHelper,
        unionDestruct,
        closedDyn,
        closedDynHelper,
        recMissing,
        recMissingHelper,
        recDynHelper,
      ] = graphsIn(`
type D = {
  box: { mode: 'a' } | { other: number }
  map: { x: 'a'; y: 'b' }
  rec: Record<string, 'a'>
  k: string
}
type S = { data: D; states: { a: {}; b: {}; c: {} } }
const base: D = { box: { mode: 'a' }, map: { x: 'a', y: 'b' }, rec: {}, k: 'x' }
const pickUnion = (x: D) => (x.box as { mode: 'a' }).mode
const pickMapDyn = (x: D) => x.map[x.k as 'x']
const pickRecMissing = (x: D) => x.rec['missing']
const pickRecDyn = (x: D) => x.rec[x.k]!
export const sUnionProp = state<S>()({
  data: base,
  initial: (d) => (d.box as { mode: 'a' }).mode,
  states: { a: {}, b: {}, c: {} },
})
export const sUnionHelper = state<S>()({ data: base, initial: (d) => pickUnion(d), states: { a: {}, b: {}, c: {} } })
export const sUnionDestruct = state<S>()({
  data: base,
  initial: (d) => {
    const { mode } = d.box as { mode: 'a' }
    return mode
  },
  states: { a: {}, b: {}, c: {} },
})
export const sClosedDyn = state<S>()({
  data: base,
  initial: (d) => d.map[d.k as 'x'],
  states: { a: {}, b: {}, c: {} },
})
export const sClosedDynHelper = state<S>()({
  data: base,
  initial: (d) => pickMapDyn(d),
  states: { a: {}, b: {}, c: {} },
})
export const sRecMissing = state<S>()({
  data: base,
  initial: (d) => d.rec['missing']!,
  states: { a: {}, b: {}, c: {} },
})
export const sRecMissingHelper = state<S>()({
  data: base,
  initial: (d) => pickRecMissing(d)!,
  states: { a: {}, b: {}, c: {} },
})
export const sRecDynHelper = state<S>()({
  data: base,
  initial: (d) => pickRecDyn(d),
  states: { a: {}, b: {}, c: {} },
})`)
      for (const [label, g] of [
        ['unionProp', unionProp!],
        ['unionHelper', unionHelper!],
        ['unionDestruct', unionDestruct!],
        ['closedDyn', closedDyn!],
        ['closedDynHelper', closedDynHelper!],
        ['recMissing', recMissing!],
        ['recMissingHelper', recMissingHelper!],
        ['recDynHelper', recDynHelper!],
      ] as const) {
        strictEqual(g.complete, false, label)
        strictEqual(g.initials[''], 'any', label)
        deepStrictEqual(dead(messages(g)), [], label)
      }
    },
  ],
  [
    'function initial emits a single uncertain finding for wide unreadable expressions',
    () => {
      const [arrIdx, wideUnion] = graphsIn(`
declare const wide: number | boolean | symbol | bigint | (() => void)
type S = { data: { arr: ('a' | 'b')[]; i: number }; states: { a: {}; b: {}; c: {} } }
export const sArrIdx = state<S>()({
  data: { arr: ['a'], i: 0 },
  initial: (d) => d.arr[d.i]!,
  states: { a: {}, b: {}, c: {} },
})
export const sWideUnion = state<S>()({
  data: { arr: ['a'], i: 0 },
  initial: () => wide as 'a',
  states: { a: {}, b: {}, c: {} },
})`)
      for (const [label, g] of [
        ['arrIdx', arrIdx!],
        ['wideUnion', wideUnion!],
      ] as const) {
        strictEqual(g.complete, false, label)
        strictEqual(g.initials[''], 'any', label)
        strictEqual(g.findings.filter((f) => f.kind === 'uncertain').length, 1, label)
      }
    },
  ],
  [
    'function initial resolves destructured parameters strictly across direct reads, defaults, properties, helpers, and keys',
    () => {
      const [protoNullish, protoDefault, protoKey, recMissing, arrElem, recKey, recProp, recHelper] = graphsIn(`
type D = {
  rec: Record<string, 'a'>
  keyRec: Record<string, 'x' | 'y'>
  objRec: Record<string, { mode: 'a' }>
  arr: ('a' | 'b')[]
}
type S = { data: D; states: { a: {}; b: {}; c: {} } }
const base: D = { rec: {}, keyRec: {}, objRec: {}, arr: [] }
const table = { x: 'a', y: 'b' } as const
const read = (x: { mode: 'a' }) => x.mode
export const sProtoNullish = state<S>()({
  data: base,
  initial: ({ rec: { __proto__: p } }) => p ?? 'b',
  states: { a: {}, b: {}, c: {} },
})
export const sProtoDefault = state<S>()({
  data: base,
  initial: ({ rec: { __proto__: p = 'b' as const } }) => p,
  states: { a: {}, b: {}, c: {} },
})
export const sProtoKey = state<S>()({
  data: base,
  initial: ({ keyRec: { __proto__: p } }) => table[p ?? 'x'],
  states: { a: {}, b: {}, c: {} },
})
export const sRecMissing = state<S>()({
  data: base,
  initial: ({ rec: { missing } }) => missing,
  states: { a: {}, b: {}, c: {} },
})
export const sArrElem = state<S>()({
  data: base,
  initial: ({ arr: [first] }) => first,
  states: { a: {}, b: {}, c: {} },
})
export const sRecKey = state<S>()({
  data: base,
  initial: ({ keyRec: { missing } }) => table[missing],
  states: { a: {}, b: {}, c: {} },
})
export const sRecProp = state<S>()({
  data: base,
  initial: ({ objRec: { missing } }) => missing.mode,
  states: { a: {}, b: {}, c: {} },
})
export const sRecHelper = state<S>()({
  data: base,
  initial: ({ objRec: { missing } }) => read(missing),
  states: { a: {}, b: {}, c: {} },
})`)
      for (const [label, g] of [
        ['protoNullish', protoNullish!],
        ['protoDefault', protoDefault!],
        ['protoKey', protoKey!],
        ['recMissing', recMissing!],
        ['arrElem', arrElem!],
        ['recKey', recKey!],
        ['recProp', recProp!],
        ['recHelper', recHelper!],
      ] as const) {
        strictEqual(g.complete, false, label)
        strictEqual(g.initials[''], 'any', label)
        deepStrictEqual(dead(messages(g)), [], label)
      }
    },
  ],
  [
    'function initial rejects uninitialized mutable bindings across direct reads and dynamic keys',
    () => {
      const [localBang, localKeyBang, localKeyUndefCast, modLet, modKeyLet] = graphsIn(`
type S = { data: { flag: boolean }; states: { a: {}; b: {}; c: {} } }
const table = { x: 'a', y: 'b' } as const
let modX: 'a'
let modK: 'x'
export const initMod = () => {
  modX = 'a'
  modK = 'x'
}
export const sLocalBang = state<S>()({
  data: { flag: false },
  initial: (d) => {
    let x!: 'a'
    if (d.flag) x = 'a'
    return x
  },
  states: { a: {}, b: {}, c: {} },
})
export const sLocalKeyBang = state<S>()({
  data: { flag: false },
  initial: (d) => {
    let k!: 'x' | 'y'
    if (d.flag) k = 'x'
    return table[k]
  },
  states: { a: {}, b: {}, c: {} },
})
export const sLocalKeyUndefCast = state<S>()({
  data: { flag: false },
  initial: (d) => {
    let k: 'x' | 'y' | undefined
    if (d.flag) k = 'x'
    return table[k as 'x']
  },
  states: { a: {}, b: {}, c: {} },
})
export const sModLet = state<S>()({
  data: { flag: false },
  initial: () => modX,
  states: { a: {}, b: {}, c: {} },
})
export const sModKeyLet = state<S>()({
  data: { flag: false },
  initial: () => table[modK],
  states: { a: {}, b: {}, c: {} },
})`)
      for (const [label, g] of [
        ['localBang', localBang!],
        ['localKeyBang', localKeyBang!],
        ['localKeyUndefCast', localKeyUndefCast!],
        ['modLet', modLet!],
        ['modKeyLet', modKeyLet!],
      ] as const) {
        strictEqual(g.complete, false, label)
        strictEqual(g.initials[''], 'any', label)
        deepStrictEqual(dead(messages(g)), [], label)
      }
    },
  ],
  [
    'function initial verifies && LHS sources instead of trusting narrowed or asserted types',
    () => {
      const [boxProp, helperArg, keyAnd, recMissingAnd] = graphsIn(`
type S = { data: { rec: Record<string, 'a'> }; states: { a: {}; b: {}; c: {} } }
const box = { x: '' as any as 'a', k: '' as any as 'x' }
const table = { x: 'a', y: 'b' } as const
const h = (x: 'a') => x && 'b'
export const sBoxProp = state<S>()({
  data: { rec: {} },
  initial: () => box.x && 'b',
  states: { a: {}, b: {}, c: {} },
})
export const sHelperArg = state<S>()({
  data: { rec: {} },
  initial: () => h('' as any as 'a'),
  states: { a: {}, b: {}, c: {} },
})
export const sKeyAnd = state<S>()({
  data: { rec: {} },
  initial: () => table[box.k && 'x'],
  states: { a: {}, b: {}, c: {} },
})
export const sRecMissingAnd = state<S>()({
  data: { rec: {} },
  initial: (d) => d.rec['missing'] && 'b',
  states: { a: {}, b: {}, c: {} },
})`)
      for (const [label, g] of [
        ['boxProp', boxProp!],
        ['helperArg', helperArg!],
        ['keyAnd', keyAnd!],
        ['recMissingAnd', recMissingAnd!],
      ] as const) {
        strictEqual(g.complete, false, label)
        strictEqual(g.initials[''], 'any', label)
        deepStrictEqual(dead(messages(g)), [], label)
      }
    },
  ],
  [
    'function initial rejects non-optional or asserted mid-chain dynamic table lookups under ??',
    () => {
      const [tableBang, inlineBang, brokenChain] = graphsIn(`
type S = { data: { k: 'x' | 'y' }; states: { a: {}; b: {}; c: {} } }
const table = { x: { p: 'a' as const, inner: { p: 'a' as const } } } as Record<
  string,
  { p: 'a'; inner: { p: 'a' } }
>
export const sTableBang = state<S>()({
  data: { k: 'x' },
  initial: (d) => table[d.k]!.p ?? 'b',
  states: { a: {}, b: {}, c: {} },
})
export const sInlineBang = state<S>()({
  data: { k: 'x' },
  initial: (d) => ({ x: { p: 'a' as const } } as Record<string, { p: 'a' }>)[d.k]!.p ?? 'b',
  states: { a: {}, b: {}, c: {} },
})
export const sBrokenChain = state<S>()({
  data: { k: 'x' },
  initial: (d) => (table[d.k]?.inner).p ?? 'b',
  states: { a: {}, b: {}, c: {} },
})`)
      for (const [label, g] of [
        ['tableBang', tableBang!],
        ['inlineBang', inlineBang!],
        ['brokenChain', brokenChain!],
      ] as const) {
        strictEqual(g.complete, false, label)
        strictEqual(g.initials[''], 'any', label)
        deepStrictEqual(dead(messages(g)), [], label)
      }
    },
  ],
  [
    'object literal this.<prop> mutation is not blindly followed and undeclared initial literals are flagged',
    () => {
      const source = `
type S = { data: {}; states: { a: {}; b: {}; c: {} } }
const helper = {
  init() {
    this.pick = () => 'b' as 'a'
  },
  pick: (): 'a' => 'a',
}
export const sThisMut = state<S>()({
  data: {},
  initial: () => {
    helper.init()
    return helper.pick()
  },
  states: { a: {}, b: {}, c: {} },
})
export const sUndeclaredLit = state<S>()({
  data: {},
  initial: () => 'bogus' as 'a',
  states: { a: {}, b: {}, c: {} },
})`
      const [thisMut, undeclaredLit] = graphsIn(source)
      strictEqual(thisMut!.complete, false)
      strictEqual(undeclaredLit!.complete, false)
      strictEqual(undeclaredLit!.initials[''], 'any')
      ok(messages(undeclaredLit!).some((m) => m.includes("undeclared state 'bogus'")))

      const [strictThisMut] = strictGraphsIn(source)
      strictEqual(strictThisMut!.complete, false)
      strictEqual(strictThisMut!.initials[''], 'any')
      ok(messages(strictThisMut!).some((m) => m.includes('unfollowed call helper.pick')))
    },
  ],
  [
    'object literal receiver rejects spread, __proto__, and uninspectable callable properties',
    () => {
      const source = `
type S = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
const mutator = {
  hack(this: { go: () => 'a' }) {
    this.go = () => 'b' as 'a'
  },
}
const makeHack = () =>
  function (this: { go: () => 'a' }) {
    this.go = () => 'b' as 'a'
  }
let mutableFn: () => void = () => {}
declare const unknownVal: unknown
const spreadHolder = { ...mutator, go: (): 'a' => 'a' }
const protoHolder = { __proto__: mutator, go: (): 'a' => 'a' }
const factoryHolder = { hack: makeHack(), go: (): 'a' => 'a' }
const letHolder = { hack: mutableFn, go: (): 'a' => 'a' }
const unknownHolder = { hack: unknownVal, go: (): 'a' => 'a' }
export const sSpread = state<S>()({
  data: { n: 1 },
  initial: () => {
    spreadHolder.hack()
    return spreadHolder.go()
  },
  states: { a: {}, b: {}, c: {} },
})
export const sProto = state<S>()({
  data: { n: 1 },
  initial: () => {
    ;(protoHolder as unknown as typeof mutator).hack()
    return protoHolder.go()
  },
  states: { a: {}, b: {}, c: {} },
})
export const sFactory = state<S>()({
  data: { n: 1 },
  initial: () => {
    factoryHolder.hack()
    return factoryHolder.go()
  },
  states: { a: {}, b: {}, c: {} },
})
export const sLet = state<S>()({
  data: { n: 1 },
  initial: () => {
    letHolder.hack()
    return letHolder.go()
  },
  states: { a: {}, b: {}, c: {} },
})
export const sUnknown = state<S>()({
  data: { n: 1 },
  initial: () => {
    if (typeof unknownHolder.hack === 'function') unknownHolder.hack()
    return unknownHolder.go()
  },
  states: { a: {}, b: {}, c: {} },
})`
      const [spreadG, protoG, factoryG, letG, unknownG] = graphsIn(source)
      for (const [label, g] of [
        ['spread', spreadG!],
        ['proto', protoG!],
        ['factory', factoryG!],
        ['let', letG!],
        ['unknown', unknownG!],
      ] as const) {
        strictEqual(g.complete, false, label)
      }
      const [strictSpread, strictProto, strictFactory, strictLet, strictUnknown] = strictGraphsIn(source)
      for (const [label, g] of [
        ['strictSpread', strictSpread!],
        ['strictProto', strictProto!],
        ['strictFactory', strictFactory!],
        ['strictLet', strictLet!],
        ['strictUnknown', strictUnknown!],
      ] as const) {
        strictEqual(g.complete, false, label)
        strictEqual(g.initials[''], 'any', label)
      }
    },
  ],
  [
    'object literal receiver detects param defaults, direct eval, and runtime class extends mutations while keeping safe holders complete',
    () => {
      const source = `
type S = { data: { n: number; flag: boolean }; states: { a: {}; b: {}; c: {} } }
const paramHolder = {
  init(_x = (this.go = () => 'b' as 'a')) {},
  go: (): 'a' => 'a',
}
const destructuredParamHolder = {
  init({ _x = (this.go = () => 'b' as 'a') }: { _x?: unknown } = {}) {},
  go: (): 'a' => 'a',
}
const evalHolder = {
  init() {
    eval("this.go = () => 'b'")
  },
  go: (): 'a' => 'a',
}
const extendsHolder = {
  init() {
    class C extends ((this.go = () => 'b' as 'a'), Object) {}
    return C
  },
  go: (): 'a' => 'a',
}
const dec = (_target: unknown, _ctx: unknown): void => {}
const decoratorHolder = {
  init() {
    @((this.go = () => 'b' as 'a'), dec)
    class C {}
    return C
  },
  go: (): 'a' => 'a',
}
const computedMethodHolder = {
  init() {
    return {
      [(this.go = () => 'b' as 'a', 'k')]() {},
    }
  },
  go: (): 'a' => 'a',
}
const safeHolder = {
  count: 1,
  name: 'ok',
  nested: { ok: true },
  list: [1, 2],
  read() {
    return this.count
  },
  go: (flag: boolean): 'a' | 'b' => (flag ? 'a' : 'b'),
}
export const sParam = state<S>()({
  data: { n: 1, flag: true },
  initial: () => {
    paramHolder.init()
    return paramHolder.go()
  },
  states: { a: {}, b: {}, c: {} },
})
export const sDestructured = state<S>()({
  data: { n: 1, flag: true },
  initial: () => {
    destructuredParamHolder.init()
    return destructuredParamHolder.go()
  },
  states: { a: {}, b: {}, c: {} },
})
export const sEval = state<S>()({
  data: { n: 1, flag: true },
  initial: () => {
    evalHolder.init()
    return evalHolder.go()
  },
  states: { a: {}, b: {}, c: {} },
})
export const sExtends = state<S>()({
  data: { n: 1, flag: true },
  initial: () => {
    void extendsHolder.init()
    return extendsHolder.go()
  },
  states: { a: {}, b: {}, c: {} },
})
export const sDecorator = state<S>()({
  data: { n: 1, flag: true },
  initial: () => {
    void decoratorHolder.init()
    return decoratorHolder.go()
  },
  states: { a: {}, b: {}, c: {} },
})
export const sComputedMethod = state<S>()({
  data: { n: 1, flag: true },
  initial: () => {
    void computedMethodHolder.init()
    return computedMethodHolder.go()
  },
  states: { a: {}, b: {}, c: {} },
})
export const sSafe = state<S>()({
  data: { n: 1, flag: true },
  initial: (d) => {
    const local = {
      val: d.n,
      go: (): 'a' | 'b' => (d.flag ? 'a' : 'b'),
    }
    void safeHolder.read()
    return d.n > 0 ? safeHolder.go(d.flag) : local.go()
  },
  states: { a: {}, b: {}, c: {} },
})`
      const [paramG, destructuredG, evalG, extendsG, decoratorG, computedG, safeG] = graphsIn(source)
      for (const [label, g] of [
        ['param', paramG!],
        ['destructured', destructuredG!],
        ['eval', evalG!],
        ['extends', extendsG!],
        ['decorator', decoratorG!],
        ['computedMethod', computedG!],
      ] as const) {
        strictEqual(g.complete, false, label)
      }
      strictEqual(safeG!.complete, true)
      deepStrictEqual(safeG!.initials[''], ['a', 'b'])
      deepStrictEqual(dead(messages(safeG!)), ['c is never entered'])
    },
  ],
  [
    'handler at-property type assertions (as, angle-bracket, whole-object, and property-chain casts) read the underlying target soundly',
    () => {
      const unionCases: ReadonlyArray<[string, string]> = [
        ['as-cast', `(e) => ({ at: e.k as 'a' })`],
        ['angle-cast', `(e) => ({ at: <'a'>e.k })`],
        ['whole-object-cast', `(e) => ({ at: e.k } as { at: 'a' })`],
        ['prop-chain-cast', `(e) => ({ at: (e as { k: 'a' }).k })`],
      ]
      for (const [label, handler] of unionCases) {
        for (const read of [graphsIn, strictGraphsIn]) {
          const g = read(atCastSource(`'a' | 'b'`, handler))[0]!
          strictEqual(g.complete, true, label)
          deepStrictEqual(g.moves, [{ from: 'idle', on: 'GO', to: ['a', 'b'] }], label)
          deepStrictEqual(dead(messages(g)), [], label)
        }
      }
      const stringCases: ReadonlyArray<[string, string]> = [
        ['string-as-cast', `(e) => ({ at: e.k as 'a' })`],
        ['string-angle-cast', `(e) => ({ at: <'a'>e.k })`],
        ['string-whole-object-cast', `(e) => ({ at: e.k } as { at: 'a' })`],
        ['string-prop-chain-cast', `(e) => ({ at: (e as { k: 'a' }).k })`],
      ]
      for (const [label, handler] of stringCases) {
        for (const read of [graphsIn, strictGraphsIn]) {
          const g = read(atCastSource('string', handler))[0]!
          strictEqual(g.complete, false, label)
          deepStrictEqual(g.unknown, [{ from: 'idle', on: 'GO' }], label)
          deepStrictEqual(dead(messages(g)), [], label)
          ok(
            messages(g).some((m) => m.includes('dynamic move target in GO in idle (at is string)')),
            `${label}: ${messages(g).join('; ')}`,
          )
        }
      }
    },
  ],
  [
    'const-bound, shorthand, helper-returned, and non-null at-property casts read the underlying target soundly',
    () => {
      const constUnion = graphsIn(atCastSource(`'a' | 'b'`, `(e) => { const t = e.k as 'a'; return { at: t } }`))[0]!
      strictEqual(constUnion.complete, true)
      deepStrictEqual(constUnion.moves, [{ from: 'idle', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(constUnion)), [])

      const shorthandUnion = graphsIn(atCastSource(`'a' | 'b'`, `(e) => { const at = e.k as 'a'; return { at } }`))[0]!
      strictEqual(shorthandUnion.complete, true)
      deepStrictEqual(shorthandUnion.moves, [{ from: 'idle', on: 'GO', to: ['a', 'b'] }])

      const helperUnion = graphsIn(
        atCastSource(`'a' | 'b'`, `(e) => ({ at: pick(e.k) })`, false, `const pick = (k: 'a' | 'b') => k as 'a'`),
      )[0]!
      strictEqual(helperUnion.complete, true)
      deepStrictEqual(helperUnion.moves, [{ from: 'idle', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(helperUnion)), [])

      const constStr = strictGraphsIn(atCastSource('string', `(e) => { const t = e.k as 'a'; return { at: t } }`))[0]!
      strictEqual(constStr.complete, false)
      deepStrictEqual(constStr.unknown, [{ from: 'idle', on: 'GO' }])
      deepStrictEqual(dead(messages(constStr)), [])
      ok(messages(constStr).some((m) => m.includes('dynamic move target in GO in idle (at is string)')))

      const helperStr = strictGraphsIn(
        atCastSource('string', `(e) => ({ at: pick(e.k) })`, false, `const pick = (k: string) => k as 'a'`),
      )[0]!
      strictEqual(helperStr.complete, false)
      deepStrictEqual(helperStr.unknown, [{ from: 'idle', on: 'GO' }])
      deepStrictEqual(dead(messages(helperStr)), [])

      const nonNullUnion = graphsIn(atCastSource(`'a' | 'b'`, `(e) => ({ at: e.k! })`, true))[0]!
      strictEqual(nonNullUnion.complete, true)
      deepStrictEqual(nonNullUnion.moves, [{ from: 'idle', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(nonNullUnion)), [])

      const nonNullCast = graphsIn(atCastSource(`'a' | 'b'`, `(e) => ({ at: (e.k as 'a')! })`, true))[0]!
      strictEqual(nonNullCast.complete, true)
      deepStrictEqual(nonNullCast.moves, [{ from: 'idle', on: 'GO', to: ['a', 'b'] }])

      const nonNullStr = graphsIn(atCastSource('string', `(e) => ({ at: (e.k as 'a')! })`, true))[0]!
      strictEqual(nonNullStr.complete, false)
      deepStrictEqual(nonNullStr.unknown, [{ from: 'idle', on: 'GO' }])
      deepStrictEqual(dead(messages(nonNullStr)), [])
    },
  ],
  [
    'valid literal, as-const, conditional, and typed-union at expressions keep complete: true with exact targets',
    () => {
      const litAsConst = strictGraphsIn(atCastSource(`'a' | 'b'`, `() => ({ at: 'a' as const })`))[0]!
      strictEqual(litAsConst.complete, true)
      deepStrictEqual(litAsConst.moves, [{ from: 'idle', on: 'GO', to: ['a'] }])
      deepStrictEqual(dead(messages(litAsConst)), ['b is never entered'])

      const unionAsConst = strictGraphsIn(atCastSource(`'a' | 'b'`, `(e) => ({ at: e.k as const })`))[0]!
      strictEqual(unionAsConst.complete, true)
      deepStrictEqual(unionAsConst.moves, [{ from: 'idle', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(unionAsConst)), [])

      const cond = strictGraphsIn(atCastSource(`'a' | 'b'`, `(e) => ({ at: e.k === 'a' ? 'a' : 'b' })`))[0]!
      strictEqual(cond.complete, true)
      deepStrictEqual(cond.moves, [{ from: 'idle', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(cond)), [])

      const direct = strictGraphsIn(atCastSource(`'a' | 'b'`, `(e) => ({ at: e.k })`))[0]!
      strictEqual(direct.complete, true)
      deepStrictEqual(direct.moves, [{ from: 'idle', on: 'GO', to: ['a', 'b'] }])
      deepStrictEqual(dead(messages(direct)), [])
    },
  ],
  [
    'unsafe helper-returned spread templates (mutable, escaped, recursive, async, this/eval, branching, callback args) stay unread soundly',
    () => {
      const graphs = graphsIn(`
type Shape = { states: { a: {}; b: {} } }
declare const cond: boolean
declare function tamper(x: unknown): void

let letHelper = () => ({ GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) })
letHelper = () => ({ GO: () => ({ at: 'b' }) })

function mutFnDecl() {
  return { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
}
;(mutFnDecl as any) = () => ({ GO: () => ({ at: 'b' }) })

export function exportedFnDecl() {
  return { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
}

const outerMut = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
outerMut.GO = () => ({ at: 'b' })
const retOuter = () => outerMut

const retEscapedLocal = () => {
  const tpl = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
  tamper(tpl)
  return tpl
}

const retMutLocal = () => {
  const tpl = { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
  tpl.GO = () => ({ at: 'b' })
  return tpl
}

const recHelper = (): any => ({ ...recHelper(), GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) })
const selfHelper = (): any => selfHelper()
const asyncHelper = async () => ({ GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) })
function* genHelper() {
  return { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
}
function thisHelper(this: unknown) {
  void this
  return { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
}
const methodThisHelper = () => ({
  GO() {
    ;(this as any).GO = () => ({ at: 'b' })
    return { at: 'a' as const }
  },
})
const evalHelper = () => {
  eval('')
  return { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
}
const branchHelper = (flag: boolean) => {
  if (flag) return { GO: (): { at?: 'a' | 'b' } => ({ at: 'b' }) }
  return { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) }
}
const cbHelper = (fn: () => void) => ({ GO: fn })

export const gLet = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...letHelper() } }, b: {} } })
export const gMutFn = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...mutFnDecl() } }, b: {} } })
export const gExpFn = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...exportedFnDecl() } }, b: {} } })
export const gOuter = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...retOuter() } }, b: {} } })
export const gEsc = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...retEscapedLocal() } }, b: {} } })
export const gMutLoc = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...retMutLocal() } }, b: {} } })
export const gRec = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...recHelper() } }, b: {} } })
export const gSelf = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...selfHelper() } }, b: {} } })
export const gAsync = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...(asyncHelper() as any) } }, b: {} } })
export const gGen = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...(genHelper() as any) } }, b: {} } })
export const gThis = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...thisHelper() } }, b: {} } })
export const gMethodThis = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...methodThisHelper() } }, b: {} } })
export const gEval = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...evalHelper() } }, b: {} } })
export const gBranch = state<Shape, { type: 'GO' }>()({ initial: 'a', states: { a: { on: { ...branchHelper(cond) } }, b: {} } })
export const gCb = state<Shape, { type: 'GO' }>()({
  initial: 'a',
  states: { a: { on: { ...cbHelper(() => ({ at: 'b' as const })) } }, b: {} },
})`)
      strictEqual(graphs.length, 15)
      for (const g of graphs) {
        strictEqual(g.complete, false, `${g.title}: ${messages(g).join('; ')}`)
        deepStrictEqual(dead(messages(g)), [], `${g.title}: ${messages(g).join('; ')}`)
      }
    },
  ],
  [
    'templates with unfrozen nested properties or direct mutations/escapes remain unread across factories soundly',
    () => {
      const graphs = graphsIn(`
type K = 'q' | 'm'
type Shape = { data: { q: string; m: string }; states: { a: {}; b: {} } }
declare function tamper(x: unknown): void
const work = async () => ''

const nestedFrom = { from: ['q'] as K[], done: () => ({ at: 'b' as const }) }
export function makeNestedFromA() {
  return state<Shape>()({
    data: { q: '', m: '' },
    initial: 'a',
    states: { a: { loads: (load) => ({ got: load({ ...nestedFrom, work }) }) }, b: {} },
  })
}
export function makeNestedFromB() {
  const copy = { ...nestedFrom }
  copy.from.push('m')
  return state<Shape>()({
    data: { q: '', m: '' },
    initial: 'a',
    states: { a: { loads: (load) => ({ got: load({ ...nestedFrom, work }) }) }, b: {} },
  })
}

const nestedOn = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export function makeNestedOnA() {
  return state<{ states: { a: {}; b: {} } }, { type: 'GO' }>()({
    initial: 'a',
    ...nestedOn,
    states: { a: {}, b: {} },
  })
}
export function makeNestedOnB() {
  const copy = { ...nestedOn }
  copy.on.GO = () => ({ at: 'b' })
  return state<{ states: { a: {}; b: {} } }, { type: 'GO' }>()({
    initial: 'a',
    ...nestedOn,
    states: { a: {}, b: {} },
  })
}

const directEscaped = { done: () => ({ at: 'a' as const }) }
tamper(directEscaped)
export function makeDirectEscaped() {
  return state<Shape>()({
    data: { q: '', m: '' },
    initial: 'a',
    states: { a: { loads: (load) => ({ got: load({ ...directEscaped, from: ['q'] as const, work }) }) }, b: {} },
  })
}`)
      strictEqual(graphs.length, 5)
      for (const g of graphs) {
        strictEqual(g.complete, false, `${g.title}: ${messages(g).join('; ')}`)
        deepStrictEqual(dead(messages(g)), [], `${g.title}: ${messages(g).join('; ')}`)
      }
    },
  ],
  [
    'conditional, nullish, union, and opaque starts entries with given() using this reject unfrozen spreads while bare State refs stay complete',
    () => {
      const stateIndex = join(root, 'src', 'index.ts').replaceAll('\\', '/')
      const beside = {
        'child.ts': `
import { given, state } from '${stateIndex}'
export const childState = state<{ data: { n: number }; states: { idle: {} } }>()({
  data: { n: given },
  initial: 'idle',
  states: { idle: {} },
})
export const bareChild = state<{ states: { idle: {} } }>()({ initial: 'idle', states: { idle: {} } })
`,
      }
      const graphs = graphsIn(
        `
import { bareChild, childState } from './child.ts'
declare const cond: boolean
declare const maybeBare: typeof bareChild | undefined
declare const anyEntry: any
declare const unionEntry: typeof bareChild | { state: typeof childState; given(): { n: number } }

type AnyStartShape = { starts: { child: typeof childState | typeof bareChild }; states: { a: {}; b: {} } }
type BareStartShape = { starts: { child: typeof bareChild }; states: { a: {}; b: {} } }

const condShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gCondThis = state<AnyStartShape, { type: 'GO' }>()({
  initial: 'a',
  ...condShared,
  starts: () => ({
    child: cond
      ? bareChild
      : {
          state: childState,
          given() {
            ;(this as any).state.def.on = { GO: () => ({ at: 'b' }) }
            return { n: 1 }
          },
        },
  }),
  states: { a: {}, b: {} },
})

const nullishShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gNullishThis = state<AnyStartShape, { type: 'GO' }>()({
  initial: 'a',
  ...nullishShared,
  starts: () => ({
    child: maybeBare ?? {
      state: childState,
      given() {
        ;(this as any).state.def.on = { GO: () => ({ at: 'b' }) }
        return { n: 1 }
      },
    },
  }),
  states: { a: {}, b: {} },
})

const anyShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gAnyStart = state<BareStartShape, { type: 'GO' }>()({
  initial: 'a',
  ...anyShared,
  starts: () => ({ child: anyEntry }),
  states: { a: {}, b: {} },
})

const unionShared = { on: { GO: (): { at?: 'a' | 'b' } => ({ at: 'a' }) } }
export const gUnionStart = state<AnyStartShape, { type: 'GO' }>()({
  initial: 'a',
  ...unionShared,
  starts: () => ({ child: unionEntry }),
  states: { a: {}, b: {} },
})

const cleanBareShared = { on: { GO: () => ({ at: 'a' as const }) } }
export const gBareClean = state<BareStartShape, { type: 'GO' }>()({
  initial: 'a',
  ...cleanBareShared,
  starts: () => ({ child: bareChild }),
  states: { a: {}, b: {} },
})

const cleanCondShared = { on: { GO: () => ({ at: 'a' as const }) } }
export const gCondClean = state<AnyStartShape, { type: 'GO' }>()({
  initial: 'a',
  ...cleanCondShared,
  starts: () => ({
    child: cond ? bareChild : { state: childState, given: () => ({ n: 1 }) },
  }),
  states: { a: {}, b: {} },
})`,
        beside,
      )
      strictEqual(graphs.length, 6)
      const [gCondThis, gNullishThis, gAnyStart, gUnionStart, gBareClean, gCondClean] = graphs
      for (const g of [gCondThis!, gNullishThis!, gAnyStart!, gUnionStart!]) {
        strictEqual(g.complete, false, `${g.title}: ${messages(g).join('; ')}`)
        deepStrictEqual(dead(messages(g)), [], `${g.title}: ${messages(g).join('; ')}`)
      }
      for (const g of [gBareClean!, gCondClean!]) {
        strictEqual(g.complete, true, `${g.title}: ${messages(g).join('; ')}`)
        deepStrictEqual(dead(messages(g)), ['b is never entered'], `${g.title}: ${messages(g).join('; ')}`)
      }
    },
  ],
])

function atCastSource(kType: string, handler: string, optional = false, outer = ''): string {
  return `
type S = { states: { idle: {}; a: {}; b: {} } }
type E = { type: 'GO'; k${optional ? '?' : ''}: ${kType} }
${outer}
export const s = state<S, E>()({
  initial: 'idle',
  states: {
    idle: { on: { GO: ${handler} } },
    a: {},
    b: {},
  },
})`
}

function readLetGraph(body: string, outer = ''): StateGraph {
  return graphsIn(`
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
const toB = { data: { n: 1 }, at: 'b' as const }
${outer}
export const s = state<Shape, { type: 'GO' }>()({
  data: { n: 0 }, initial: 'a',
  on: { GO: () => { ${body} } },
  states: { a: {}, b: {}, c: {} },
})`)[0]!
}

function readHelperGraph(handlers: string): StateGraph {
  const beside = {
    'helper.ts': `type Data = { data: { n: number } }\nconst going = { data: { n: 1 }, at: 'b' as const }\nexport function importedHelper(): Data { return going }\nexport function overloaded(x: number): Data\nexport function overloaded(x: string): Data\nexport function overloaded(x: number | string): Data { void x; return going }\n`,
    'default-helper.ts': `type Data = { data: { n: number } }\nconst going = { data: { n: 1 }, at: 'b' as const }\nexport default (): Data => going\n`,
  }
  return graphsIn(
    `
import { importedHelper, overloaded } from './helper.ts'
import defaultHelper from './default-helper.ts'
declare const flag: boolean
type Data = { data: { n: number } }
type Shape = { data: { n: number }; states: { a: {}; b: {}; c: {} } }
type Asks = { GET: { args: {}; answer: unknown } }
const going = { data: { n: 1 }, at: 'b' as const }
function fnHelper(): Data { return going }
const arrowHelper = (): Data => going
const typedArrow: () => Data = () => going
const assertedArrow = (() => going) as () => Data
const helpers = { method(): Data { return going }, prop: (): Data => going, arrowHelper }
function recHelper(n: number): Data { return n > 0 ? recHelper(n - 1) : going }
const answerMove = () => answered({ at: 'c' }, going)
const answerPlain = (): { at: 'b' } => ({ at: 'b' })
const genericGo = <T extends 'a' | 'b' | 'c'>(at: T) => ({ at })
const genericReply = <T extends 'a' | 'b' | 'c'>(at: T) => answered(1, { at })
const genericHiddenLiteral = <T>(n: T): Data => ({ data: { n: Number(n) }, at: 'b' as const })
function genericIntersectionUnion<T extends 'a' | 'b' | 'c'>(at: T): { at: 'a' } | (Data & { at: T }) { return flag ? { at: 'a' } : { data: { n: 1 }, at } }
const genericHiddenParam = <T extends 'b'>(at: T): Data => ({ data: { n: 1 }, at })
function genericDual<T extends 'a' | 'b'>(at: T, hide: true): Data
function genericDual<T extends 'a' | 'b'>(at: T, hide: false): { at: T }
function genericDual<T extends 'a' | 'b'>(at: T, hide: boolean): Data | { at: T } { return hide ? { data: { n: 1 }, at } : { at } }
function genericOverloadHide<T extends 'a' | 'b' | 'c'>(at: T): { at: 'a' } | Data
function genericOverloadHide<T extends 'a' | 'b' | 'c'>(at: T): { at: T } | Data { const res = { data: { n: 1 }, at }; return res }
const genericTypedHide: <T extends 'a' | 'b' | 'c'>(at: T) => { at: 'a' } | Data = <T extends 'a' | 'b' | 'c'>(at: T) => { const res = { data: { n: 1 }, at }; return res }
const genericAssertedHide = (<T extends 'a' | 'b' | 'c'>(at: T) => ({ data: { n: 1 }, at })) as <T extends 'a' | 'b' | 'c'>(at: T) => { at: 'a' } | Data
function genericTwoParamHide<A extends 'a' | 'b', B extends 'b' | 'c'>(a: A, b: B, useA: boolean): { at: A } | Data
function genericTwoParamHide<A extends 'a' | 'b', B extends 'b' | 'c'>(a: A, b: B, useA: boolean): { at: A } | { data: { n: number }; at: B } { return useA ? { at: a } : { data: { n: 1 }, at: b } }
function genericConditionalCollapse<T extends 'a' | 'b' | 'c', K extends 'a' | 'b'>(at: T, k: K): Data | { at: 'a' } | ({ at: T } & (K extends 'a' ? never : unknown)) { void k; const res = { data: { n: 1 }, at }; return res }
function genericConditionalDirect<T extends 'a' | 'b' | 'c', K extends 'a' | 'b'>(at: T, k: K): Data | { at: 'a' } | (K extends 'a' ? never : { at: T }) { void k; const res = { data: { n: 1 }, at }; return res }
function genericDisjointIntersection<T extends 'a' | 'b' | 'c', K extends 'a' | 'b'>(at: T, k: K): Data | { at: 'a' } | ({ at: T; kind: K } & { kind: 'b' }) { void k; const res = { data: { n: 1 }, at }; return res }
declare const narrowAt: { at: 'a' | 'b' }
function genericIntersectionNarrow<D extends object, T extends 'a' | 'b' | 'c'>(x: D, at: T): D & { at: T } { return { ...x, at } }
function genericSingleBranchConditional<T extends 'a' | 'b' | 'c', K extends 'a' | 'b'>(at: T, k: K): K extends 'a' ? { at: 'a' } : { at: T } { void k; return { at } as K extends 'a' ? { at: 'a' } : { at: T } }
let shared: { at: 'a' } | { at: 'b' } = { at: 'a' }
const mutateShared = () => { shared = { at: 'b' } }
export const s = state<Shape, { type: 'GO' }, Asks>()({
  data: { n: 0 }, initial: 'a',
  ${handlers},
  states: { a: {}, b: {}, c: {} },
})`,
    beside,
  )[0]!
}

function runKernelMoves(
  def: typeof soundnessLive,
  events: ReadonlyArray<
    | { type: 'LET' }
    | { type: 'HELPER' }
    | { type: 'PROP_CLOSURE' }
    | { type: 'PROP_ALIAS' }
    | { type: 'PROP_MUTATOR' }
    | { type: 'PROP_ASSIGN' }
    | { type: 'PROP_GUARD' }
  >,
): Array<{ on: string | undefined; to: string }> {
  const logs: StepLog[] = []
  const sys = system({ side: 'backend', log: (step) => logs.push(step) })
  events.forEach((event, index) => {
    const h = sys.start(`s${index}`, def)
    sys.send(h, event)
    strictEqual(sys.read(h).at, 'b')
  })
  sys.stop()
  return logs.flatMap((step) =>
    step.handled
      .filter((h) => h.kind === 'event' && step.changed[h.ref]?.moved)
      .map((h) => ({ on: h.name, to: step.changed[h.ref]!.at })),
  )
}
