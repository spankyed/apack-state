// Holds docs/api.md to the API Extractor reports under etc/*.api.md and to the source:
//   1. Each entry point has a row in the `## Entry points` table and a `## \`<entry>\`` section, and every symbol its
//      report exports is named in code (a code span or a fence) in that entry's own section.
//   2. Every type an entry's section declares in a `ts` fence, where its report declares it with readable members,
//      has exactly the report's members.
//   3. The members tables and blocks listed in MEMBER_CHECKS have exactly the members of their report's type (or of
//      `system`'s `host` parameter), and the scopes table says which scopes have each member, as `EventScope`'s `Omit`
//      and `AskScope` say.
//   4. The `Def` keys table names every key of `Def` (etc/index.api.md + src/types.ts).
//   5. The `load(...)` options documented are every key of the options `Load` takes (src/types.ts).
//   6. The CLI flag table names every flag spelling `runGraphCli` accepts (src/graph.ts), `--x` and `--x=` apart, and
//      every long flag written anywhere in the graph entry's section is one it accepts.
// A type this check cannot read the keys of is refused by name, not passed over.
//
//   npm run api:docs:check
//   node scripts/api-doc-check.mjs [directory]
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import * as path from 'node:path'

const REPO_ROOT = path.resolve(import.meta.dirname, '..')
const ROOT = path.resolve(process.argv[2] ?? REPO_ROOT)
const ts = createRequire(path.join(REPO_ROOT, 'package.json'))('typescript')

const ETC_DIR = path.join(ROOT, 'etc')
const API_DOC = path.join(ROOT, 'docs', 'api.md')
const TYPES_SRC = path.join(ROOT, 'src', 'types.ts')
const GRAPH_SRC = path.join(ROOT, 'src', 'graph.ts')

/** A whole argument that is a flag: `--`, `-x`, `--x`, or the `--x=` prefix of one that takes its value after `=`. */
const FLAG_RE = /^(?:--|-[A-Za-z][A-Za-z0-9-]*=?|--[A-Za-z][A-Za-z0-9-]*=?)$/
/** What `startsWith` is given to take every other argument that looks like an option, to refuse it. */
const CATCH_ALL_PREFIXES = new Set(['-', '--'])
/** A long flag written anywhere in prose, a code span or a fence: `--x`, or `--x=` where a value follows the `=`. */
const LONG_FLAG_IN_TEXT_RE = /(?<![A-Za-z0-9_-])(--[A-Za-z][A-Za-z0-9-]*=?)/g
/** Wrappers whose keys are their first argument's, and the two that keep or drop the keys their second names. */
const SAME_KEYS = new Set(['Readonly', 'Partial', 'Required'])

/**
 * Each documented members table or declaration block held to a type in a report. `type` names an interface or type
 * alias (several are one set of members); `param` names a function's parameter whose type is an object literal.
 * `table` is the first header cell of the table to read; without it, a `ts` fence declaring `type` is read.
 */
const MEMBER_CHECKS = [
  { report: 'graph.api.md', type: ['GraphOptions'], heading: /^####\s+`GraphOptions`(?:\s|$)/, table: 'Option' },
  { report: 'graph.api.md', type: ['StateGraph'], heading: /^####\s+`StateGraph`(?:\s|$)/ },
  { report: 'inspect.api.md', type: ['InspectorOptions'], heading: /^##\s+`@apackdev\/state\/inspect`(?:\s|$)/ },
  { report: 'inspect.api.md', type: ['Inspector'], heading: /^####\s+`Inspector`\s+members(?:\s|$)/, table: 'Member' },
  { report: 'inspect.api.md', type: ['StateCoverage'], heading: /^####\s+`StateCoverage`(?:\s|$)/ },
  { report: 'index.api.md', param: ['system', 'host'], heading: /^###\s+Runtime:/, table: 'Host option' },
  { report: 'index.api.md', type: ['System'], heading: /^####\s+`System<N>`\s+members(?:\s|$)/, table: 'Member' },
  {
    report: 'index.api.md',
    type: ['Scope', 'AskScope'],
    heading: /^###\s+Handler & work scopes(?:\s|$)/,
    table: 'Member',
    scopes: true,
  },
  { report: 'testing-core.api.md', type: ['ManualClock'], heading: /^####\s+`ManualClock`(?:\s|$)/, table: 'Member' },
  { report: 'testing-core.api.md', type: ['WaitForOptions'], heading: /^####\s+`WaitForOptions`(?:\s|$)/ },
  { report: 'testing-core.api.md', type: ['DefectGuard'], heading: /^####\s+`DefectGuard`(?:\s|$)/, table: 'Member' },
]

/** Recursively collect every `*.api.md` report under `dir`, sorted by relative path. */
function findApiReports(dir) {
  const found = []
  if (!fs.existsSync(dir)) return found
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) found.push(...findApiReports(full))
    else if (entry.isFile() && entry.name.endsWith('.api.md')) found.push(full)
  }
  return found.sort()
}

/** Extract the single ```ts ... ``` block emitted by API Extractor in a `.api.md` report. */
function extractReportTs(markdown, file) {
  const match = /^```ts\n([\s\S]*?)^```/m.exec(markdown)
  if (!match) throw new Error(`${file}: missing \`\`\`ts code block`)
  return match[1]
}

function parseTs(file, code) {
  return ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
}

/** Parse top-level exported symbol names from an API Extractor TypeScript report. */
function extractExportedSymbols(sf) {
  const names = new Set()
  for (const stmt of sf.statements) {
    const isExported =
      ts.canHaveModifiers(stmt) && ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    if (isExported) {
      if (
        (ts.isFunctionDeclaration(stmt) ||
          ts.isClassDeclaration(stmt) ||
          ts.isInterfaceDeclaration(stmt) ||
          ts.isTypeAliasDeclaration(stmt) ||
          ts.isEnumDeclaration(stmt) ||
          ts.isModuleDeclaration(stmt)) &&
        stmt.name &&
        ts.isIdentifier(stmt.name)
      ) {
        names.add(stmt.name.text)
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) names.add(decl.name.text)
        }
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) names.add(el.name.text)
    }
  }
  return [...names].sort()
}

/** A member's name as the page writes it: `name`, or `[expression]` for a computed one such as `[Symbol.dispose]`. */
function memberName(name) {
  if (!name) return undefined
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isPrivateIdentifier(name)) return name.text
  if (ts.isComputedPropertyName(name)) return `[${name.expression.getText()}]`
  return undefined
}

/** Add the property and method names of a type literal's or interface's members to `out`. */
function collectMemberKeys(members, out) {
  for (const member of members) {
    if (ts.isPropertySignature(member) || ts.isMethodSignature(member)) {
      const name = memberName(member.name)
      if (name !== undefined) out.add(name)
    }
  }
}

/** Index top-level `interface` and `type` declarations across SourceFiles (earlier files win on duplicate names). */
function indexTypeDecls(...sourceFiles) {
  const map = new Map()
  for (const sf of sourceFiles) {
    if (!sf) continue
    for (const stmt of sf.statements) {
      if ((ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) && !map.has(stmt.name.text)) {
        map.set(stmt.name.text, stmt)
      }
    }
  }
  return map
}

/** The string literals a union of them names, or `null` where it is anything else. */
function literalKeys(typeNode) {
  if (ts.isParenthesizedTypeNode(typeNode)) return literalKeys(typeNode.type)
  if (ts.isLiteralTypeNode(typeNode) && ts.isStringLiteral(typeNode.literal)) return [typeNode.literal.text]
  if (ts.isUnionTypeNode(typeNode)) {
    const keys = []
    for (const part of typeNode.types) {
      const inner = literalKeys(part)
      if (!inner) return null
      keys.push(...inner)
    }
    return keys
  }
  return null
}

/**
 * Collect the top-level property and method names of an object type, resolving the aliases and interfaces `typeDecls`
 * holds. A part whose keys cannot be read this way (a mapped type, a type parameter, a wrapper it does not know) is
 * handed to `unreadable` with its text, so a key it hides is a failure and never a silent pass.
 */
function collectObjectKeys(typeNode, typeDecls, out, unreadable, visited = new Set()) {
  if (!typeNode) return
  if (ts.isParenthesizedTypeNode(typeNode)) {
    collectObjectKeys(typeNode.type, typeDecls, out, unreadable, visited)
    return
  }
  if (ts.isIntersectionTypeNode(typeNode) || ts.isUnionTypeNode(typeNode)) {
    for (const part of typeNode.types) collectObjectKeys(part, typeDecls, out, unreadable, visited)
    return
  }
  if (ts.isConditionalTypeNode(typeNode)) {
    collectObjectKeys(typeNode.trueType, typeDecls, out, unreadable, visited)
    collectObjectKeys(typeNode.falseType, typeDecls, out, unreadable, visited)
    return
  }
  if (ts.isTypeLiteralNode(typeNode)) {
    collectMemberKeys(typeNode.members, out)
    return
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const name = typeNode.typeName.text
    const [first, second] = typeNode.typeArguments ?? []
    if (SAME_KEYS.has(name) && first) {
      collectObjectKeys(first, typeDecls, out, unreadable, visited)
      return
    }
    if ((name === 'Pick' || name === 'Omit') && first && second) {
      const named = literalKeys(second)
      if (!named) {
        unreadable(typeNode.getText())
        return
      }
      const inner = new Set()
      collectObjectKeys(first, typeDecls, inner, unreadable, visited)
      for (const key of inner) if (named.includes(key) === (name === 'Pick')) out.add(key)
      return
    }
    const decl = typeDecls.get(name)
    if (decl) {
      collectDeclKeys(decl, typeDecls, out, unreadable, visited)
      return
    }
  }
  unreadable(typeNode.getText())
}

/** Collect the top-level property and method names of an interface (with what it extends) or a type alias. */
function collectDeclKeys(decl, typeDecls, out, unreadable, visited = new Set()) {
  const name = decl.name.text
  if (visited.has(name)) return
  const nextVisited = new Set(visited)
  nextVisited.add(name)
  if (ts.isTypeAliasDeclaration(decl)) {
    collectObjectKeys(decl.type, typeDecls, out, unreadable, nextVisited)
    return
  }
  collectMemberKeys(decl.members, out)
  for (const clause of decl.heritageClauses ?? []) {
    for (const expr of clause.types) {
      const base = ts.isIdentifier(expr.expression) ? typeDecls.get(expr.expression.text) : undefined
      if (base) collectDeclKeys(base, typeDecls, out, unreadable, nextVisited)
      else unreadable(expr.getText())
    }
  }
}

/** The keys of a declaration, or `null` with what made them unreadable. */
function readDeclKeys(decl, typeDecls) {
  const keys = new Set()
  const hidden = []
  collectDeclKeys(decl, typeDecls, keys, (text) => hidden.push(text))
  return { keys, hidden }
}

/** Collect option keys from the `options` parameter (or the last) of every call signature `typeNode` resolves to. */
function collectCallOptionKeys(typeNode, typeDecls, out, unreadable, visited = new Set()) {
  if (!typeNode) return
  if (ts.isParenthesizedTypeNode(typeNode)) {
    collectCallOptionKeys(typeNode.type, typeDecls, out, unreadable, visited)
    return
  }
  if (ts.isIntersectionTypeNode(typeNode) || ts.isUnionTypeNode(typeNode)) {
    for (const part of typeNode.types) collectCallOptionKeys(part, typeDecls, out, unreadable, visited)
    return
  }
  const inspectParams = (params) => {
    const optParam = params.find((p) => ts.isIdentifier(p.name) && p.name.text === 'options') ?? params.at(-1)
    if (optParam?.type) collectObjectKeys(optParam.type, typeDecls, out, unreadable)
    else unreadable('a call signature with no typed options parameter')
  }
  if (ts.isFunctionTypeNode(typeNode)) {
    inspectParams(typeNode.parameters)
    return
  }
  const signaturesOf = (members) => {
    const calls = members.filter((member) => ts.isCallSignatureDeclaration(member))
    if (!calls.length) unreadable('a type with no call signature')
    for (const member of calls) inspectParams(member.parameters)
  }
  if (ts.isTypeLiteralNode(typeNode)) {
    signaturesOf(typeNode.members)
    return
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const name = typeNode.typeName.text
    if (visited.has(name)) return
    const decl = typeDecls.get(name)
    if (decl) {
      const nextVisited = new Set(visited)
      nextVisited.add(name)
      if (ts.isTypeAliasDeclaration(decl)) collectCallOptionKeys(decl.type, typeDecls, out, unreadable, nextVisited)
      else signaturesOf(decl.members)
      return
    }
  }
  unreadable(typeNode.getText())
}

/** Follow an expression through parentheses, `as`, `satisfies` and `!` to what it is. */
function unwrapExpression(node) {
  let cur = node
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression
  }
  return cur
}

/** Extract every flag spelling `runGraphCli` accepts in `src/graph.ts`, and any flag-shaped literal it does not read. */
function extractRunGraphCliFlags(sf) {
  let fnBody = null
  const constants = new Map()
  const visitDecls = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const list = node.parent
      if (ts.isVariableDeclarationList(list) && list.flags & ts.NodeFlags.Const) constants.set(node.name.text, node)
    }
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'runGraphCli' && node.body) fnBody = node.body
    ts.forEachChild(node, visitDecls)
  }
  visitDecls(sf)
  if (!fnBody) return null
  /** What an expression is, following a `const` it names to that constant's initializer. */
  const resolve = (node, seen = new Set()) => {
    const cur = unwrapExpression(node)
    if (ts.isIdentifier(cur) && constants.has(cur.text) && !seen.has(cur.text)) {
      seen.add(cur.text)
      return resolve(constants.get(cur.text).initializer, seen)
    }
    return cur
  }
  const stringOf = (node) => {
    const cur = resolve(node)
    return ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur) ? cur.text : undefined
  }
  const flags = new Set()
  const read = new Set()
  const addExact = (node) => {
    const text = stringOf(node)
    if (text !== undefined && FLAG_RE.test(text) && !text.endsWith('=')) {
      flags.add(text)
      read.add(text)
    }
  }
  const addPrefix = (node) => {
    const text = stringOf(node)
    if (text === undefined || !FLAG_RE.test(text)) return
    read.add(text)
    if (!CATCH_ALL_PREFIXES.has(text)) flags.add(text)
  }
  const addElements = (node) => {
    const cur = resolve(node)
    if (ts.isArrayLiteralExpression(cur)) for (const el of cur.elements) addExact(el)
    else if (ts.isNewExpression(cur) && ts.isIdentifier(cur.expression) && cur.expression.text === 'Set') {
      if (cur.arguments?.[0]) addElements(cur.arguments[0])
    }
  }
  const visit = (node) => {
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
    ) {
      addExact(node.left)
      addExact(node.right)
    } else if (ts.isCaseClause(node)) {
      addExact(node.expression)
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.arguments[0]) {
      const method = node.expression.name.text
      if (method === 'startsWith') addPrefix(node.arguments[0])
      else if (method === 'includes' || method === 'indexOf' || method === 'has') {
        addElements(node.expression.expression)
        addExact(node.arguments[0])
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(fnBody)
  // A flag-shaped string in runGraphCli that none of the forms above read is one this check cannot see accepted.
  const unread = new Set()
  const scan = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (FLAG_RE.test(node.text) && !read.has(node.text) && !flags.has(node.text)) unread.add(node.text)
    } else if (ts.isIdentifier(node) && constants.has(node.text)) {
      const text = stringOf(node)
      if (text !== undefined && FLAG_RE.test(text) && !read.has(text) && !flags.has(text)) unread.add(text)
    }
    ts.forEachChild(node, scan)
  }
  scan(fnBody)
  return { flags, unread }
}

/** Strip JS/TS comments from a code snippet using the TypeScript scanner so prose comments never mask missing symbols. */
function stripTsComments(code) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, code)
  const parts = []
  let token = scanner.scan()
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    parts.push(scanner.getTokenText())
    token = scanner.scan()
  }
  return parts.join(' ')
}

/** Collect all code text (fenced blocks with comments stripped + inline backtick spans) from a markdown text. */
function extractDocumentedCode(markdown) {
  const pieces = []
  const withoutFences = markdown.replace(/^```([^\n]*)\n([\s\S]*?)^```/gm, (_, lang, body) => {
    const trimmed = lang.trim().toLowerCase()
    pieces.push(trimmed === 'ts' || trimmed === 'typescript' || trimmed === 'js' ? stripTsComments(body) : body)
    return ''
  })
  for (const match of withoutFences.matchAll(/`([^`\n]+)`/g)) {
    pieces.push(match[1])
  }
  return pieces.join('\n')
}

/** Update CommonMark fenced code block state for a line; returns whether the line is part of a fenced block. */
function stepFence(line, fence) {
  if (!fence) {
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (open && (open[1][0] === '~' || !open[2].includes('`'))) {
      return { inFence: true, fence: { char: open[1][0], len: open[1].length } }
    }
    return { inFence: false, fence: null }
  }
  const closeRe = new RegExp(`^ {0,3}${fence.char}{${fence.len},}\\s*$`)
  return { inFence: true, fence: closeRe.test(line) ? null : fence }
}

/** The markdown section from a heading matching `headingRe` up to the next heading of the same or a higher level. */
function extractSection(markdown, headingRe) {
  const lines = markdown.split('\n')
  let fence = null
  let start = -1
  let level = 0
  let end = lines.length
  for (let i = 0; i < lines.length; i++) {
    const state = stepFence(lines[i], fence)
    fence = state.fence
    if (state.inFence) continue
    const heading = /^(#{1,6})\s/.exec(lines[i])
    if (start === -1) {
      if (heading && headingRe.test(lines[i])) {
        start = i
        level = heading[1].length
      }
    } else if (heading && heading[1].length <= level) {
      end = i
      break
    }
  }
  if (start === -1) return null
  return lines.slice(start, end).join('\n')
}

/**
 * Each entry point's section: a level-2 heading whose first code span names the package or one of its subpaths, keyed
 * by the report name `scripts/api.mjs` gives that entry (`index` for the package, the subpath with `/` as `-`).
 */
function extractEntrySections(markdown, packageName) {
  const sections = new Map()
  const lines = markdown.split('\n')
  let fence = null
  let current = null
  for (const line of lines) {
    const state = stepFence(line, fence)
    fence = state.fence
    if (!state.inFence && /^#{1,2}\s/.test(line)) {
      current = null
      const entry = /^##\s[^`]*`([^`]+)`/.exec(line)?.[1]
      const name = entry === undefined ? undefined : reportNameOf(entry, packageName)
      if (name !== undefined) {
        current = []
        sections.set(name, current)
      }
    }
    current?.push(line)
  }
  return new Map([...sections].map(([name, body]) => [name, body.join('\n')]))
}

/** The report name of an entry point (`@apackdev/state/testing/core` is `testing-core`), or `undefined` if it is none. */
function reportNameOf(entry, packageName) {
  if (entry === packageName) return 'index'
  if (!entry.startsWith(`${packageName}/`)) return undefined
  return entry.slice(packageName.length + 1).replaceAll('/', '-')
}

/** The rows (cells, with the leading and trailing pipe dropped) of the first table whose first header cell is `header`. */
function extractTable(section, header) {
  const rows = []
  let fence = null
  let state = 'none'
  for (const line of section.split('\n')) {
    const step = stepFence(line, fence)
    fence = step.fence
    if (step.inFence) {
      if (state === 'rows') break
      continue
    }
    const isRow = line.startsWith('|')
    const cells = isRow ? splitRow(line) : []
    if (state === 'none') {
      if (isRow && cells[0]?.replaceAll('`', '').trim() === header) state = 'separator'
    } else if (state === 'separator') {
      if (!isRow || !/^\|[\s:-]+(?:\|[\s:-]+)*\|?$/.test(line)) return null
      state = 'rows'
    } else if (isRow) {
      rows.push(cells)
    } else {
      break
    }
  }
  return state === 'rows' ? rows : null
}

/** Split a table row into cells, keeping `\|` inside a cell. */
function splitRow(line) {
  const cells = line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
  return cells.map((cell) => cell.trim())
}

/** The member each code span in a first cell leads with: `name` of `name(args)`, or `[Symbol.dispose]`. */
function cellMembers(cell) {
  const names = []
  for (const span of cell.matchAll(/`([^`\n]+)`/g)) {
    const match = /^(\[[^\]]+\]|[A-Za-z_$][\w$]*)/.exec(span[1].trim())
    if (match) names.push(match[1])
  }
  return names
}

/** The `ts` fences of a markdown section, parsed. */
function tsFences(section, label) {
  const files = []
  for (const match of section.matchAll(/^```(?:ts|typescript)\n([\s\S]*?)^```/gm)) {
    files.push(parseTs(`${label}.ts`, match[1]))
  }
  return files
}

/** Extract option property names from `{ ... }` object shapes inside `load(...)` code spans in `text`. */
function extractLoadCallOptionsFromText(text) {
  const options = new Set()
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    const span = match[1]
    if (!/\bload\s*\(/.test(span)) continue
    let depth = 0
    let braceStart = -1
    for (let i = 0; i < span.length; i++) {
      if (span[i] === '{') {
        if (depth === 0) braceStart = i
        depth++
      } else if (span[i] === '}') {
        depth--
        if (depth === 0 && braceStart !== -1) {
          const objText = span.slice(braceStart, i + 1).replaceAll('\\|', '|')
          const stmt = parseTs('load-opt.ts', `type __O = ${objText}`).statements[0]
          if (stmt && ts.isTypeAliasDeclaration(stmt) && ts.isTypeLiteralNode(stmt.type)) {
            collectMemberKeys(stmt.type.members, options)
          }
          braceStart = -1
        }
      }
    }
  }
  return options
}

/** Extract documented `Load` options from a dedicated `loads` section or the `loads` row of the `Def` keys table. */
function extractDocumentedLoadOptions(markdown, defSection) {
  const dedicated = extractSection(markdown, /^#{3,4}\s+`(?:loads|Load)`(?:\s|$)/)
  if (dedicated) {
    const fromCode = extractLoadCallOptionsFromText(dedicated)
    for (const row of extractTable(dedicated, 'Option') ?? []) for (const k of cellMembers(row[0])) fromCode.add(k)
    return fromCode.size > 0 ? fromCode : null
  }
  const row =
    defSection && (extractTable(defSection, 'Key') ?? []).find((cells) => cellMembers(cells[0]).includes('loads'))
  if (!row) return null
  const options = extractLoadCallOptionsFromText(row.join(' | '))
  return options.size > 0 ? options : null
}

/** A flag as the CLI table's first cell writes it: `--x <value>` is `--x`, `--x=<value>` is `--x=`. */
function tableFlags(cliSection) {
  const flags = new Set()
  for (const row of extractTable(cliSection, 'Flag') ?? []) {
    for (const span of row[0].matchAll(/`([^`\n]+)`/g)) {
      const match = /^(--|--?[A-Za-z][A-Za-z0-9-]*=?)(?:\s|<|$)/.exec(span[1].trim())
      if (match) flags.add(match[1])
    }
  }
  return flags
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compareFieldSets(label, expected, actual, errors, unit = 'field(s)', source = 'API report') {
  const missing = [...expected].filter((f) => !actual.has(f)).sort()
  const extra = [...actual].filter((f) => !expected.has(f)).sort()
  if (missing.length) errors.push(`${label}: missing documented ${unit}: ${missing.join(', ')}`)
  if (extra.length) errors.push(`${label}: stale documented ${unit} not in ${source}: ${extra.join(', ')}`)
}

if (!fs.existsSync(API_DOC)) {
  console.error(`Missing ${path.relative(ROOT, API_DOC)}`)
  process.exit(1)
}
const reportPaths = findApiReports(ETC_DIR)
if (reportPaths.length === 0) {
  console.error(`No *.api.md reports found under ${path.relative(ROOT, ETC_DIR)}`)
  process.exit(1)
}

const apiDoc = fs.readFileSync(API_DOC, 'utf8').replaceAll('\r\n', '\n')
const errors = []

/** Each report by file name (`index.api.md`), parsed, with the package it reports on. */
const reports = new Map()
let packageName
for (const reportPath of reportPaths) {
  const rel = path.relative(ROOT, reportPath)
  const key = path.relative(ETC_DIR, reportPath).split(path.sep).join('/')
  const markdown = fs.readFileSync(reportPath, 'utf8').replaceAll('\r\n', '\n')
  const pkg = /^## API Report File for "([^"]+)"/m.exec(markdown)?.[1]
  if (!pkg) throw new Error(`${rel}: no "API Report File for" header naming the package`)
  if (packageName !== undefined && pkg !== packageName) throw new Error(`${rel}: reports on ${pkg}, not ${packageName}`)
  packageName = pkg
  reports.set(key, { rel, name: key.replace(/\.api\.md$/, ''), sf: parseTs(rel, extractReportTs(markdown, rel)) })
}
/** Every report's declarations, the given one's first: a type one entry leaves unexported, another may export. */
const declsFor = (reportKey) =>
  indexTypeDecls(reports.get(reportKey)?.sf, ...[...reports].filter(([k]) => k !== reportKey).map(([, r]) => r.sf))

// 1. Each entry's exports, named in its own section; each entry in the Entry points table.
const entrySections = extractEntrySections(apiDoc, packageName)
const entryTable = extractTable(extractSection(apiDoc, /^##\s+Entry points(?:\s|$)/) ?? '', 'Entry point') ?? []
const tableEntries = new Set(
  entryTable.flatMap((row) =>
    [...row[0].matchAll(/`([^`\n]+)`/g)].map((m) => reportNameOf(m[1], packageName)).filter((n) => n !== undefined),
  ),
)
let totalExports = 0
for (const [, report] of reports) {
  const symbols = extractExportedSymbols(report.sf)
  totalExports += symbols.length
  if (!tableEntries.has(report.name)) errors.push(`${report.rel}: its entry point has no row in the Entry points table`)
  const section = entrySections.get(report.name)
  if (section === undefined) {
    errors.push(`${report.rel}: no \`## \`${packageName}...\`\` section for its entry point in docs/api.md`)
    continue
  }
  const code = extractDocumentedCode(section)
  const missing = symbols.filter(
    (name) => !new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(name)}(?![A-Za-z0-9_$])`).test(code),
  )
  if (missing.length)
    errors.push(`${report.rel}: export(s) not named in its entry's section of docs/api.md: ${missing.join(', ')}`)
}
const reportNames = new Set([...reports.values()].map((r) => r.name))
for (const name of new Set([...entrySections.keys(), ...tableEntries])) {
  if (!reportNames.has(name)) errors.push(`docs/api.md documents an entry point with no report: etc/${name}.api.md`)
}

// 2 and 3. Members of the types a section declares, and of the types MEMBER_CHECKS names.
const checkedTypes = new Set()
let memberChecks = 0
for (const check of MEMBER_CHECKS) {
  const report = reports.get(check.report)
  const label = check.type ? check.type.join(' + ') : `${check.param[0]}'s ${check.param[1]}`
  if (!report) {
    errors.push(`${label}: report etc/${check.report} not found`)
    continue
  }
  const decls = declsFor(check.report)
  const expected = new Set()
  const hidden = []
  if (check.type) {
    for (const name of check.type) {
      checkedTypes.add(`${report.name}:${name}`)
      const decl = decls.get(name)
      if (!decl) hidden.push(`${name} (not declared in etc/${check.report})`)
      else collectDeclKeys(decl, decls, expected, (text) => hidden.push(text))
    }
  } else {
    const [fnName, paramName] = check.param
    const fn = report.sf.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === fnName)
    const param = fn?.parameters.find((p) => ts.isIdentifier(p.name) && p.name.text === paramName)
    if (!param?.type) hidden.push(`${fnName}(${paramName}) (not declared in etc/${check.report})`)
    else collectObjectKeys(param.type, decls, expected, (text) => hidden.push(text))
  }
  if (hidden.length) {
    errors.push(`${label}: cannot read the members of ${hidden.join(', ')}`)
    continue
  }
  const section = extractSection(apiDoc, check.heading)
  if (!section) {
    errors.push(`${label}: documented section ${check.heading} not found in docs/api.md`)
    continue
  }
  let actual
  if (check.table) {
    const rows = extractTable(section, check.table)
    if (!rows) {
      errors.push(`${label}: no table headed \`${check.table}\` in its section of docs/api.md`)
      continue
    }
    actual = new Set(rows.flatMap((row) => cellMembers(row[0])))
    if (check.scopes) checkScopeAvailability(rows, decls, errors)
  } else {
    const docDecls = indexTypeDecls(...tsFences(section, label))
    const decl = docDecls.get(check.type[0])
    if (!decl) {
      errors.push(`${label}: no \`ts\` fence declaring it in its section of docs/api.md`)
      continue
    }
    const read = readDeclKeys(decl, docDecls)
    if (read.hidden.length) {
      errors.push(`${label}: cannot read the documented members of ${read.hidden.join(', ')}`)
      continue
    }
    actual = read.keys
  }
  memberChecks++
  compareFieldSets(label, expected, actual, errors, 'member(s)')
}

/**
 * The scopes table's second column against what has each member: `AskScope`'s own members are on it alone, the
 * members `EventScope` omits from `Scope` are on `Scope` and `AskScope`, and the rest are on all three.
 */
function checkScopeAvailability(rows, decls, errors) {
  const eventScope = decls.get('EventScope')
  const omit = eventScope && ts.isTypeAliasDeclaration(eventScope) ? eventScope.type : undefined
  const omitted =
    omit && ts.isTypeReferenceNode(omit) && omit.typeName.getText() === 'Omit' && omit.typeArguments?.[1]
      ? literalKeys(omit.typeArguments[1])
      : null
  const askOwn = new Set()
  const askScope = decls.get('AskScope')
  if (askScope && ts.isInterfaceDeclaration(askScope)) collectMemberKeys(askScope.members, askOwn)
  if (!omitted || !askOwn.size) {
    errors.push('Scope members: cannot read EventScope as Omit<Scope, ...> or AskScope as an interface')
    return
  }
  const all = 'EventScope, Scope, AskScope'
  for (const row of rows) {
    const cell = row[1] ?? ''
    const said = /\bAll scopes\b/.test(cell) ? all : [...cell.matchAll(/`([A-Za-z]+)`/g)].map((m) => m[1]).join(', ')
    for (const member of cellMembers(row[0])) {
      const on = askOwn.has(member) ? 'AskScope' : omitted.includes(member) ? 'Scope, AskScope' : all
      if (said !== on)
        errors.push(`Scope members: ${member} is on ${on === all ? 'all scopes' : on}, not ${said || 'none'}`)
    }
  }
}

let blockChecks = 0
for (const [, report] of reports) {
  const section = entrySections.get(report.name)
  if (section === undefined) continue
  const decls = declsFor(`${report.name}.api.md`)
  const exported = new Set(extractExportedSymbols(report.sf))
  const docDecls = indexTypeDecls(...tsFences(section, report.name))
  for (const [name, decl] of docDecls) {
    if (!exported.has(name) || checkedTypes.has(`${report.name}:${name}`)) continue
    const reportDecl = decls.get(name)
    if (!reportDecl) continue
    const want = readDeclKeys(reportDecl, decls)
    const have = readDeclKeys(decl, docDecls)
    // A type whose members are not an object's (a function, a mapped or conditional type) has no members to list.
    if (want.hidden.length || !want.keys.size) continue
    if (have.hidden.length) {
      errors.push(
        `${name} (ts fence in ${report.name}'s section): cannot read the keys of ${[...new Set(have.hidden)].join(', ')}`,
      )
      continue
    }
    blockChecks++
    compareFieldSets(`${name} (ts fence in ${report.name}'s section)`, want.keys, have.keys, errors, 'member(s)')
  }
}

const typesSrcSf = fs.existsSync(TYPES_SRC)
  ? parseTs(path.relative(ROOT, TYPES_SRC), fs.readFileSync(TYPES_SRC, 'utf8').replaceAll('\r\n', '\n'))
  : null

const indexReportSf = reports.get('index.api.md')?.sf
const defSection = extractSection(apiDoc, /^####\s+`Def`\s+keys(?:\s|$)/)

// 4. Def keys: union keys from etc/index.api.md and src/types.ts (resolving unexported helper types like Work).
const expectedDefKeys = new Set()
if (!indexReportSf) {
  errors.push('Def keys: report etc/index.api.md not found')
} else if (!typesSrcSf) {
  errors.push('Def keys: source src/types.ts not found')
} else {
  const hidden = []
  for (const decls of [indexTypeDecls(indexReportSf, typesSrcSf), indexTypeDecls(typesSrcSf, indexReportSf)]) {
    const defDecl = decls.get('Def')
    if (defDecl) collectDeclKeys(defDecl, decls, expectedDefKeys, (text) => hidden.push(text))
  }
  if (hidden.length) {
    errors.push(`Def keys: cannot read the keys of ${[...new Set(hidden)].join(', ')}`)
  } else if (expectedDefKeys.size === 0) {
    errors.push('Def keys: type Def not found in etc/index.api.md or src/types.ts')
  } else if (!defSection) {
    errors.push('Def keys: documented section `#### \\`Def\\` keys` not found in docs/api.md')
  } else {
    const rows = extractTable(defSection, 'Key')
    if (!rows) {
      errors.push('Def keys: no table headed `Key` in `#### \\`Def\\` keys` of docs/api.md')
    } else {
      const actual = new Set(rows.flatMap((row) => cellMembers(row[0])))
      compareFieldSets('Def keys', expectedDefKeys, actual, errors, 'key(s)', 'Def type')
    }
  }
}

// 5. Load options: the keys of the options every call signature of `Load` (LoadWork & LoadAsk) takes.
const expectedLoadOptions = new Set()
if (indexReportSf && typesSrcSf) {
  const hidden = []
  for (const decls of [indexTypeDecls(indexReportSf, typesSrcSf), indexTypeDecls(typesSrcSf, indexReportSf)]) {
    const loadDecl = decls.get('Load')
    if (loadDecl && ts.isTypeAliasDeclaration(loadDecl)) {
      collectCallOptionKeys(loadDecl.type, decls, expectedLoadOptions, (text) => hidden.push(text))
    }
  }
  if (hidden.length) {
    errors.push(`Load options: cannot read the keys of ${[...new Set(hidden)].join(', ')}`)
  } else if (expectedLoadOptions.size === 0) {
    errors.push('Load options: type Load not found in etc/index.api.md or src/types.ts')
  } else {
    const actualLoadOptions = extractDocumentedLoadOptions(apiDoc, defSection)
    if (!actualLoadOptions) {
      errors.push('Load options: no documented load(...) options found in docs/api.md')
    } else {
      compareFieldSets('Load options', expectedLoadOptions, actualLoadOptions, errors, 'option(s)', 'Load')
    }
  }
}

// 6. CLI flags accepted by runGraphCli in src/graph.ts.
let expectedCliFlagCount = 0
if (!fs.existsSync(GRAPH_SRC)) {
  errors.push('runGraphCli flags: source src/graph.ts not found')
} else {
  const graphSrcSf = parseTs(
    path.relative(ROOT, GRAPH_SRC),
    fs.readFileSync(GRAPH_SRC, 'utf8').replaceAll('\r\n', '\n'),
  )
  const accepted = extractRunGraphCliFlags(graphSrcSf)
  if (!accepted || accepted.flags.size === 0) {
    errors.push('runGraphCli flags: runGraphCli or its CLI flags not found in src/graph.ts')
  } else {
    const expectedCliFlags = accepted.flags
    expectedCliFlagCount = expectedCliFlags.size
    if (accepted.unread.size) {
      errors.push(
        `runGraphCli flags: flag-shaped string(s) in runGraphCli this check cannot see accepted or refused: ${[...accepted.unread].sort().join(', ')}`,
      )
    }
    const cliSection = extractSection(apiDoc, /^####\s+`apack-state-graph`\s+CLI(?:\s|$)/)
    const graphSection = entrySections.get('graph') ?? ''
    if (!cliSection) {
      errors.push('runGraphCli flags: documented section `#### \\`apack-state-graph\\` CLI` not found in docs/api.md')
    } else {
      const documented = tableFlags(cliSection)
      const mentioned = new Set([...graphSection.matchAll(LONG_FLAG_IN_TEXT_RE)].map((m) => m[1]))
      if (documented.size === 0) {
        errors.push('runGraphCli flags: no flags found in CLI Flag table of docs/api.md')
      } else {
        const missing = [...expectedCliFlags].filter((f) => !documented.has(f)).sort()
        const stale = new Set([...documented, ...mentioned].filter((f) => !expectedCliFlags.has(f)))
        if (missing.length) {
          errors.push(`runGraphCli flags: missing documented flag(s) in CLI table: ${missing.join(', ')}`)
        }
        if (stale.size) {
          errors.push(
            `runGraphCli flags: stale documented flag(s) not accepted by runGraphCli: ${[...stale].sort().join(', ')}`,
          )
        }
      }
    }
  }
}

if (errors.length) {
  console.error(
    `docs/api.md is out of sync with API reports/source (scripts/api-doc-check.mjs):\n  ${errors.join('\n  ')}`,
  )
  process.exit(1)
}
console.log(
  `docs/api.md in sync with ${reports.size} API reports (${totalExports} exports, each in its entry's section; ${memberChecks} members tables/blocks and ${blockChecks} other declared types; ${expectedDefKeys.size} Def keys, ${expectedLoadOptions.size} Load options, ${expectedCliFlagCount} CLI flag spellings verified)`,
)
