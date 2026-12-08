// The cases of a graph check file, each a test of its own under its name, in the order given.
import { test } from 'node:test'

export const run = (cases: ReadonlyArray<readonly [string, () => unknown]>): void => {
  for (const [name, body] of cases) test(name, async () => void (await body()))
}
