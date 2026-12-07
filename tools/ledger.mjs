// The ledger read against the tree. A claim is held, for one kind of evidence, when a file in that kind's directory
// carries `// holds: <id>`; nothing else makes it held, and deleting the file takes it back to open. This cannot tell
// whether what is under a mark really tests the claim: mutation testing answers that.
import * as fs from 'node:fs'
import * as path from 'node:path'

const ID = /^[a-z]+(\.[a-z0-9]+(-[a-z0-9]+)*)+$/
const MARK = /^\s*\/\/\s*holds:(.*)$/
const SOURCE = /\.(?:[cm]?[jt]sx?|vue)$/
// Never read for marks: what is installed or built, and the documents and tooling that write marks out as examples
const SKIPPED = new Set(['node_modules', 'dist', 'docs', 'tools'])

export const familyOf = (id) => id.slice(0, id.indexOf('.'))
const statusOf = (claim) => (claim.withdrawn ? 'withdrawn' : claim.proposed ? 'proposed' : 'claimed')

/** What is wrong with the ledger itself, before the tree is read. */
export function ledgerProblems({ claims, kinds, stages, families }) {
  const problems = []
  const stageNumbers = new Set(stages.map(([number]) => number))
  const seen = new Set()
  if (claims.length === 0) problems.push('The ledger holds no claim')
  for (const claim of claims) {
    const at = `claim ${claim.id ?? '<no id>'}`
    if (typeof claim.id !== 'string' || !ID.test(claim.id)) {
      problems.push(`${at}: an id is lower-case words joined by dots and hyphens, family first`)
      continue
    }
    if (seen.has(claim.id)) problems.push(`${at}: there twice`)
    seen.add(claim.id)
    if (!Object.hasOwn(families, familyOf(claim.id))) problems.push(`${at}: its family has no title`)
    if (typeof claim.says !== 'string' || !/\S.*\.$/s.test(claim.says)) {
      problems.push(`${at}: says nothing, or what it says does not end in a full stop`)
    }
    if (typeof claim.from !== 'string' || claim.from.trim() === '')
      problems.push(`${at}: does not say where it is from`)
    const reasons = ['withdrawn', 'proposed'].filter((key) => claim[key] !== undefined)
    if (reasons.length === 2) problems.push(`${at}: withdrawn and proposed at once`)
    for (const key of reasons) {
      if (typeof claim[key] !== 'string' || claim[key].trim() === '') problems.push(`${at}: ${key} without why`)
    }
    const needs = Object.entries(claim.needs ?? {})
    if (statusOf(claim) === 'claimed' && needs.length === 0) problems.push(`${at}: needs no evidence`)
    if (claim.proposed !== undefined && needs.length > 0) {
      problems.push(`${at}: a proposed claim needs nothing until it is decided`)
    }
    for (const [kind, stage] of needs) {
      if (!Object.hasOwn(kinds, kind)) problems.push(`${at}: needs ${kind}, which is no kind of evidence`)
      if (!stageNumbers.has(stage)) problems.push(`${at}: needs ${kind} by stage ${stage}, which is no stage`)
    }
  }
  for (const family of Object.keys(families)) {
    if (!claims.some((claim) => typeof claim.id === 'string' && familyOf(claim.id) === family)) {
      problems.push(`family ${family}: has a title and no claim`)
    }
  }
  return problems
}

/** The kind of evidence a file can hold, by the directory it is in. */
export function kindOf(file, kinds) {
  const found = Object.entries(kinds).find(([, { dir }]) => file === dir || file.startsWith(`${dir}/`))
  return found?.[0]
}

/** Every `// holds:` line under `root`, as `{ file, line, id }` with `file` relative and slash-separated. */
export function findMarks(root) {
  const marks = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
        if (dir === root && SKIPPED.has(entry.name)) continue
        walk(full)
      } else if (entry.isFile() && SOURCE.test(entry.name)) {
        const file = path.relative(root, full).split(path.sep).join('/')
        fs.readFileSync(full, 'utf8')
          .split('\n')
          .forEach((text, index) => {
            const mark = MARK.exec(text)
            if (mark) marks.push({ file, line: index + 1, id: mark[1].trim() })
          })
      }
    }
  }
  walk(root)
  return marks
}

/**
 * The marks judged against the ledger: what is wrong with them, and what each claim has.
 * `held` maps a claim's id to the files that hold it, by kind.
 */
export function judge({ claims, kinds }, marks) {
  const problems = []
  const held = new Map()
  const byId = new Map(claims.map((claim) => [claim.id, claim]))
  for (const { file, line, id } of marks) {
    const at = `${file}:${line}`
    const claim = byId.get(id)
    const kind = kindOf(file, kinds)
    if (!ID.test(id)) problems.push(`${at}: a mark names one claim by its id, and \`${id}\` is not an id`)
    else if (claim === undefined) problems.push(`${at}: holds ${id}, which is no claim`)
    else if (statusOf(claim) !== 'claimed') problems.push(`${at}: holds ${id}, which is ${statusOf(claim)}`)
    else if (kind === undefined) problems.push(`${at}: holds ${id} where no kind of evidence lives`)
    else if (!Object.hasOwn(claim.needs, kind)) problems.push(`${at}: holds ${id} as ${kind}, which it does not need`)
    else {
      const mine = held.get(id) ?? {}
      held.set(id, mine)
      mine[kind] = [...new Set([...(mine[kind] ?? []), file])]
    }
  }
  return { problems, held }
}

/** Every need of stages up to `stage` that nothing holds, as `{ id, kind, stage }`. */
export function open({ claims }, held, stage) {
  const needs = []
  for (const claim of claims) {
    if (statusOf(claim) !== 'claimed') continue
    for (const [kind, by] of Object.entries(claim.needs)) {
      if (by <= stage && !held.get(claim.id)?.[kind]) needs.push({ id: claim.id, kind, stage: by })
    }
  }
  return needs
}

const cell = (text) => text.replaceAll('|', '\\|')

/** docs/claims.md: the ledger and what the tree holds of it. */
export function render({ claims, kinds, stages, families }, held) {
  const out = [
    '# Claims',
    '',
    'Everything the kernel says of itself that could be false, and what holds each so far. Written by',
    '`npm run claims:update` from `tools/claims.mjs` and the `// holds:` lines in the tree, and held to them by',
    '`npm run check`. Do not edit it.',
    '',
    'A claim is held, for one kind of evidence, by a file of that kind that names it. `npm run gate -- <stage>` lists',
    'what a stage still needs.',
    '',
    '## Stages',
    '',
    '| Stage | Is | Needs | Held |',
    '|---|---|---|---|',
  ]
  for (const [number, title] of stages) {
    const all = claims.flatMap((claim) =>
      statusOf(claim) === 'claimed'
        ? Object.entries(claim.needs)
            .filter(([, by]) => by === number)
            .map(([kind]) => [claim.id, kind])
        : [],
    )
    const have = all.filter(([id, kind]) => held.get(id)?.[kind]).length
    out.push(`| ${number} | ${cell(title)} | ${all.length} | ${have} |`)
  }
  out.push('', '## Kinds of evidence', '', '| Kind | Is | Lives in |', '|---|---|---|')
  for (const [kind, { is, dir }] of Object.entries(kinds)) out.push(`| ${kind} | ${cell(is)} | \`${dir}/\` |`)
  for (const [family, title] of Object.entries(families)) {
    const mine = claims.filter((claim) => familyOf(claim.id) === family)
    if (mine.length === 0) continue
    out.push('', `## ${title}`, '', '| Claim | Says | From | Evidence |', '|---|---|---|---|')
    for (const claim of mine) {
      const status = statusOf(claim)
      const evidence =
        status === 'claimed'
          ? Object.entries(claim.needs)
              .map(([kind, by]) => {
                const files = held.get(claim.id)?.[kind]
                return `${kind}, by stage ${by}: ${files ? files.map((file) => `\`${file}\``).join(', ') : 'open'}`
              })
              .join('<br>')
          : `${status}: ${claim[status]}`
      out.push(`| \`${claim.id}\` | ${cell(claim.says)} | ${cell(claim.from)} | ${cell(evidence)} |`)
    }
  }
  return `${out.join('\n')}\n`
}
