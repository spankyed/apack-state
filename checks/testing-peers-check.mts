// Zero-peer loading and missing-peer diagnostics for `@apackdev/state/testing`.
//
//   npx vitest run testing-peers
import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'node:assert'
import { vi } from 'vitest'
import { run } from './checks.mts'
import { state, system } from '../src/index.ts'

const counter = state<{ data: { count: number } }, { type: 'ADD' }>()({
  data: { count: 0 },
  on: { ADD: (_, { data }) => ({ data: { count: data.count + 1 } }) },
})

const assertMissingPeer = (error: unknown, caller: string, peer: string, cause: unknown): boolean => {
  ok(error instanceof Error, String(error))
  strictEqual(error.message, `${caller} requires the optional peer '${peer}'. Install '${peer}' to use it.`)
  ok(error.cause instanceof Error, String(error.cause))
  strictEqual(error.cause.cause, cause)
  return true
}

await run([
  [
    'zero-peer helpers work when @apackdev/link and @apackdev/orderings fail to load, and peer helpers explain what to install',
    async () => {
      const linkCause = new Error('cannot find @apackdev/link')
      const orderingsCause = new Error('cannot find @apackdev/orderings')
      vi.resetModules()
      vi.doMock('@apackdev/link', () => {
        throw linkCause
      })
      vi.doMock('@apackdev/orderings', () => {
        throw orderingsCause
      })
      try {
        const testing = await import('../src/testing.ts')

        // Zero-peer helpers: defectGuard, waitFor, and onSchedule work with neither optional peer installed.
        using guard = testing.defectGuard()
        using sys = system({ side: 'window', onDefect: guard.onDefect })
        const handle = sys.start('counter', counter)
        const reached = testing.waitFor(sys, handle, (value) => value.data.count === 1)
        sys.send(handle, { type: 'ADD' })
        strictEqual((await reached).data.count, 1)

        const scheduled: string[] = []
        const clock = {
          now: () => 0,
          monotonic: () => 0,
          after: () => () => {},
          sleep: () => Promise.resolve(),
        }
        const wired = testing.onSchedule(
          {
            later: (lane, runTask) => {
              scheduled.push(lane.label)
              runTask()
            },
            does: () => {},
            work: <T,>(_label: string, value: T) => Promise.resolve(value),
            breaks: (_label: string, error: Error) => Promise.reject(error),
            outside: () => () => {},
            resource: () => ({}) as never,
            read: () => {},
            write: () => {},
            clock,
          },
          'win',
        )
        wired.frame(() => {
          scheduled.push('ran')
        })
        deepStrictEqual(scheduled, ["win's frame", 'ran'])
        strictEqual(wired.clock, clock)

        // connect() fails synchronously with an actionable message and cause naming @apackdev/link.
        using backend = system({ side: 'backend', onDefect: guard.onDefect })
        throws(
          () => testing.connect(sys, backend),
          (error: unknown) => assertMissingPeer(error, 'connect()', '@apackdev/link', linkCause),
        )

        // Every @apackdev/orderings helper rejects with an actionable message and cause naming @apackdev/orderings.
        const noop = () => () => {}
        await rejects(testing.explore(noop), (error: unknown) =>
          assertMissingPeer(error, 'explore()', '@apackdev/orderings', orderingsCause),
        )
        await rejects(testing.sample(noop, { seed: 1, runs: 1 }), (error: unknown) =>
          assertMissingPeer(error, 'sample()', '@apackdev/orderings', orderingsCause),
        )
        await rejects(testing.replay(noop, []), (error: unknown) =>
          assertMissingPeer(error, 'replay()', '@apackdev/orderings', orderingsCause),
        )
        await rejects(testing.everyOrder(noop), (error: unknown) =>
          assertMissingPeer(error, 'everyOrder()', '@apackdev/orderings', orderingsCause),
        )
        await rejects(
          testing.fromEvents({
            state: counter,
            events: { ADD: () => ({ type: 'ADD' }) },
            always: () => {},
            steps: 1,
            runs: 1,
            seed: 1,
          }),
          (error: unknown) => assertMissingPeer(error, 'fromEvents()', '@apackdev/orderings', orderingsCause),
        )
        await rejects(testing.inspectOrder(noop), (error: unknown) =>
          assertMissingPeer(error, 'inspectOrder()', '@apackdev/orderings', orderingsCause),
        )
      } finally {
        vi.doUnmock('@apackdev/link')
        vi.doUnmock('@apackdev/orderings')
        vi.resetModules()
      }
    },
  ],
])
