// The graph analyser set beside the one it replaced, over the honest programs of `checks/graph-oracle.mts`: each is read
// by both, strictly, and run on the kernel, and every program the two read differently is said, with which is the more
// precise and whether each names what the kernel did. Run by hand; it is a reading, not a check:
//
//   npx tsx checks/graph-differential.mts [first seed] [seeds] [reference]
//
// The reference is a git revision (by default `origin/master`), whose `src/` is taken from git into a directory of its
// own and loaded from there, or a directory holding a `src/graph.ts` of its own (a checkout or a copy), loaded as it is.
// It exits 1 where the reader here is less precise than the reference on a program the reference reads as the kernel
// runs it.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { analyseGraphs, type StateGraph } from '../src/graph.ts'
import { deniedIn, encode, examine, generate, type Analyser, type Program, type Seen } from './graph-oracle.mts'

const first = Number(process.argv[2] ?? 1)
const seeds = Number(process.argv[3] ?? 200)
const reference = process.argv[4] ?? 'origin/master'
const root = join(import.meta.dirname, '..')

/** What a graph says the program's name may reach: the states `g` may start at or move to, or the timers it may arm. */
const mayReach = (program: Program, graph: StateGraph): ReadonlySet<string> => {
  const all = program.sink === 'arm' ? ['u', 'v'] : ['a', 'b', 'c']
  if (program.sink === 'initial') {
    const read = graph.initials['']
    return new Set(read === 'any' || !read ? all : read)
  }
  if (program.sink === 'move') {
    const unknown = graph.unknown.some((each) => each.on === 'GO')
    return new Set(unknown ? all : ['a', ...graph.moves.filter((m) => m.on === 'GO').flatMap((m) => m.to)])
  }
  const denied = deniedIn(graph).timers
  return new Set(all.filter((timer) => !denied.has(timer)))
}

/** How two sets compare: the same, one inside the other, or neither. */
const compare = (now: ReadonlySet<string>, was: ReadonlySet<string>): 'same' | 'fewer' | 'more' | 'other' => {
  const within = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => [...a].every((x) => b.has(x))
  if (within(now, was) && within(was, now)) return 'same'
  if (within(now, was)) return 'fewer'
  if (within(was, now)) return 'more'
  return 'other'
}

const work = mkdtempSync(join(tmpdir(), 'apack-graph-reference-'))
try {
  const given = existsSync(join(reference, 'src', 'graph.ts')) ? reference : undefined
  if (!given) execFileSync('sh', ['-c', `git -C "${root}" archive "${reference}" src | tar -x -C "${work}"`])
  const from = join(given ?? work, 'src', 'graph.ts')
  const old = (await import(pathToFileURL(from).href)) as { analyseGraphs: Analyser }
  const programs = Array.from({ length: seeds }, (_, i) => generate(first + i, true))
  const now = await examine(programs, analyseGraphs)
  const parseLegacyArm = (entry: string | StateGraph['arms'][number]): StateGraph['arms'][number] => {
    if (typeof entry !== 'string') return entry
    const cut = entry.indexOf(': ')
    const head = cut >= 0 ? entry.slice(0, cut) : entry
    const rest = cut >= 0 ? entry.slice(cut + 2) : ''
    const inAt = head.lastIndexOf(' in ')
    const name = inAt >= 0 ? head.slice(0, inAt) : head
    const scope = inAt >= 0 ? head.slice(inAt + 4) : ''
    const parts = rest.split(', ')
    return {
      name,
      in: scope,
      kind: parts[1] === 'for each key it is told' ? 'each' : 'single',
      after: parts[0] ?? 'ms at arm',
      whenArmed: parts.includes('ignored while armed') ? 'ignore' : 'restart',
    }
  }
  const parseLegacyUnreadArm = (entry: string | StateGraph['unreadArms'][number]): StateGraph['unreadArms'][number] => {
    if (typeof entry !== 'string') return entry
    const inAt = entry.lastIndexOf(' in ')
    return inAt >= 0 ? { name: entry.slice(0, inAt), in: entry.slice(inAt + 4) } : { name: entry, in: '' }
  }
  // A reference from before structured arms / unreadArms returns string entries (or no unreadArms); normalize for inspect.
  const before: Analyser = (...args) =>
    new Map(
      [...old.analyseGraphs(...args)].map(([file, graphs]) => [
        file,
        graphs.map((graph) => ({
          ...graph,
          arms: (graph.arms as ReadonlyArray<string | StateGraph['arms'][number]>).map(parseLegacyArm),
          unreadArms: (
            ((graph as Partial<StateGraph>).unreadArms ?? []) as ReadonlyArray<
              string | StateGraph['unreadArms'][number]
            >
          ).map(parseLegacyUnreadArm),
        })),
      ]),
    )
  const was = await examine(programs, before)
  const counts = new Map<string, number>()
  const count = (key: string): void => void counts.set(key, (counts.get(key) ?? 0) + 1)
  const lines: string[] = []
  let losses = 0
  for (const [i, program] of programs.entries()) {
    const [a, b] = [now[i]!, was[i]!] as [Seen, Seen]
    if (a.kind !== 'read' || b.kind !== 'read') {
      count(`not read by both (${a.kind} / ${b.kind})`)
      continue
    }
    const sound = (one: typeof a): string => (one.unsound ? 'unsound' : 'sound')
    const completes = `${a.graph.complete ? 'complete' : 'incomplete'} / ${b.graph.complete ? 'complete' : 'incomplete'}`
    const reach = compare(mayReach(program, a.graph), mayReach(program, b.graph))
    const key = `${program.sink}: ${completes}, ${reach}, ${sound(a)} / ${sound(b)}`
    count(key)
    const differ = a.graph.complete !== b.graph.complete || reach !== 'same' || sound(a) !== sound(b)
    // Less precise than a reference that read the program as the kernel ran it: complete there and not here, or here
    // naming what it did not.
    const loss = !b.unsound && ((b.graph.complete && !a.graph.complete) || reach === 'more' || reach === 'other')
    if (loss) losses++
    if (differ)
      lines.push(
        `${loss ? 'LESS PRECISE ' : ''}seed ${first + i}: ${key}\n  now ${[...mayReach(program, a.graph)].join(' ')} | was ${[...mayReach(program, b.graph)].join(' ')}\n  ${encode(program)}${a.graph.complete ? '' : `\n  now says: ${a.graph.findings.map((f) => f.message).join('; ')}`}`,
      )
  }
  console.log(`seeds ${first} to ${first + seeds - 1}, honest programs; now / was (reference ${reference})`)
  for (const [key, n] of [...counts].sort()) console.log(`${String(n).padStart(6)}  ${key}`)
  console.log(`\n${lines.length} read differently, ${losses} less precise where the reference is sound\n`)
  for (const line of lines) console.log(line)
  process.exitCode = losses ? 1 : 0
} finally {
  rmSync(work, { recursive: true, force: true })
}
