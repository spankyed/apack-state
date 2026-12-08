// The canonical text of one state's graph: an outline of its states, nested as they are, each with what it holds.
// A state's handlers, its initial child, and what it answers, starts, holds, works at, follows, loads, calls and arms are written
// under it, one to a line, so a change to one state changes the lines under that state and no others.
import type { StateGraph } from './index.ts'
import { CALLS_HEAR, STATE_KEYS, type StateKey } from './tables.ts'
import { joinPath } from './types.ts'

/** What a state declares by name, written under the state that declares it. */
export interface PlacedEntry {
  readonly path: string
  readonly kind: 'answers' | 'starts' | 'holds' | 'write' | 'run' | 'follows' | 'loads' | 'calls' | 'arms'
  readonly name: string
  /** What it is read from and how it runs, as the entry's line says after its name; `''` for nothing. */
  readonly detail: string
}

/** A handler read, as the analysis keeps it: where it is written, what it is listed under, and where it moves. */
export interface HandledEntry {
  readonly path: string
  readonly on: string
  readonly table: string
  readonly to: ReadonlySet<string>
  readonly unknown: boolean
}

export interface GraphTextInput {
  readonly title: string
  readonly childrenOf: ReadonlyMap<string, ReadonlySet<string>>
  readonly initialOf: ReadonlyMap<string, readonly string[] | 'any'>
  readonly handled: readonly HandledEntry[]
  readonly placed: readonly PlacedEntry[]
  readonly arms: StateGraph['arms']
  readonly reaches: readonly string[]
  readonly findings: readonly string[]
}

/** The order entries are written in under a state, whatever order they are written in the source. */
const KINDS: ReadonlyArray<PlacedEntry['kind']> = [
  'answers',
  'starts',
  'holds',
  'write',
  'run',
  'follows',
  'loads',
  'calls',
  'arms',
]
/**
 * What each kind of entry hears, as the analysis labels its handlers `<name> (<heard>)`: the options of it that run in
 * a step, and an answer's handler, which is named for the ask it answers. `calls`, which the door has not got, is read
 * already.
 */
const HEARS: Partial<Record<PlacedEntry['kind'], readonly string[]>> = {
  ...Object.fromEntries(
    Object.entries(STATE_KEYS).flatMap(([key, read]: [string, StateKey]) =>
      'options' in read && read.options ? [[key, Object.keys(read.options.steps)]] : [],
    ),
  ),
  answers: ['answering'],
  calls: Object.keys(CALLS_HEAR),
}

const armDetail = (arm: StateGraph['arms'][number]): string =>
  `${arm.after}, ${arm.kind}${arm.whenArmed === 'ignore' ? ', ignored while armed' : ''}`

const outcome = (label: string, each: HandledEntry): string =>
  each.to.size || each.unknown
    ? `${label} → ${[...each.to, ...(each.unknown ? ['?'] : [])].join(' | ')}`
    : `${label}: data only`

/** Writes the outline: the title, then the root's lines, then each child state's, indented under its parent. */
export function graphText(input: GraphTextInput): string {
  const { title, childrenOf, initialOf, handled } = input
  const placed: readonly PlacedEntry[] = [
    ...input.placed,
    ...input.arms.map((arm): PlacedEntry => ({ path: arm.in, kind: 'arms', name: arm.name, detail: armDetail(arm) })),
  ]
  const lines: string[] = [title]
  const visited = new Set<string>()

  const visit = (path: string, depth: number): void => {
    visited.add(path)
    const pad = '  '.repeat(depth)
    const children = childrenOf.get(path)
    const entries = KINDS.flatMap((kind) => placed.filter((each) => each.path === path && each.kind === kind))
    const mine = handled.filter((each) => each.path === path)
    const owner = (each: HandledEntry): { entry: PlacedEntry; heard: string } | undefined => {
      const split = each.on.lastIndexOf(' (')
      if (split < 0 || !each.on.endsWith(')')) return undefined
      const name = each.on.slice(0, split)
      const heard = each.on.slice(split + 2, -1)
      const entry = entries.find(
        (one) => one.kind === each.table && one.name === name && HEARS[one.kind]?.includes(heard),
      )
      return entry ? { entry, heard } : undefined
    }

    const initial = initialOf.get(path)
    if (initial !== undefined && children?.size) {
      const targets = initial === 'any' ? ['?'] : initial.map((child) => joinPath(path, child) || "''")
      lines.push(`${pad}initial → ${targets.join(' | ')}`)
    }
    for (const each of mine) {
      if (owner(each)) continue
      const label = each.table === 'on' || each.table === 'internal' ? `${each.table} ${each.on}` : each.on
      lines.push(`${pad}${outcome(label, each)}`)
    }
    for (const entry of entries) {
      // A state's own work is one to a state, and is named by its kind alone.
      const named = entry.kind === entry.name ? entry.kind : `${entry.kind} ${entry.name}`
      lines.push(`${pad}${named}${entry.detail ? `: ${entry.detail}` : ''}`)
      for (const each of mine) {
        const found = owner(each)
        if (found?.entry === entry) lines.push(`${pad}  ${outcome(found.heard, each)}`)
      }
    }
    // A state named `''` has the path of the state it is in, so what is under that path is written once, where it is
    // first reached.
    for (const child of children ?? []) {
      lines.push(`${pad}${child || "''"}`)
      if (!visited.has(joinPath(path, child))) visit(joinPath(path, child), depth + 1)
    }
  }
  visit('', 1)
  // What is written in a state the outline does not hold, such as one in a table that could not be read, is still
  // written, under the path it was read at.
  const stray = [...new Set([...handled, ...placed].map((each) => each.path))]
  for (const path of stray) {
    if (visited.has(path)) continue
    lines.push(`  ${path}`)
    visit(path, 2)
  }

  if (input.reaches.length) lines.push(`  reaches: ${input.reaches.join(', ')}`)
  lines.push(`  findings: ${input.findings.length ? input.findings.join('; ') : 'none'}`)
  return lines.join('\n').replaceAll('\r\n', '\n')
}
