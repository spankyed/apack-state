// Data and definitions: frozen through, and read by their own keys only.
import { define, given, type AnyEvent, type Def, type Handler } from '../contract/index.ts'
import { answersTo, bench, logOf, of, type Case } from './bench.ts'
import { equal, ok, throws } from './expect.ts'

const valueOf = (event: AnyEvent): unknown => (event as AnyEvent & { value: unknown }).value
const carrying = (type: string, value: unknown): AnyEvent => Object.assign({ type }, { value })

class Thing {
  n = 1
}

export const data: readonly Case[] = [
  // holds: data.frozen
  {
    name: 'data is frozen through before a handler sees it, and a refused change freezes nothing',
    run: (kernel) => {
      const seen: boolean[] = []
      const handed = { deep: [1] }
      const state = define({
        data: { list: given, thing: given, extra: null },
        setup: ({ data }) => {
          const list = data['list'] as unknown[]
          seen.push(Object.isFrozen(data), Object.isFrozen(list), Object.isFrozen(list[0]))
        },
        on: {
          SET: (event) => ({ data: { extra: valueOf(event) } }),
          MAKE: () => ({ data: { extra: { deep: [{ x: 1 }] } } }),
          TOP: () => ({ data: { extra: Object.freeze({ deep: [{ x: 1 }] }) } }),
          PUSH: (_event, { data }) => void (data['extra'] as { deep: unknown[] }).deep.push(1),
          BAD: () => ({ data: { extra: handed, nope: 1 } }),
        },
      })
      const b = bench(kernel)
      const thing = new Thing()
      b.start('s', state, { list: [{ a: 1 }], thing })
      equal(seen, [true, true, true], 'what the state was started with is frozen through when its setup runs')
      const started = b.read('s')
      ok(Object.isFrozen(started) && Object.isFrozen(started?.data), 'what a reader is given is frozen')
      ok(started?.data['thing'] === thing && !Object.isFrozen(thing), 'an instance of a class is left as it is')

      b.event('s', carrying('SET', { deep: [{ x: 1 }] }))
      const extra = b.read('s')?.data['extra'] as { deep: { x: number }[] }
      ok(
        Object.isFrozen(extra) && Object.isFrozen(extra.deep) && Object.isFrozen(extra.deep[0]),
        'a change is frozen through',
      )
      ok(
        throws(() => {
          extra.deep.push({ x: 2 })
        }),
        'so a write to it throws',
      )

      const ring: { self?: unknown; inner: unknown[] } = { inner: [] }
      ring.self = ring
      b.event('s', carrying('SET', ring))
      ok(Object.isFrozen(ring) && Object.isFrozen(ring.inner), 'a value that holds itself is frozen through too')

      for (const made of ['MAKE', 'TOP']) {
        b.event('s', made)
        const built = b.read('s')?.data['extra'] as { deep: { x: number }[] }
        ok(
          Object.isFrozen(built) && Object.isFrozen(built.deep) && Object.isFrozen(built.deep[0]),
          `${made}: a change a handler builds is frozen through, whether or not its top was frozen already`,
        )
        const before = b.config
        equal(
          logOf(b.event('s', 'PUSH'))?.handled[0]?.outcome,
          'threw',
          `${made}: so a handler that writes to it fails`,
        )
        equal(
          kernel.read(before, 's')?.data['extra'],
          { deep: [{ x: 1 }] },
          `${made}: and what was read stays as it was`,
        )
      }
      const kept = b.read('s')?.data['extra']

      const out = b.event('s', 'BAD')
      equal(of(out, 'defect').length, 1, 'a change to a field no state declares is refused')
      ok(b.read('s')?.data['extra'] === kept, 'and is not made')
      ok(!Object.isFrozen(handed) && !Object.isFrozen(handed.deep), 'and what it handed over stays unfrozen')
    },
  },

  // holds: data.definition-frozen
  {
    name: 'a definition is frozen through as it is built, and nothing else is started',
    run: (kernel) => {
      const handler: Handler = () => {}
      const def = define({
        data: { list: [1, { a: 1 }] },
        initial: 'a',
        postpones: ['X'],
        on: { X: handler },
        states: { a: { on: { Y: handler } } },
      })
      ok(
        [
          def,
          def.data,
          def.data.list,
          def.data.list[1],
          def.postpones,
          def.on,
          def.states,
          def.states.a,
          def.states.a.on,
        ].every((part) => Object.isFrozen(part)),
        'every part of it is frozen',
      )
      ok(
        throws(() => {
          ;(def.on as Record<string, Handler>)['Z'] = handler
        }),
        'a write to its handlers throws',
      )
      ok(
        throws(() => {
          ;(def.states.a.on as Record<string, Handler>)['Y'] = handler
        }),
        'a write to a state inside it throws',
      )
      ok(
        throws(() => {
          ;(def.postpones as string[]).push('Y')
        }),
        'a write to a list in it throws',
      )

      const loose: Def = { on: { X: handler } }
      const b = bench(kernel)
      const out = b.start('s', loose)
      equal(b.read('s'), undefined, 'a definition that was not built is not started')
      equal(of(out, 'defect').length, 1, 'and that is reported')
      equal(
        logOf(out)?.handled,
        [{ ref: 's', kind: 'start', name: 'start', outcome: 'refused' }],
        'in a step that says the start was refused',
      )
    },
  },

  // holds: data.own-keys-only
  {
    name: 'only own enumerable keys are declarations, and a name from outside finds nothing inherited',
    run: (kernel) => {
      const ran: string[] = []
      const on: Record<string, Handler> = Object.create({ INHERITED: () => void ran.push('inherited') })
      on['OWN'] = () => void ran.push('own')
      on['SET'] = () => ({ data: { n: 1 } })
      Object.defineProperty(on, 'HIDDEN', { value: () => void ran.push('hidden'), enumerable: false })
      const state = define({ data: { n: 0 }, on, answers: { GET: () => 1 } })
      // A definition frozen by hand, whose handlers are its prototype's and not its own
      const heir: Def = Object.freeze(
        Object.create({ on: { INHERITED: () => void ran.push('a definition’s inherited') } }),
      )

      const b = bench(kernel)
      b.start('constructor', state)
      for (const type of ['INHERITED', 'HIDDEN', 'toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) {
        equal(logOf(b.event('constructor', type)), undefined, `an event named ${type} is handled by nothing`)
      }
      b.start('heir', heir)
      equal(b.read('heir')?.at, '', 'a definition with a prototype is started')
      equal(logOf(b.event('heir', 'INHERITED')), undefined, 'and what it inherits is no declaration')
      b.event('constructor', 'OWN')
      equal(ran, ['own'], 'only the handler the table itself declares ran')
      for (const name of ['toString', 'constructor', '__proto__']) {
        const [outcome] = answersTo(b.ask('constructor', name, name), name)
        ok(
          outcome !== undefined && !outcome.ok && outcome.failure.kind === 'unavailable',
          `an ask named ${name} is answered by nothing`,
        )
      }

      equal(b.read('toString'), undefined, 'an address nothing was started at reads as nothing')
      equal(b.read('__proto__'), undefined, 'whatever it is named')
      b.start('__proto__', state)
      equal(b.read('__proto__')?.data, { n: 0 }, 'a state runs at an address named __proto__')
      const snapshot = kernel.snapshot(b.config)
      ok(Object.getPrototypeOf(snapshot) === null, 'the map of running states has no prototype')
      equal(Object.keys(snapshot).sort(), ['__proto__', 'constructor', 'heir'], 'and holds what was started')
      const changed = logOf(b.event('__proto__', 'SET'))?.changed
      ok(
        changed !== undefined && Object.getPrototypeOf(changed) === null,
        'the map of what a step changed has no prototype',
      )
      equal(Object.keys(changed), ['__proto__'], 'and names what changed')
    },
  },

  // holds: data.frozen
  {
    name: 'what is read is frozen wherever it is read, and a move that is refused freezes nothing it was handed',
    run: (kernel) => {
      const bare: { inner: object } = Object.assign(Object.create(null), { inner: { x: 1 } })
      const handed = { list: [1] }
      let wrote = false
      const state = define({
        data: { n: 0, bag: given, handed: 0 },
        initial: (data) => {
          wrote = !throws(() => {
            ;(data as Record<string, unknown>)['n'] = 9
          })
          return 'a'
        },
        on: { MOVE: () => ({ at: 'nowhere', data: { handed } }) },
        states: { a: {} },
      })
      const b = bench(kernel)
      b.start('s', state, { bag: bare })
      ok(Object.isFrozen(bare) && Object.isFrozen(bare.inner), 'an object with no prototype is frozen through')
      equal([wrote, b.read('s')?.data['n']], [false, 0], 'what an initial chooses by cannot be written to')
      equal(of(b.event('s', 'MOVE'), 'defect').length, 1, 'a move to no state is refused')
      ok(!Object.isFrozen(handed) && !Object.isFrozen(handed.list), 'and what it was handed stays unfrozen')
      ok(Object.isFrozen(kernel.snapshot(b.config)), 'and a snapshot is frozen as each state in it is')
    },
  },
]
