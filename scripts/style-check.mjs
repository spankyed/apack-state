// Enforces at most one statement per line across `src/*.ts` so diffs stay surgical and
// `mutants.allowed.json` line keys stay narrow. Runs fast (~25ms) via TypeScript's parser alone.
//
//   node scripts/style-check.mjs            checks every `.ts` file under `src/`
//   node scripts/style-check.mjs <files...> checks the given files
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'

const root = join(import.meta.dirname, '..')

export function checkSource(file, text) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const violations = new Map()
  const record = (pos, reason) => {
    const { line } = sf.getLineAndCharacterOfPosition(pos)
    const lineNo = line + 1
    if (!violations.has(lineNo)) violations.set(lineNo, reason)
  }
  const checkList = (statements) => {
    let prevEndLine = -1
    for (const stmt of statements) {
      if (ts.isEmptyStatement(stmt)) continue
      const start = stmt.getStart(sf)
      const startLine = sf.getLineAndCharacterOfPosition(start).line + 1
      if (startLine === prevEndLine) {
        record(start, 'multiple statements on one line')
      }
      // Exclude trailing `;` and preceding whitespace so an ASI-guard `;(...)` on the next line does not pull `prevEndLine` down.
      let end = stmt.getEnd()
      while (end > start && (text[end - 1] === ';' || /\s/.test(text[end - 1]))) end--
      prevEndLine = sf.getLineAndCharacterOfPosition(end).line + 1
    }
  }
  const visit = (node) => {
    if (ts.isBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node) || ts.isSourceFile(node)) {
      checkList(node.statements)
    }
    if (ts.isIfStatement(node) && node.elseStatement && !ts.isIfStatement(node.elseStatement)) {
      const thenStart = sf.getLineAndCharacterOfPosition(node.thenStatement.getStart(sf)).line + 1
      let thenEndPos = node.thenStatement.getEnd()
      while (thenEndPos > node.thenStatement.getStart(sf) && (text[thenEndPos - 1] === ';' || /\s/.test(text[thenEndPos - 1]))) thenEndPos--
      const thenEnd = sf.getLineAndCharacterOfPosition(thenEndPos).line + 1
      const elseStart = sf.getLineAndCharacterOfPosition(node.elseStatement.getStart(sf)).line + 1
      if (thenStart === elseStart || (!ts.isBlock(node.thenStatement) && thenEnd === elseStart)) {
        record(node.elseStatement.getStart(sf), 'if and else branches on one line')
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return [...violations.entries()].sort((a, b) => a[0] - b[0]).map(([line, reason]) => ({ file, line, reason }))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const files = args.length
    ? args.map((p) => resolve(p))
    : readdirSync(join(root, 'src'))
      .filter((name) => name.endsWith('.ts'))
      .sort()
      .map((name) => join(root, 'src', name))
  const problems = []
  for (const full of files) {
    const label = (relative(root, full) || full).split(sep).join('/')
    problems.push(...checkSource(label, readFileSync(full, 'utf8')))
  }
  if (problems.length) {
    for (const p of problems) {
      console.error(`${p.file}:${p.line}: ${p.reason}`)
    }
    console.error(`\nFound ${problems.length} style violation(s). Put one statement per line.`)
    process.exit(1)
  }
  console.log(`style:check: ${files.length} files ok`)
}
