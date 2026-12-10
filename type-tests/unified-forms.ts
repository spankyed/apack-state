// Unified `work`, shorthand `holds`, and key-less two-phase `answers`. Nothing here runs.
import { answered, defineNet, prepared, state, type HoldScope } from '../package/index.ts'

type AppNet = {
  here: {
    worker: {
      events: { type: 'TICK'; n: number } | { type: 'RESET' }
      asks: {
        SAVE: { args: { text: string }; answer: { bytes: number }; refuses: 'stale' }
        PING: { answer: string }
      }
    }
    log: { events: { type: 'LINE'; text: string } }
  }
  peers: {
    git: { events: { type: 'SYNC' }; asks: { STATUS: { answer: string } } }
  }
  views: {}
}

const appNet = defineNet<AppNet>({ peers: { git: true } })

type S = {
  data: { count: number; path: string }
  progress: { pct: number }
  states: { idle: {}; working: {} }
  initial: 'idle'
}

// 1. Unified `work`: default `cancel: 'abort'`, omitted `args` passes frozen `data` directly to `run`
export const abortWorkDefault = appNet.define('worker')<S>()({
  data: { count: 0, path: '/tmp/a' },
  initial: 'idle',
  work: (work) =>
    work({
      run: async (data, { progress, ask, signal }) => {
        data.count satisfies number
        data.path satisfies string
        void signal.aborted
        progress({ pct: 50 })
        const res = await ask('git', 'STATUS')
        return res.ok ? res.value.length : 0
      },
      progress: (update, { data }) => ({ data: { count: data.count + update.pct } }),
      done: (outcome) => ({ data: { count: outcome.ok ? outcome.value : 0 } }),
    }),
  states: { idle: {}, working: {} },
})

// Unified `work`: `cancel: 'abort'` allows omitting `done`, and explicit `args` narrows `run`'s input
export const abortWorkWithArgs = state<{ data: { id: string } }>()({
  data: { id: 'a' },
  work: (work) =>
    work({
      cancel: 'abort',
      args: (data) => ({ key: data.id }),
      run: async (input) => {
        input.key satisfies string
      },
    }),
})

// Unified `work`: `cancel: 'settle'` requires `done`
export const settleWork = state<{ data: { path: string }; states: { saving: {}; saved: {} }; initial: 'saving' }>()({
  data: { path: '/tmp/x' },
  initial: 'saving',
  states: {
    saving: {
      work: (work) =>
        work({
          cancel: 'settle',
          run: async (data) => data.path.length,
          done: (outcome) => (outcome.ok ? { at: 'saved' } : undefined),
        }),
    },
    saved: {},
  },
})

// Unified `work`: negative cases — single signature puts error directly on bad property
export const badWork = [
  state<{ data: { id: string } }>()({
    data: { id: 'a' },
    work: (work) =>
      // @ts-expect-error without args, run receives frozen state data, not a number
      work({
        run: async (wrong: number) => wrong,
      }),
  }),
  state<{ data: { id: string } }>()({
    data: { id: 'a' },
    work: (work) =>
      work({
        // @ts-expect-error cancel: 'settle' requires done
        cancel: 'settle',
        run: async () => 'done',
      }),
  }),
  state<{ data: { id: string } }>()({
    data: { id: 'a' },
    work: (work) =>
      work({
        // @ts-expect-error run parameter must match args return type
        args: (data) => data.id,
        run: async (wrong: number) => wrong,
      }),
  }),
]

// 2. Shorthand `holds`: multiple named holds, no redundant `onExit`, full `HoldScope` typing
export const shorthandHolds = appNet.define('worker')<S>()({
  data: { count: 0, path: '/tmp/a' },
  initial: 'idle',
  holds: (hold) => ({
    watcher: hold((scope) => {
      scope satisfies HoldScope<unknown, '', AppNet['here']['worker']['events'], never>
      scope.data.path satisfies string
      void scope.signal.aborted
      scope.raise({ type: 'TICK', n: 1 })
      scope.tell('log', { type: 'LINE', text: scope.data.path })
      scope.tell('git', { type: 'SYNC' })
      // @ts-expect-error HoldScope drops redundant onExit (use defer or return cleanup)
      void scope.onExit
      const cancelDefer = scope.defer(() => {})
      cancelDefer()
      return () => {}
    }),
    second: hold(({ defer }) => {
      defer(() => {})
    }),
    explicit: hold({
      args: (data) => data.path,
      acquire: (path) => ({ path }),
      release: (held) => void held.path,
    }),
  }),
  states: { idle: {}, working: {} },
})

// Regression: unannotated `args` combined with annotated `work`/`acquire`/`run` compiles across all builders
export const annotatedInputWithArgs = [
  state<{ data: { id: string } }>()({
    data: { id: 'a' },
    run: (run) =>
      run({
        args: (data) => data.id,
        work: (id: string) => id.length,
        done: (o) => {
          if (o.ok) o.value satisfies number
        },
      }),
    holds: (hold) => ({
      h: hold({
        args: (data) => data.id,
        acquire: (id: string) => ({ id }),
        release: (held) => void held.id,
      }),
    }),
  }),
  state<{ data: { id: string } }>()({
    data: { id: 'a' },
    write: (write) =>
      write({
        args: (data) => data.id,
        work: (id: string) => id.length,
        done: (o) => {
          if (o.ok) o.value satisfies number
        },
      }),
  }),
  state<{ data: { id: string } }>()({
    data: { id: 'a' },
    work: (work) =>
      work({
        args: (data) => data.id,
        run: (id: string) => id.length,
        done: (o) => {
          if (o.ok) o.value satisfies number
        },
      }),
  }),
]

// HoldBuilder omitted-args rejection and shorthand return-value rejection
export const badHold = state<{ data: { n: number } }>()({
  data: { n: 0 },
  holds: (hold) => ({
    // @ts-expect-error without args, acquire receives undefined, not a number
    h: hold({
      acquire: (wrong: number) => wrong,
      release: () => {},
    }),
    // @ts-expect-error shorthand hold cannot be async (must return cleanup function or undefined)
    a: hold(async () => {}),
    // @ts-expect-error shorthand hold cannot return a non-function value
    b: hold(() => 42),
  }),
})

// 3. Key-less two-phase `answers`: infers ask key `K` from property key without repeating `'SAVE'`
export const keylessAnswers = appNet.define('worker')<S>()({
  data: { count: 0, path: '/tmp/a' },
  initial: 'idle',
  answers: (answer) => ({
    SAVE: answer({
      prepare: (args, { data, refuse }) => {
        args.text satisfies string
        if (!args.text) throw refuse('stale', 'empty text')
        return prepared({ path: data.path, len: args.text.length }, { data: { count: data.count + 1 } })
      },
      work: async (input) => {
        input.path satisfies string
        input.len satisfies number
        return input.len
      },
      done: (outcome, { args, data }) => {
        args.text satisfies string
        return outcome.ok
          ? answered({ bytes: outcome.value }, { data: { count: data.count + outcome.value } })
          : { bytes: 0 }
      },
    }),
    PING: answer({
      work: async (input) => {
        input satisfies {}
        return 'pong'
      },
      done: (outcome) => (outcome.ok ? outcome.value : 'failed'),
    }),
  }),
  states: { idle: {}, working: {} },
})

// Key-less answers negative checks
export const badKeylessAnswers = appNet.define('worker')<S>()({
  data: { count: 0, path: '/tmp/a' },
  initial: 'idle',
  answers: (answer) => ({
    PING: answer({
      work: async () => 123,
      // @ts-expect-error PING must answer string, not number
      done: (outcome) => (outcome.ok ? outcome.value : 0),
    }),
  }),
  states: { idle: {}, working: {} },
})
