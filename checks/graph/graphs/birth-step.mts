// States whose own work ends or fails synchronously during their birth step.
import { state } from '../../src/index.ts'

/** Moves synchronously out of its initial child state during its birth step. */
export const instant = state<{ states: { boot: {}; done: {} } }, never>()({
  initial: 'boot',
  states: { boot: { run: () => ({ at: 'done' as const }) }, done: {} },
})

/** Fails synchronously out of its initial child state during its birth step. */
export const instantFailed = state<{ states: { boot: {}; upset: {} } }, never>()({
  initial: 'boot',
  states: {
    boot: {
      run: () => {
        throw new Error('sync boom')
      },
      failed: () => ({ at: 'upset' }),
    },
    upset: {},
  },
})

/** Moves synchronously from root `run` during its birth step. */
export const rootInstant = state<{ states: { boot: {}; done: {} } }, never>()({
  initial: 'boot',
  run: () => ({ at: 'done' as const }),
  states: { boot: {}, done: {} },
})
