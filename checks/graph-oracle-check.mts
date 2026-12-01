// The graph analyser held to the kernel over programs written from seeds (`checks/graph-oracle.mts`): each program is
// read strictly and run, and where the graph says it is complete, its initials and its moves name where the kernel
// went; where it says a state is never entered or that nothing arms a timer, the kernel did not enter it or arm it.
//
// A program that fails is shrunk, and named by its seed, its class (the constructs it is made of) and the program it
// shrank to. A class in `KNOWN` fails for a finding not yet fixed: it is listed with that finding and a program of it,
// and each listed program has to go on failing, so that the list comes down as the findings are fixed. A class that is
// not listed fails the check.
//
//   npx vitest run --project node checks/graph-oracle-check.mts
//   GRAPH_ORACLE_SEEDS=2000 npx vitest run --project node checks/graph-oracle-check.mts   (more seeds, by hand)
//   GRAPH_ORACLE_FIRST=1234 GRAPH_ORACLE_SEEDS=1 npx vitest …                              (one seed again)
import { ok, strictEqual } from 'node:assert'
import { run } from './checks.mts'
import {
  classOf,
  decode,
  encode,
  examine,
  fails,
  generate,
  type Program,
  type Seen,
  shown,
  shrink,
  SINKS,
} from './graph-oracle.mts'

/**
 * How many seeds a run reads. A seed costs what writing, compiling, reading and running one program does, and, where it
 * fails, what shrinking it does, which is most of it: the check spent 44s of CPU on 200 seeds, a fifth of them failing,
 * on an M-series Mac (2026-12-01). Each reading is of at most `READING` programs, a few seconds of CPU and far inside
 * `CPU_CEILING_MS`; `GRAPH_ORACLE_SEEDS` reads more by hand.
 */
const SEEDS = 200
const seeds = Number(process.env.GRAPH_ORACLE_SEEDS ?? SEEDS)
/** How many failing programs are shrunk before the rest. */
const FIRST_FEW = 8
const first = Number(process.env.GRAPH_ORACLE_FIRST ?? 1)

/**
 * The classes known to fail: the finding each tracks, a seed it was found at, and the program that seed shrank to.
 * F7–F13 are the review's findings, each a construct whose value the analyser reads by its type: F7 an unfollowed call
 * (a: an array of functions, b: `new`, c: `.call`, e: a factory's closure, f: a Proxy), F8 a tagged template, F10 a
 * write through another name (b: a wider type), F12 `__proto__` in a literal, F13 a field of a literal written outside
 * it and read through `this`. The others were found by this check:
 * - F7, through `.bind` (`F7 bind`) and `Object.assign` (`F7 assign`), two more unfollowed calls read by their type;
 * - F10, through `Object.assign` (`F10 assign`), one more write the reading does not see;
 * - N1: an `initial` given as a value, not a function, is read by its type: `initial: 'c' as string as 'a'`;
 * - N2: what `arm` is given is read by its type: `arm('v' as string as 'u')`;
 * - N3: a binding destructured from an object is read by its type: `const { x } = o`, where `o.x` is a cast;
 * - N4: what `Object.freeze` is given is read by its type;
 * - N5: an object passed inside a literal argument under another name (`f({ inner: same })`, `const same = o`).
 */
const KNOWN: ReadonlyArray<readonly [finding: string, seed: number, program: string]> = [
  ['F7a', 28, 'move root y0 resultHelper.3(at(lie{c>b}))'],
  ['F7b', 95, 'move root x0 resultClass.0(lie{c>a})'],
  ['F7c', 290, 'move root y1 resultHelper.1(at(lie{c>a}))'],
  ['F7e', 1901, 'move root y1 resultHelper.4(at(lie{c>b}))'],
  ['F7f', 181, 'move root y0 at(destructureO.0(objectProxy{b}(object.0(lit{c}, lit{c}))))'],
  ['F7f', 1091, 'move root x1 resultClass.0(proxy{c}(lit{a}))'],
  ['F7f', 596, 'move root x0 resultProxy{c}(at(lie{c>b}))'],
  ['F7f', 112, 'move root y1 resultProxy{c}(at(lit{b}))'],
  ['F7 bind', 1427, 'move root x0 resultHelper.2(at(lie{c>b}))'],
  ['F7 assign', 572, 'move root y1 resultSpread.1(at(lie{c>a}))'],
  ['F7 assign', 714, 'move root x0 resultSpread.1(at(thisRead.2{c}(lit{a})))'],
  ['F8', 758, 'move root y1 at(tagged(lie{b>c}))'],
  ['F8', 588, 'move root y1 at(tagged(thisRead.2{c}(lit{a})))'],
  ['F10b', 22, 'move root x1 resultLyingWrite.0{c}(at(lit{b}))'],
  ['F10 assign', 971, 'move root y0 resultWrite.1(at(lit{a}), lie{b>a})'],
  ['F12', 445, 'move root x1 resultProto(lie{b>a})'],
  ['F13', 34, 'move root x1 resultThis.1{c}(lie{c>a})'],
  ['F13', 825, 'move root x1 resultThis.1{b}(lit{c})'],
  ['F13', 26, 'move root y1 resultThis.2{c}(lie{c>b})'],
  ['F13', 455, 'move root y0 resultThis.2{b}(lit{c})'],
  ['N1', 7, 'initial name y0 lie{c>a}'],
  ['N1', 94, 'initial name y0 evalWrite.0{b}(lit{a})'],
  ['N1', 518, 'initial name x1 proxy{a}(lit{c})'],
  ['N1', 571, 'initial name y0 thisRead.1{b}(lit{a})'],
  ['N1', 426, 'initial name x1 thisRead.2{a}(lit{c})'],
  ['N1', 1350, 'initial name y0 passed.0(lyingWrite.0{b}(object.0(lit{a}, lit{a})))'],
  ['N1', 1373, 'initial name y1 destructureO.0(lyingWrite.0{b}(object.0(lit{a}, lit{b})))'],
  ['N2', 3, 'arm root x1 lie{v>u}'],
  ['N2', 1902, 'arm root y0 evalWrite.0{u}(lit{v})'],
  ['N2', 1061, 'arm root y1 proxy{v}(lit{u})'],
  ['N2', 1052, 'arm root y1 thisRead.1{v}(lit{u})'],
  ['N2', 833, 'arm root x0 thisRead.2{v}(lit{u})'],
  ['N2', 268, 'arm root y0 read.0(objectProxy{v}(object.0(lit{u}, lit{u})))'],
  ['N2', 493, 'arm root x1 read.0(lyingWrite.0{v}(object.0(lit{u}, lit{u})))'],
  ['N2', 300, 'arm root y0 destructureO.0(objectProxy{v}(object.0(lit{u}, lit{u})))'],
  ['N2', 891, 'arm root y1 destructureO.1(objectProxy{u}(object.0(lit{u}, lit{v})))'],
  ['N3', 219, 'move root x1 at(destructureO.0(object.0(lie{b>c}, lit{b})))'],
  ['N3', 163, 'move root x0 at(destructureO.1(object.0(lit{b}, lie{b>a})))'],
  ['N3', 1395, 'move root x1 at(destructureO.0(write.0(object.0(lit{b}, lit{c}), lie{c>b})))'],
  ['N3', 1863, 'move root y1 at(destructureO.1(lyingWrite.1{c}(object.0(lit{a}, lit{a}))))'],
  ['N3', 1465, 'move root y0 at(destructureO.1(lyingWrite.3{b}(object.0(lit{c}, lit{a}))))'],
  ['N4', 37, 'move root x0 at(passed.0(object.2(lie{b>a}, lit{c})))'],
  ['N4', 155, 'move root y0 at(read.1(object.2(lit{c}, lie{b>c})))'],
  ['N5', 1203, 'move root x1 at(passed.2(alias.0(object.0(lit{b}, lie{b>c}))))'],
]
const known = new Map(KNOWN.map(([finding, , program]) => [classOf(decode(program)), finding]))

/** What a failure says of a program: why it failed, and the program as a reader would write it. */
const said = (program: Program, seen: Seen | undefined): string => {
  const what = !seen
    ? 'not read'
    : seen.kind !== 'read'
      ? `${seen.kind}: ${seen.why}`
      : (seen.unsound ??
        `read as the kernel runs it (at ${seen.ran.at}, armed ${seen.ran.armed.join(', ') || 'nothing'})`)
  return `${what}\n  ${encode(program)}\n${shown(program)}`
}

await run([
  [
    'each class known to fail is listed once, and still fails: one that is fixed comes off the list',
    async () => {
      strictEqual(known.size, KNOWN.length, 'a class is listed once')
      const programs = KNOWN.map(([, , program]) => decode(program))
      const seen = await examine(programs)
      const fixed = KNOWN.flatMap(([finding, seed], i) =>
        fails(seen[i]!)
          ? []
          : [`${finding} (seed ${seed}) no longer fails; take it off KNOWN: ${said(programs[i]!, seen[i])}`],
      )
      strictEqual(fixed.length, 0, fixed.join('\n\n'))
    },
  ],
  [
    `the programs of seeds ${first} to ${first + seeds - 1} are read as the kernel runs them, but for the classes known to fail`,
    async () => {
      const programs = Array.from({ length: seeds }, (_, i) => generate(first + i))
      const seen = await examine(programs)
      // Every program the generator writes compiles: one that does not is not read, and is a generator to fix.
      const discarded = seen.flatMap((one, i) =>
        one.kind === 'not compiled' ? [`seed ${first + i}: ${one.why}\n${shown(programs[i]!)}`] : [],
      )
      strictEqual(discarded.length, 0, `programs that do not compile:\n${discarded.join('\n\n')}`)
      // What the check looked at: complete graphs of each thing a name reaches, where enough seeds are read to have one.
      if (seeds >= SEEDS)
        for (const sink of SINKS)
          ok(
            seen.some((one, i) => programs[i]!.sink === sink && one.kind === 'read' && one.graph.complete),
            `no ${sink} program was read complete`,
          )
      const failing = seen.flatMap((one, i) => (fails(one) ? [i] : []))
      // The first few are shrunk on their own, and a class among them that is not known fails the case before the rest
      // are shrunk: a change that makes many programs fail anew is told from the classes known by a few of them.
      for (const some of [failing.slice(0, FIRST_FEW), failing.slice(FIRST_FEW)]) {
        const small = await shrink(some.map((i) => programs[i]!))
        const again = await examine(small)
        const unknown = some.flatMap((i, j) =>
          known.has(classOf(small[j]!))
            ? []
            : [`seed ${first + i}, class ${classOf(small[j]!)}: ${said(small[j]!, again[j])}`],
        )
        strictEqual(unknown.length, 0, `failing, and of no class known to fail:\n\n${unknown.join('\n\n')}`)
      }
    },
  ],
])
