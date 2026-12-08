// States that move for each reason a state can: an event, a timer, a view, what a read reports on the way and how it
// ended, how its own work and its own write ended, what it holds being acquired or not, an event it raised, and an ask
// it answered, at once, once its work ended and once what it awaited settled, with its value or its failure, and again
// after it awaited more. Their builders are written in each way one can be read: an arrow that is its table or its
// call, an arrow with a body, a method and a function, and one with a table for each way it returns.
import { answered, stateIn } from '../../../package/index.ts'

type Asks = {
  SHIFT: { args: {}; answer: string }
  LATER: { args: {}; answer: string }
}
type Net = {
  here: { shifting: { events: never; asks: Asks } }
  peers: {}
  views: { docs: { count: { args: undefined; rows: number } } }
}
const state = stateIn<Net>()
const early: boolean = new Date(0).getTime() === 0

/** Moves when it is sent something, and when the timer that arms expires. */
export const sent = state<
  { arms: { patience: 'single' }; states: { idle: {}; waiting: {}; late: {} } },
  { type: 'WAIT' }
>()({
  initial: 'idle',
  arms: ({ single }) => ({ patience: single({ after: 50, expired: () => ({ at: 'late' }) }) }),
  states: {
    idle: {
      on: {
        WAIT: (_, { arm }) => {
          arm('patience')
          return { at: 'waiting' }
        },
      },
    },
    waiting: {},
    late: {},
  },
})
/** Moves when the view it follows says something. */
export const viewing = state<{ states: { waiting: {}; seen: {} } }>()({
  initial: 'waiting',
  follows(follow) {
    return { docs: follow({ feature: 'docs', view: 'count', updated: () => ({ at: 'seen' }) }) }
  },
  states: { waiting: {}, seen: {} },
})
/** Moves when what it reads says how far it has got, and again when the read ends. */
export const reading = state<{ states: { idle: {}; hearing: {}; heard: {} } }>()({
  initial: 'idle',
  loads: function (load) {
    return {
      slow: load({
        work: async (_: undefined, { progress }) => {
          progress('half')
          await Promise.resolve()
          return 'done'
        },
        progress: (said: string) => (said === 'half' ? { at: 'hearing' } : undefined),
        done: () => ({ at: 'heard' }),
      }),
    }
  },
  states: { idle: {}, hearing: {}, heard: {} },
})
/** Moves when its work ends. */
export const resting = state<{ states: { busy: {}; rested: {} } }>()({
  initial: 'busy',
  states: {
    busy: {
      run: (run) => {
        const work = async (): Promise<number> => 1
        return run({ work, done: () => ({ at: 'rested' }) })
      },
    },
    rested: {},
  },
})
/** Moves when its work fails. */
export const breaking = state<{ states: { busy: {}; upset: {} } }>()({
  initial: 'busy',
  states: {
    busy: {
      run: (run) =>
        run({
          work: async () => {
            throw new Error('it broke')
          },
          done: (outcome) => (outcome.ok ? undefined : { at: 'upset' }),
        }),
    },
    upset: {},
  },
})
/** Moves when its write ends. */
export const writing = state<{ states: { saving: {}; saved: {} } }>()({
  initial: 'saving',
  states: {
    saving: {
      write(write) {
        return write({ work: async () => 1, done: () => ({ at: 'saved' }) })
      },
    },
    saved: {},
  },
})
/** Moves when what it holds is acquired, and when what it then holds reports. */
export const holding = state<{ states: { taking: {}; held: {}; told: {} } }, never, {}, { type: 'TOLD' }>()({
  initial: 'taking',
  internal: { TOLD: () => ({ at: 'told' }) },
  states: {
    taking: {
      holds: (hold) => {
        return { lock: hold({ acquire: () => 1, release: () => undefined, acquired: () => ({ at: 'held' }) }) }
      },
    },
    held: {
      holds: (hold) => ({
        bell: hold({
          acquire: (_: undefined, { report }) => {
            report({ type: 'TOLD' })
            return 1
          },
          release: () => undefined,
        }),
      }),
    },
    told: {},
  },
})
/** Moves when what it would hold is not acquired. */
export const refused = state<{ states: { taking: {}; without: {} } }>()({
  initial: 'taking',
  states: {
    taking: {
      holds: (hold) => ({
        lock: hold({
          acquire: () => {
            throw new Error('taken')
          },
          release: () => undefined,
          failed: () => ({ at: 'without' }),
        }),
      }),
    },
    without: {},
  },
})
/** Moves as it answers: at once, and once the work of its answer ends. */
export const shifting = state<{ states: { idle: {}; shifted: {}; later: {} } }, never, Asks>()({
  initial: 'idle',
  answers(answer) {
    const later = async (): Promise<string> => {
      await Promise.resolve()
      return 'ok'
    }
    if (early)
      return {
        SHIFT: () => answered('ok', { at: 'shifted' }),
        LATER: answer('LATER', { work: later, done: () => answered('ok', { at: 'later' }) }),
      }
    return {
      SHIFT: () => answered('ok', { at: 'shifted' }),
      LATER: answer('LATER', { work: later, done: () => answered('ok', { at: 'later' }) }),
    }
  },
  states: { idle: {}, shifted: {}, later: {} },
})

type Awaited = {
  AWAIT: { args: {}; answer: string }
  FAIL: { args: {}; answer: string }
  CHAIN: { args: {}; answer: string }
}
/** Moves as what its answers await settles: its value, its failure, and what it awaits after that. */
export const awaiting = state<{ states: { idle: {}; got: {}; lost: {}; again: {} } }, never, Awaited>()({
  initial: 'idle',
  answers: {
    AWAIT: (_, { awaits }) =>
      awaits(
        async () => 1,
        (value) => answered(`${value}`, { at: 'got' }),
      ),
    FAIL: (_, { awaits }) =>
      awaits(
        async (): Promise<string> => {
          throw new Error('lost')
        },
        undefined,
        () => answered('lost', { at: 'lost' }),
      ),
    CHAIN: (_, { awaits }) =>
      awaits(
        async () => 1,
        (_value, { awaits: more }) =>
          more(
            async () => 2,
            () => answered('again', { at: 'again' }),
          ),
      ),
  },
  states: { idle: {}, got: {}, lost: {}, again: {} },
})
