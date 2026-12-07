// What comes back for something its state no longer holds, and the timers a state declares.
import { define } from '../contract/index.ts'
import { equal, ok } from '../conformance/expect.ts'
import { before, event, every, has, kind, numbers, when, type Model } from './kit.ts'

/** Work, a timer and something held each come back before or after their state is left. */
export const stale: Model['run'] = (kernel) =>
  every(kernel, {}, (w, schedule) => {
    const seen: string[] = []
    const state = define({
      initial: 'a',
      states: {
        a: {
          setup: ({ arm }) => arm('t'),
          arms: { t: { after: 5, expired: ({ at }) => void seen.push(`expired at ${at}`) } },
          run: { work: () => 'gave', done: (_outcome, { at }) => void seen.push(`done at ${at}`) },
          holds: {
            h: {
              acquire: () => 'held',
              release: () => {},
              acquired: ({ at }) => void seen.push(`acquired at ${at}`),
            },
          },
          on: { LEAVE: () => ({ at: 'b' }) },
        },
        b: {},
      },
    })
    w.start('s', state)
    schedule.does('user', ['leaves', () => w.event('s', 'LEAVE')])
    return () => {
      const left = when(w, event('LEAVE'))
      const came = { done: kind('settled'), expired: kind('expired'), acquired: kind('acquired') } as const
      for (const [what, is] of Object.entries(came)) {
        const at = when(w, is)
        ok(at >= 0, `the ${what} came`)
        const live = before(at, left)
        equal(seen.includes(`${what} at a`), live, `its handler ran only where it came while its state was active`)
        equal(has(w.took[at], 'log'), live, 'and it took a step only then')
      }
      ok(
        seen.every((line) => line.endsWith(' at a')),
        'no handler ran for a state that was not active',
      )
      const taken = numbers(w)
      equal(
        taken,
        taken.map((_number, at) => at + 1),
        'and no step number was used by what took no step',
      )
      ok(w.idle(), 'nothing is owed at rest')
    }
  })

/** A timer set by a handler under the state that declares it, with that state left or not before it expires. */
export const timers: Model['run'] = async (kernel) => {
  const declared = await every(kernel, {}, (w, schedule) => {
    const rang: string[] = []
    const state = define({
      initial: 'outer',
      states: {
        outer: {
          arms: { t: { after: 5, expired: ({ at }) => void rang.push(at) } },
          initial: 'x',
          states: {
            x: { on: { ARM: (_event, { arm }) => arm('t'), NEXT: () => ({ at: 'outer.y' }) } },
            y: {},
          },
          on: { OUT: () => ({ at: 'idle' }) },
        },
        idle: {},
      },
    })
    w.start('s', state)
    schedule.does('inner', ['arms', () => w.event('s', 'ARM')], ['moves on', () => w.event('s', 'NEXT')])
    schedule.does('outer', ['leaves', () => w.event('s', 'OUT')])
    return () => {
      const [armed, out, expired] = [when(w, event('ARM')), when(w, event('OUT')), when(w, kind('expired'))]
      // Set under the state that declares it, it outlives the inner state whose handler set it
      const live = before(armed, out) && before(expired, out)
      equal(rang.length, live ? 1 : 0, 'it is handled once where it expired before its state was left, and never after')
      ok(
        rang.every((at) => at.startsWith('outer')),
        'and only while that state is active',
      )
      equal(w.of('untimer').length, before(armed, out) && !live ? 1 : 0, 'leaving its state takes back one still set')
    }
  })
  const again = await every(kernel, {}, (w, schedule) => {
    let rang = 0
    const state = define({
      initial: 'a',
      states: {
        a: {
          setup: ({ arm }) => arm('t'),
          arms: { t: { after: 5, expired: () => void rang++ } },
          on: { AGAIN: () => ({ at: 'a' }), RESET: (_event, { arm }) => arm('t') },
        },
      },
    })
    w.start('s', state)
    schedule.does('user', ['enters again', () => w.event('s', 'AGAIN')], ['sets again', () => w.event('s', 'RESET')])
    return () => {
      // Every timer that was set expires, taken back or not: one is handled only if it was set when it did
      const set = new Set<number>()
      let handled = 0
      for (const took of w.took) {
        if (took.input.kind === 'expired') {
          equal(has(took, 'log'), set.has(took.input.timer), 'an expiry is handled only for a timer that is set')
          if (set.delete(took.input.timer)) handled += 1
        }
        for (const output of took.outputs) {
          if (output.kind === 'timer') set.add(output.timer)
          if (output.kind === 'untimer') set.delete(output.timer)
        }
      }
      equal(w.of('timer').length, 3, 'entering again and setting again each set it anew')
      equal(w.of('untimer').length + handled, 3, 'each was taken back or handled, and none both')
      equal(rang, handled, 'and its handler ran once for each that was handled')
      ok(rang >= 1, 'the last one set is always handled')
    }
  })
  return declared + again
}
