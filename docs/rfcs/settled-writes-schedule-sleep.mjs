// What a schedule armed the way apack's brain arms one does across a night's sleep. Beside
// docs/rfcs/settled-writes.md (section 11.5, "A schedule names a time of day"). It drives the `TestClock` of a built
// `@apackdev/clock`, whose checkout is the one argument:
//
//   node docs/rfcs/settled-writes-schedule-sleep.mjs /path/to/apack-clock
//
// Written against apack-clock at `5ead3a1` and apack at `monorepo@1b6afd4107`.
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const checkout = process.argv[2]
if (!checkout) throw new Error('Pass the path of a built apack-clock checkout')
const { TestClock } = await import(pathToFileURL(resolve(checkout, 'dist/testing.js')).href)

const HOUR = 3_600_000
const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16)
const armedAt = Date.UTC(2026, 11, 7, 22, 0)
const target = Date.UTC(2026, 11, 8, 9, 0) // the schedule's next time

const test = new TestClock({ wall: armedAt })
let fired
// flow-system.ts arms `armDelayFor(targetAt, now)`, the target less the time it is, and the kernel passes that
// duration to `clock.after`.
test.clock.after(target - test.clock.now(), () => {
  fired = test.clock.now()
})
await test.advance(1 * HOUR) // 23:00
test.suspend() // the machine sleeps, and the host says so
await test.advance(9 * HOUR) // 08:00
test.resume()
await test.advance(1 * HOUR) // 09:00
const atTarget = fired === undefined ? 'not fired' : `fired at ${hhmm(fired)}`
await test.drain()
test.close()

const late = (fired - target) / HOUR
console.log(`due ${hhmm(target)}; at ${hhmm(target)}: ${atTarget}; fired at ${hhmm(fired)}, ${late} h late`)
if (fired - target !== 9 * HOUR) throw new Error('Expected the schedule to be late by the length of the sleep')
