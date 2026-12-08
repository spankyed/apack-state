// The graph analyser held to the kernel over programs written from seeds (`checks/graph/graph-oracle.mts`), by its
// contract: a graph that says it is complete names everything the kernel does, provided the program's values are what
// their declared types say.
//
// The honest grammar keeps them so: each of its programs is read strictly and run on the reference kernel, the work of
// each call it launches settled, and where the graph says it is complete, its initials and its moves name where the
// kernel went, a move back to where it was, an `entered`'s, one with an edit of a draft and a call's `done` among them,
// and its timers and calls those the kernel armed and launched; where it says a state is never entered, that nothing
// arms a timer or that nothing calls a call, the kernel did not enter it, arm it or launch it. The kernel refuses none
// of them: what an honest program gives it is a state's, a timer's or a call's name. The whole grammar adds the
// constructs that lie (`LIES`): the analyser reads each without throwing, a graph that does not name what the kernel
// did is only ever one of a program that lies, and one the kernel refuses gave it what names no state, timer or call
// (`KERNEL_REFUSED_THE_NAME`), and lies.
//
// A program that fails is shrunk, and named by its seed, its class (the constructs it is made of) and the program it
// shrank to. A class in `KNOWN` fails for a finding not yet fixed: it is listed with that finding and a program of it,
// and each listed program has to go on failing, so that the list comes down as the findings are fixed. A class that is
// not listed fails the check.
//
//   node --test checks/graph/graph-oracle.test.mts
//   GRAPH_ORACLE_SEEDS=2000 node --test checks/graph/graph-oracle.test.mts   (more seeds, by hand)
//   GRAPH_ORACLE_FIRST=1234 GRAPH_ORACLE_SEEDS=1 node --test …                 (one seed again)
import { ok, strictEqual } from 'node:assert'
import { run } from './cases.mts'
import {
  CALL_KINDS,
  classOf,
  decode,
  encode,
  examine,
  fails,
  generate,
  isHonest,
  KERNEL_REFUSED_THE_NAME,
  type Program,
  type Seen,
  shown,
  shrink,
  SINKS,
} from './graph-oracle.mts'

/**
 * How many seeds a run reads, of each grammar. A seed costs what writing, compiling, reading and running one program
 * does, and, where it fails, what shrinking it does. Each reading is of at most `READING` programs, a few seconds of CPU
 * and far inside `CPU_CEILING_MS`; `GRAPH_ORACLE_SEEDS` reads more by hand.
 */
const SEEDS = 200
const seeds = Number(process.env.GRAPH_ORACLE_SEEDS ?? SEEDS)
/** How many failing programs are shrunk before the rest. */
const FIRST_FEW = 8
const first = Number(process.env.GRAPH_ORACLE_FIRST ?? 1)

/**
 * The classes of the honest grammar known to fail: the finding each tracks, a seed it was found at, and the program
 * that seed shrank to. None is listed: each class this check has found reads as the kernel runs it.
 */
const KNOWN: ReadonlyArray<readonly [finding: string, seed: number, program: string]> = []
const known = new Map(KNOWN.map(([finding, , program]) => [classOf(decode(program)), finding]))

/** What a failure says of a program: why it failed, and the program as a reader would write it. */
const said = (program: Program, seen: Seen | undefined): string => {
  const what = !seen
    ? 'not read'
    : seen.kind !== 'read'
      ? `${seen.kind}: ${seen.why}`
      : (seen.unsound?.said ??
        `read as the kernel runs it (at ${seen.ran.at}, armed ${seen.ran.armed.join(', ') || 'nothing'}, called ${seen.ran.called.join(', ') || 'nothing'})`)
  return `${what}\n  ${encode(program)}\n${shown(program)}`
}

/**
 * How many programs the kernel refused, each for the name it was given (`KERNEL_REFUSED_THE_NAME`) by a program that
 * lies: of the honest grammar, none is refused.
 */
const refusals = (programs: readonly Program[], seen: readonly Seen[]): number => {
  const refused = seen.flatMap((one, i) => (one.kind === 'refused' ? [{ i, why: one.why }] : []))
  const wrong = refused.flatMap(({ i, why }) =>
    isHonest(programs[i]!) || !KERNEL_REFUSED_THE_NAME.test(why)
      ? [`seed ${first + i}: ${why}\n${shown(programs[i]!)}`]
      : [],
  )
  strictEqual(wrong.length, 0, `refused, and not for a name a lie gave:\n\n${wrong.join('\n\n')}`)
  return refused.length
}

/** Every program written compiles: one that does not is not read, and is a generator to fix. */
const compiled = (programs: readonly Program[], seen: readonly Seen[]): void => {
  const discarded = seen.flatMap((one, i) =>
    one.kind === 'not compiled' ? [`seed ${first + i}: ${one.why}\n${shown(programs[i]!)}`] : [],
  )
  strictEqual(discarded.length, 0, `programs that do not compile:\n${discarded.join('\n\n')}`)
}

run([
  [
    'each class known to fail is listed once, and still fails: one that is fixed comes off the list',
    async () => {
      strictEqual(known.size, KNOWN.length, 'a class is listed once')
      const programs = KNOWN.map(([, , program]) => decode(program))
      ok(programs.every(isHonest), 'a class known to fail is of the honest grammar')
      const seen = await examine(programs)
      const fixed = KNOWN.flatMap(([finding, seed], i) =>
        fails(seen[i]!)
          ? []
          : [`${finding} (seed ${seed}) no longer fails; take it off KNOWN: ${said(programs[i]!, seen[i])}`],
      )
      strictEqual(fixed.length, 0, fixed.join('\n\n'))
    },
  ],
  // holds: graph.complete-names-every-move
  // holds: graph.dead-is-said
  [
    `the honest programs of seeds ${first} to ${first + seeds - 1} are read as the kernel runs them, but for the classes known to fail`,
    async () => {
      const programs = Array.from({ length: seeds }, (_, i) => generate(first + i, true))
      ok(programs.every(isHonest), 'the honest grammar writes no construct that lies')
      const seen = await examine(programs)
      compiled(programs, seen)
      strictEqual(refusals(programs, seen), 0, 'an honest program gives the kernel a state')
      // What the check looked at: complete graphs of each thing a name reaches, where enough seeds are read to have one.
      if (seeds >= SEEDS) {
        for (const sink of SINKS)
          ok(
            seen.some((one, i) => programs[i]!.sink === sink && one.kind === 'read' && one.graph.complete),
            `no ${sink} program was read complete`,
          )
        // And of calls: each kind, of work its own and of an ask, run to its `done`'s move, a call said never called
        // with the state only its `done` enters, and a `call` handed on, which the graph says it could not read.
        for (const kind of CALL_KINDS)
          for (const ask of [false, true])
            ok(
              seen.some(
                (one, i) =>
                  programs[i]!.calls?.kind === kind &&
                  programs[i]!.calls?.ask === ask &&
                  one.kind === 'read' &&
                  one.graph.complete &&
                  one.ran.done.length > 0,
              ),
              `no ${ask ? 'ask ' : ''}${kind} call was read complete and run to its done`,
            )
        ok(
          seen.some(
            (one) =>
              one.kind === 'read' &&
              one.graph.complete &&
              one.graph.findings.some((f) => /^nothing calls \w+, so nothing enters \w+$/.test(f.message)),
          ),
          'no call was said never called, with the state only it enters',
        )
        ok(
          seen.some(
            (one, i) =>
              programs[i]!.calls?.handed === true &&
              one.kind === 'read' &&
              one.ran.called.length > 0 &&
              one.graph.findings.some((f) => /which calls .* calls$/.test(f.message)),
          ),
          'no call handed on was run and said not read',
        )
        // And of the door's forms: an `entered` that moves, and a move that comes with an edit of a draft, each run and
        // read complete.
        for (const [form, is] of [
          ['entered', (program: Program) => program.install === 'entered'],
          ['draft', (program: Program) => program.draft === true],
        ] as const)
          ok(
            seen.some(
              (one, i) =>
                programs[i]!.sink === 'move' &&
                is(programs[i]!) &&
                one.kind === 'read' &&
                one.graph.complete &&
                one.ran.moved,
            ),
            `no ${form} program was read complete and moved`,
          )
      }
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
  [
    `of the programs of seeds ${first} to ${first + seeds - 1}, the analyser reads each, and one whose graph does not name the state the kernel went to, the timer it armed or the call it launched lies`,
    async () => {
      const programs = Array.from({ length: seeds }, (_, i) => generate(first + i))
      const seen = await examine(programs)
      compiled(programs, seen)
      refusals(programs, seen)
      const threw = seen.flatMap((one, i) =>
        one.kind === 'analyser threw' ? [`seed ${first + i}: ${said(programs[i]!, one)}`] : [],
      )
      strictEqual(threw.length, 0, `the analyser threw:\n\n${threw.join('\n\n')}`)
      const wrong = seen.flatMap((one, i) => (fails(one) ? [i] : []))
      // What the check looked at: programs that lie, where enough seeds are read to have them, some read wrong.
      if (seeds >= SEEDS) {
        ok(
          programs.some((program) => !isHonest(program)),
          'no program of the whole grammar lies',
        )
        ok(wrong.length > 0, 'no program was read other than the kernel ran it')
      }
      // Every one read wrong lies: an honest one read wrong is the case above's to find.
      const honestWrong = wrong
        .filter((i) => isHonest(programs[i]!))
        .map((i) => `seed ${first + i}: ${said(programs[i]!, seen[i])}`)
      strictEqual(honestWrong.length, 0, `honest programs read wrong:\n\n${honestWrong.join('\n\n')}`)
    },
  ],
])
