// Holds docs/api.md to the API Extractor reports under etc/*.api.md and to the source:
//   1. Each entry point has a row in the `## Entry points` table and a `## \`<entry>\`` section, and every symbol its
//      report exports is named in code (a code span or a fence) in that entry's own section.
//   2. Every type an entry's section declares in a `ts` fence that its report exports (and MEMBER_CHECKS does not
//      list) has exactly the report's members, and is a type in the report too. A member is a property, method,
//      accessor or index signature (`[key: string]`), read through intersections, unions, the branches of a
//      conditional type, `Readonly`/`Partial`/`Required`, `Pick`/`Omit` of named keys, what an interface extends, and
//      the types the section's fences declare, then the reports. What has no members to read that way (a function or
//      mapped type, a literal, a type parameter, a call signature) is held to the report's text, part for part, and so
//      is what a conditional type tests, each as the TypeScript printer writes it.
//   3. The members tables and blocks listed in MEMBER_CHECKS have exactly the members of their report's type (or of
//      `system`'s `host` parameter), and each row of the scopes table's "Available on" column is exactly `All scopes`
//      or a list of scopes, each named once, in any order: the ones that have that member, as `EventScope`'s `Omit`
//      and `AskScope` say. A Member cell's code span is read past a `readonly`, `get` or `set` before the name.
//   4. The `Def` keys table names every key of `Def` (etc/index.api.md + src/types.ts).
//   5. The `load(...)` options documented are every key of the options `Load` takes (src/types.ts).
//   6. The CLI flag table names every flag spelling `runGraphCli` accepts (src/graph.ts), `--x` and `--x=` apart, and
//      every long flag written anywhere in the graph entry's section is one it accepts. What it accepts is read from
//      its `if` chains and `switch (arg)`, a branch that only says why and returns non-zero refusing what it tests;
//      the branch testing `arg.startsWith('--')` must be such a refusal, and a test an earlier one takes is never
//      reached. Every other use of `argv` or of an argument, and every flag-shaped string in src/graph.ts and the
//      modules under src/ it imports, a template starting as a flag there, and a regex in src/graph.ts that could
//      match a `-`, is refused by name (`readRunGraphCli`).
// A type, member or use this check cannot read is refused by name, not passed over.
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

/**
 * Add the names of a type literal's or interface's members to `out`: its properties, methods and accessors by name,
 * and each index signature as the page writes it, `[key: string]`. A member with no name (a call or construct
 * signature) and a computed name it cannot print are handed to `unreadable`.
 */
function collectMemberKeys(members, out, unreadable) {
  for (const member of members) {
    if (
      ts.isPropertySignature(member) ||
      ts.isMethodSignature(member) ||
      ts.isGetAccessorDeclaration(member) ||
      ts.isSetAccessorDeclaration(member)
    ) {
      const name = memberName(member.name)
      if (name !== undefined) out.add(name)
      else unreadable(member)
    } else if (ts.isIndexSignatureDeclaration(member)) {
      const [param] = member.parameters
      out.add(`[${param.name.getText()}: ${normalizedText(param.type)}]`)
    } else {
      unreadable(member)
    }
  }
}

const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed })

/** A node's text as the TypeScript printer writes it, on one line: the same for two spellings of one declaration. */
function normalizedText(node) {
  return printer
    .printNode(ts.EmitHint.Unspecified, node, node.getSourceFile())
    .replace(/\s+/g, ' ')
    .replace(/;\s*}/g, ' }')
    .trim()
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
 * Collect the top-level member names of an object type, resolving the aliases and interfaces `typeDecls` holds. A part
 * whose keys cannot be read this way (a mapped type, a type parameter, a function type, a wrapper it does not know) is
 * handed to `unreadable` as its node, so a key it hides is a failure and never a silent pass. A conditional type's keys
 * are those of its two branches; what it tests is handed to `tested`, which a caller comparing two declarations reads
 * and one listing keys has no use for.
 */
function collectObjectKeys(typeNode, typeDecls, out, unreadable, visited = new Set(), tested = () => {}) {
  if (!typeNode) return
  const recur = (node, into = out) => collectObjectKeys(node, typeDecls, into, unreadable, visited, tested)
  if (ts.isParenthesizedTypeNode(typeNode)) {
    recur(typeNode.type)
    return
  }
  if (ts.isIntersectionTypeNode(typeNode) || ts.isUnionTypeNode(typeNode)) {
    for (const part of typeNode.types) recur(part)
    return
  }
  if (ts.isConditionalTypeNode(typeNode)) {
    tested(typeNode.checkType)
    tested(typeNode.extendsType)
    recur(typeNode.trueType)
    recur(typeNode.falseType)
    return
  }
  if (ts.isTypeLiteralNode(typeNode)) {
    collectMemberKeys(typeNode.members, out, unreadable)
    return
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    if (
      !collectReferenceKeys(
        typeNode,
        typeNode.typeName.text,
        typeNode.typeArguments,
        recur,
        typeDecls,
        out,
        unreadable,
        visited,
        tested,
      )
    )
      unreadable(typeNode)
    return
  }
  unreadable(typeNode)
}

/**
 * The keys of a reference to `name` with `typeArguments`, written as a type (`Pick<A, 'x'>`) or as what an interface
 * extends: a wrapper that keeps its first argument's keys, `Pick` or `Omit` of named keys, or a declaration
 * `typeDecls` holds. Returns whether it could read it.
 */
function collectReferenceKeys(node, name, typeArguments, recur, typeDecls, out, unreadable, visited, tested) {
  const [first, second] = typeArguments ?? []
  if (SAME_KEYS.has(name) && first) {
    recur(first)
    return true
  }
  if ((name === 'Pick' || name === 'Omit') && first && second) {
    const named = literalKeys(second)
    if (!named) return false
    const inner = new Set()
    recur(first, inner)
    for (const key of inner) if (named.includes(key) === (name === 'Pick')) out.add(key)
    return true
  }
  const decl = typeDecls.get(name)
  if (!decl) return false
  collectDeclKeys(decl, typeDecls, out, unreadable, visited, tested)
  return true
}

/** Collect the top-level member names of an interface (with what it extends) or a type alias. */
function collectDeclKeys(decl, typeDecls, out, unreadable, visited = new Set(), tested = () => {}) {
  const name = decl.name.text
  if (visited.has(name)) return
  const nextVisited = new Set(visited)
  nextVisited.add(name)
  if (ts.isTypeAliasDeclaration(decl)) {
    collectObjectKeys(decl.type, typeDecls, out, unreadable, nextVisited, tested)
    return
  }
  collectMemberKeys(decl.members, out, unreadable)
  for (const clause of decl.heritageClauses ?? []) {
    for (const expr of clause.types) {
      const recur = (node, into = out) => collectObjectKeys(node, typeDecls, into, unreadable, nextVisited, tested)
      const read =
        ts.isIdentifier(expr.expression) &&
        collectReferenceKeys(
          expr,
          expr.expression.text,
          expr.typeArguments,
          recur,
          typeDecls,
          out,
          unreadable,
          nextVisited,
          tested,
        )
      if (!read) unreadable(expr)
    }
  }
}

/** What `unreadable` was handed, as text: a node as the printer writes it, a description as it is. */
const partText = (part) => (typeof part === 'string' ? part : normalizedText(part))

/**
 * The keys of a declaration, the parts of it whose keys could not be read (`hidden`), and the types its conditional
 * types test (`tested`), each part and type as the printer writes it.
 */
function readDeclKeys(decl, typeDecls) {
  const keys = new Set()
  const hidden = []
  const tested = []
  collectDeclKeys(
    decl,
    typeDecls,
    keys,
    (part) => hidden.push(partText(part)),
    new Set(),
    (part) => tested.push(partText(part)),
  )
  return { keys, hidden, tested }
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
    if (optParam?.type) collectObjectKeys(optParam.type, typeDecls, out, (part) => unreadable(partText(part)))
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
  unreadable(partText(typeNode))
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

const EQUALS = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken])

/**
 * Whether a branch refuses what it was taken for: it calls what it calls (to say why) and returns a number other than
 * 0, and does nothing else.
 */
function refuses(statement) {
  return refusesWith(ts.isBlock(statement) ? statement.statements : [statement])
}
function refusesWith(statements) {
  const last = statements.at(-1)
  if (!last || !ts.isReturnStatement(last) || !last.expression) return false
  const code = unwrapExpression(last.expression)
  const value = ts.isNumericLiteral(code)
    ? Number(code.text)
    : ts.isPrefixUnaryExpression(code) &&
        code.operator === ts.SyntaxKind.MinusToken &&
        ts.isNumericLiteral(code.operand)
      ? -Number(code.operand.text)
      : 0
  return (
    value !== 0 &&
    statements.slice(0, -1).every((s) => ts.isExpressionStatement(s) && ts.isCallExpression(s.expression))
  )
}

/**
 * What `runGraphCli` (src/graph.ts) does with its arguments, read from the source without running it.
 *
 * Its arguments are `argv` and each `arg` read from it (`const arg = argv[i]`, `for (const arg of argv)`), and the
 * only things it may do with one are those this reads: test it in an `if`'s condition (or a `||` of tests) with
 * `arg === 'x'`, `arg.startsWith('x')` or `X.has(arg)` / `X.includes(arg)` over an array or `Set` of strings, or in the
 * cases of `switch (arg)`; and use it as a value: in a template, pushed onto a list (the files), `arg.slice(...)` for
 * the value after a `--x=` it has just tested, `argv[++i]` for the value after a flag, `argv.length` and
 * `...argv.slice(...)` pushed onto a list. Each other use is a problem, named with its line, since a flag could be
 * accepted there unseen (a `Map`, an `in`, a helper, a regex).
 *
 * A branch whose body only says why and returns a number other than 0 refuses what it tests; any other accepts it.
 * The branch testing `arg.startsWith('--')` (or `'-'`) is the refusal of every option not accepted before it, and it
 * must be one; a test that an earlier one in its `if` chain already takes is never reached and is a problem.
 *
 * Then every literal in src/graph.ts and the modules under src/ it imports that could name a flag has to be one of
 * the tests above: a string that is a flag, a template that starts as one, and, in src/graph.ts, a regex that could
 * match a `-` or a `RegExp` built at run time.
 */
function readRunGraphCli(sf, importedFiles) {
  const constants = new Map()
  let fn = null
  const visitDecls = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const list = node.parent
      if (ts.isVariableDeclarationList(list) && list.flags & ts.NodeFlags.Const) constants.set(node.name.text, node)
    }
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'runGraphCli' && node.body) fn = node
    ts.forEachChild(node, visitDecls)
  }
  visitDecls(sf)
  if (!fn) return null
  const argvName = fn.parameters[0] && ts.isIdentifier(fn.parameters[0].name) ? fn.parameters[0].name.text : undefined
  const problems = []
  const at = (node) => {
    const text = node.getText().replace(/\s+/g, ' ')
    const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1
    return `\`${text.length > 80 ? `${text.slice(0, 77)}...` : text}\` (src/graph.ts:${line})`
  }
  if (!argvName) return { flags: new Set(), problems: ['runGraphCli has no `argv` parameter this check can read'] }

  /** What an expression is, following a `const` it names to that constant's initializer. */
  const resolve = (node, seen = new Set()) => {
    const cur = unwrapExpression(node)
    if (ts.isIdentifier(cur) && constants.has(cur.text) && !seen.has(cur.text)) {
      seen.add(cur.text)
      return resolve(constants.get(cur.text).initializer, seen)
    }
    return cur
  }
  const read = new Set()
  const stringOf = (node) => {
    const cur = resolve(node)
    if (!ts.isStringLiteral(cur) && !ts.isNoSubstitutionTemplateLiteral(cur)) return undefined
    read.add(cur)
    return cur.text
  }
  /** The strings an array literal or `new Set([...])` holds, or `undefined` where it holds anything else. */
  const stringsOf = (node) => {
    const cur = resolve(node)
    if (
      ts.isNewExpression(cur) &&
      ts.isIdentifier(cur.expression) &&
      cur.expression.text === 'Set' &&
      cur.arguments?.length === 1
    )
      return stringsOf(cur.arguments[0])
    if (!ts.isArrayLiteralExpression(cur)) return undefined
    const texts = cur.elements.map((el) => stringOf(el))
    return texts.every((t) => t !== undefined) ? texts : undefined
  }

  // The names an argument is held under: `const arg = argv[i]` and `for (const arg of argv)`.
  const args = new Set()
  const isArgv = (node) => ts.isIdentifier(node) && node.text === argvName
  const findArgs = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapExpression(node.initializer)
      if (ts.isElementAccessExpression(init) && isArgv(init.expression) && ts.isIdentifier(init.argumentExpression))
        args.add(node.name.text)
    }
    if (ts.isForOfStatement(node) && isArgv(unwrapExpression(node.expression))) {
      const decl = node.initializer
      if (
        ts.isVariableDeclarationList(decl) &&
        decl.declarations.length === 1 &&
        ts.isIdentifier(decl.declarations[0].name)
      )
        args.add(decl.declarations[0].name.text)
    }
    ts.forEachChild(node, findArgs)
  }
  findArgs(fn.body)
  const isArg = (node) => ts.isIdentifier(unwrapExpression(node)) && args.has(unwrapExpression(node).text)

  /** The tests of an `if` condition: `null` where it is not a `||` of tests of an argument, `[]` where it tests none. */
  const testsOf = (cond) => {
    const cur = unwrapExpression(cond)
    if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      const left = testsOf(cur.left)
      const right = testsOf(cur.right)
      // A `||` of tests of the argument and of something else takes the branch for more than the tests say.
      if (!left || !right || (left.length === 0) !== (right.length === 0)) return null
      return [...left, ...right]
    }
    const test = testOf(cur)
    if (test) return test
    return mentionsArg(cur) ? null : []
  }
  /** One test of an argument, as the flags it takes (`exact` or `prefix`), or `undefined` if it is none. */
  const testOf = (node) => {
    if (ts.isBinaryExpression(node) && EQUALS.has(node.operatorToken.kind)) {
      const [subject, other] = isArg(node.left) ? [node.left, node.right] : [node.right, node.left]
      const text = isArg(subject) ? stringOf(other) : undefined
      return text === undefined ? undefined : [{ kind: 'exact', text, node }]
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.arguments.length === 1) {
      const method = node.expression.name.text
      if (method === 'startsWith' && isArg(node.expression.expression)) {
        const text = stringOf(node.arguments[0])
        return text === undefined ? undefined : [{ kind: 'prefix', text, node }]
      }
      if ((method === 'has' || method === 'includes') && isArg(node.arguments[0])) {
        const texts = stringsOf(node.expression.expression)
        return texts?.map((text) => ({ kind: 'exact', text, node }))
      }
    }
    return undefined
  }
  const mentionsArg = (node) => {
    let found = false
    const look = (n) => {
      if (found) return
      if (ts.isIdentifier(n) && args.has(n.text)) found = true
      else ts.forEachChild(n, look)
    }
    look(node)
    return found
  }

  // Each `if` chain and each `switch (arg)`, in order: what it accepts, what it refuses, and what is never reached.
  const flags = new Set()
  const unreadConditions = new Set()
  let refusesUnknown = false
  const takeTest = (test, refused, before) => {
    const coveredBy = before.find((b) =>
      b.kind === 'prefix' ? test.text.startsWith(b.text) : test.kind === 'exact' && test.text === b.text,
    )
    before.push(test)
    if (coveredBy) {
      problems.push(`${at(test.node)} is never reached: ${at(coveredBy.node)} takes it first`)
      return
    }
    const catchAll = test.kind === 'prefix' && CATCH_ALL_PREFIXES.has(test.text)
    if (!catchAll && !FLAG_RE.test(test.text)) {
      problems.push(`${at(test.node)} tests the argument for something that is not a flag`)
      return
    }
    if (catchAll) {
      if (refused) refusesUnknown = true
      else
        problems.push(
          `${at(test.node)} takes every other option and does not refuse it (end with \`return <non-zero>\`)`,
        )
    } else if (!refused) {
      flags.add(test.text)
    }
  }
  const walkChains = (node) => {
    if (ts.isIfStatement(node) && !(ts.isIfStatement(node.parent) && node.parent.elseStatement === node)) {
      const before = []
      for (
        let link = node;
        link;
        link = link.elseStatement && ts.isIfStatement(link.elseStatement) ? link.elseStatement : undefined
      ) {
        const tests = testsOf(link.expression)
        if (tests === null) {
          unreadConditions.add(link.expression)
          problems.push(`${at(link.expression)} is a condition on the argument this check cannot read`)
        } else for (const test of tests) takeTest(test, refuses(link.thenStatement), before)
      }
    }
    if (ts.isSwitchStatement(node) && isArg(node.expression)) {
      const before = []
      const clauses = node.caseBlock.clauses
      clauses.forEach((clause, i) => {
        if (!ts.isCaseClause(clause)) return
        const text = stringOf(clause.expression)
        if (text === undefined) {
          problems.push(`${at(clause.expression)} is a case of the argument this check cannot read`)
          return
        }
        // A case with no statements falls through to the next one's.
        let j = i
        while (j < clauses.length - 1 && !clauses[j].statements.length) j++
        takeTest({ kind: 'exact', text, node: clause.expression }, refusesWith(clauses[j].statements), before)
      })
    }
    ts.forEachChild(node, walkChains)
  }
  walkChains(fn.body)
  if (!refusesUnknown)
    problems.push(
      "runGraphCli has no branch this check reads as refusing an unknown option: `if (arg.startsWith('--')) { ...; return <non-zero> }`",
    )

  // Every use of `argv` and of an argument is one of the forms above.
  const isCondition = (test) => {
    let cur = test
    while (
      ts.isParenthesizedExpression(cur.parent) ||
      (ts.isBinaryExpression(cur.parent) && cur.parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    )
      cur = cur.parent
    return ts.isIfStatement(cur.parent) && cur.parent.expression === cur
  }
  const pushedOnto = (node) => {
    const call = node.parent
    return (
      ts.isCallExpression(call) &&
      call.arguments.length === 1 &&
      call.arguments[0] === node &&
      ts.isPropertyAccessExpression(call.expression) &&
      call.expression.name.text === 'push'
    )
  }
  const declaresConst = (node) => {
    const decl = outerOf(node).parent
    return (
      ts.isVariableDeclaration(decl) &&
      decl.initializer === outerOf(node) &&
      ts.isIdentifier(decl.name) &&
      ts.isVariableDeclarationList(decl.parent) &&
      decl.parent.flags & ts.NodeFlags.Const
    )
  }
  const allowedArgvUse = (ref) => {
    const p = ref.parent
    if (ts.isPropertyAccessExpression(p) && p.expression === ref && p.name.text === 'length') return true
    if (ts.isElementAccessExpression(p) && p.expression === ref) return declaresConst(p)
    if (ts.isForOfStatement(p) && p.expression === ref) return true
    if (ts.isPropertyAccessExpression(p) && p.expression === ref && p.name.text === 'slice') {
      const call = p.parent
      return (
        ts.isCallExpression(call) && call.expression === p && ts.isSpreadElement(call.parent) && pushedOnto(call.parent)
      )
    }
    return false
  }
  const allowedArgUse = (ref) => {
    const p = ref.parent
    if (ts.isVariableDeclaration(p) && p.name === ref) return true
    if (ts.isTemplateSpan(p) && p.expression === ref) return true
    if (pushedOnto(ref)) return true
    if (ts.isSwitchStatement(p) && p.expression === ref) return true
    if (ts.isCaseClause(p)) return false
    if (ts.isBinaryExpression(p) && EQUALS.has(p.operatorToken.kind)) return Boolean(testOf(p)) && isCondition(p)
    if (
      ts.isPropertyAccessExpression(p) &&
      p.expression === ref &&
      ts.isCallExpression(p.parent) &&
      p.parent.expression === p
    ) {
      const call = p.parent
      if (p.name.text === 'startsWith') return Boolean(testOf(call)) && isCondition(call)
      if (p.name.text === 'slice') {
        // The value after a `--x=` the branch it is in has just tested for.
        if (!declaresConst(call)) return false
        const block = outerOf(call).parent.parent.parent.parent
        const branch = block?.parent
        if (!ts.isBlock(block) || !ts.isIfStatement(branch) || branch.thenStatement !== block) return false
        const tests = testOf(unwrapExpression(branch.expression))
        return Boolean(tests?.length === 1 && tests[0].kind === 'prefix' && tests[0].text.endsWith('='))
      }
      return false
    }
    const call = p
    if (ts.isCallExpression(call) && call.arguments[0] === ref && ts.isPropertyAccessExpression(call.expression)) {
      const method = call.expression.name.text
      if (method === 'has' || method === 'includes') return Boolean(testOf(call)) && isCondition(call)
    }
    return false
  }
  /** A name that is not a reference: a property's, after a `.` or before a `:`. */
  const isPropertyName = (node) =>
    (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) ||
    (ts.isPropertyAssignment(node.parent) && node.parent.name === node)
  /** The whole expression a use is part of, for naming it. */
  const useOf = (node) => {
    let cur = node
    while (
      ts.isPropertyAccessExpression(cur.parent) ||
      ts.isElementAccessExpression(cur.parent) ||
      ts.isCallExpression(cur.parent) ||
      ts.isParenthesizedExpression(cur.parent) ||
      ts.isNonNullExpression(cur.parent) ||
      ts.isBinaryExpression(cur.parent) ||
      ts.isPrefixUnaryExpression(cur.parent)
    )
      cur = cur.parent
    return ts.isVariableDeclaration(cur.parent) ? cur.parent : cur
  }
  const checkUses = (node) => {
    // A condition already named as unreadable is not named again for each use inside it.
    if (unreadConditions.has(node)) return
    if (ts.isIdentifier(node) && !isPropertyName(node)) {
      if (node.text === argvName && !allowedArgvUse(node))
        problems.push(`${at(useOf(node))} reads argv in a way this check cannot`)
      else if (args.has(node.text) && !allowedArgUse(node))
        problems.push(`${at(useOf(node))} uses an argument in a way this check cannot read`)
    }
    ts.forEachChild(node, checkUses)
  }
  checkUses(fn.body)

  // Every literal that could name a flag is one of the tests read above, or only measured (`'--x='.length`).
  const isLengthOf = (node) => {
    const p = outerOf(node).parent
    return ts.isPropertyAccessExpression(p) && p.name.text === 'length'
  }
  const unread = new Set()
  const scanLiterals = (file, inGraph) => {
    const name = path.relative(ROOT, file.fileName)
    const where = (node) => `${name}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`
    const scan = (node) => {
      if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
        FLAG_RE.test(node.text) &&
        !read.has(node) &&
        !isLengthOf(node)
      )
        unread.add(`${JSON.stringify(node.text)} (${where(node)})`)
      else if (ts.isTemplateExpression(node) && /^-[^\s]*$/.test(node.head.text))
        problems.push(
          `a flag built from a template, \`${node.getText()}\` (${where(node)}), which this check cannot read`,
        )
      else if (
        inGraph &&
        ts.isRegularExpressionLiteral(node) &&
        REGEX_MATCHES_DASH.test(node.text.slice(1, node.text.lastIndexOf('/')))
      )
        problems.push(`a regex that could match a \`-\`, ${node.text} (${where(node)}), which this check cannot read`)
      else if (
        inGraph &&
        (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'RegExp'
      )
        problems.push(`a regex built at run time, \`${node.getText()}\` (${where(node)}), which this check cannot read`)
      ts.forEachChild(node, scan)
    }
    scan(file)
  }
  scanLiterals(sf, true)
  for (const file of importedFiles) scanLiterals(file, false)
  if (unread.size)
    problems.push(
      `flag-shaped string(s) runGraphCli does not test as a flag it accepts or refuses: ${[...unread].sort().join(', ')}`,
    )
  return { flags, problems }
}

/** An expression with the parentheses, `as`, `satisfies` and `!` around it. */
function outerOf(node) {
  let cur = node
  while (cur.parent && unwrapExpression(cur.parent) === node) cur = cur.parent
  return cur
}

/**
 * What in a regex's source could match a `-`: one written as itself or escaped (in a class or out), `.`, a negated
 * class, `\W`, `\D`, `\S`, a code point (`\x2d`, `\u002d`, `\u{2d}`), a property (`\p{...}`) or an octal escape.
 */
const REGEX_MATCHES_DASH = /-|\.|\[\^|\\[WDSPpxu0-7]/

/** The modules under src/ that `sf` imports, and theirs, parsed. */
function localImports(sf) {
  const found = new Map([[path.resolve(sf.fileName), sf]])
  const visit = (file) => {
    for (const stmt of file.statements) {
      if (!ts.isImportDeclaration(stmt) && !ts.isExportDeclaration(stmt)) continue
      const spec = stmt.moduleSpecifier
      if (!spec || !ts.isStringLiteral(spec) || !spec.text.startsWith('.')) continue
      const target = path.resolve(path.dirname(file.fileName), spec.text)
      if (found.has(target) || !target.startsWith(path.join(ROOT, 'src') + path.sep) || !fs.existsSync(target)) continue
      const parsed = parseTs(target, fs.readFileSync(target, 'utf8').replaceAll('\r\n', '\n'))
      found.set(target, parsed)
      visit(parsed)
    }
  }
  visit(sf)
  return [...found.values()].slice(1)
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

/**
 * The member each code span in a first cell leads with: `name` of `name(args)`, `readonly name` or `get name()`, or
 * `[Symbol.dispose]`. A modifier is one only when a name follows it, so a member named `readonly` is still read.
 */
function cellMembers(cell) {
  const names = []
  for (const span of cell.matchAll(/`([^`\n]+)`/g)) {
    const text = span[1].trim().replace(/^(?:readonly|get|set)\s+(?=[A-Za-z_$[])/, '')
    const match = /^(\[[^\]]+\]|[A-Za-z_$][\w$]*)/.exec(text)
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
            collectMemberKeys(stmt.type.members, options, () => {})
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
/**
 * The types a page's fences declare, then those the reports declare: a fence that names a type it does not declare
 * (`extends Pick<Clock, 'now'>`) means the package's type of that name.
 */
const withReportDecls = (docDecls, reportDecls) => new Map([...reportDecls, ...docDecls])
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
  const tested = []
  if (check.type) {
    for (const name of check.type) {
      checkedTypes.add(`${report.name}:${name}`)
      const decl = decls.get(name)
      if (!decl) hidden.push(`${name} (not declared in etc/${check.report})`)
      else
        collectDeclKeys(
          decl,
          decls,
          expected,
          (part) => hidden.push(partText(part)),
          new Set(),
          (part) => tested.push(partText(part)),
        )
    }
  } else {
    const [fnName, paramName] = check.param
    const fn = report.sf.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === fnName)
    const param = fn?.parameters.find((p) => ts.isIdentifier(p.name) && p.name.text === paramName)
    if (!param?.type) hidden.push(`${fnName}(${paramName}) (not declared in etc/${check.report})`)
    else collectObjectKeys(param.type, decls, expected, (part) => hidden.push(partText(part)))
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
    const read = readDeclKeys(decl, withReportDecls(docDecls, decls))
    compareParts(label, 'part(s) whose members cannot be read', [], read.hidden, errors)
    compareParts(label, 'conditional test(s)', tested, read.tested, errors)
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
  if (askScope && ts.isInterfaceDeclaration(askScope)) collectMemberKeys(askScope.members, askOwn, () => {})
  if (!omitted || !askOwn.size) {
    errors.push('Scope members: cannot read EventScope as Omit<Scope, ...> or AskScope as an interface')
    return
  }
  const all = ['EventScope', 'Scope', 'AskScope']
  const named = (scopes) => (scopes.length === all.length ? 'all scopes' : scopes.join(', '))
  for (const row of rows) {
    const cell = (row[1] ?? '').trim()
    const said = scopesSaid(cell, all)
    if (!said) {
      errors.push(
        `Scope members: "${cell}" is not \`All scopes\` or a list of \`EventScope\`, \`Scope\` and \`AskScope\` each named once`,
      )
      continue
    }
    for (const member of cellMembers(row[0])) {
      const on = askOwn.has(member) ? ['AskScope'] : omitted.includes(member) ? ['Scope', 'AskScope'] : all
      if (said.length !== on.length || !on.every((scope) => said.includes(scope)))
        errors.push(`Scope members: ${member} is on ${named(on)}, not ${named(said)}`)
    }
  }
}

/**
 * The scopes an "Available on" cell names: all of them for exactly `All scopes`, or those of a comma-separated list of
 * code spans, in any order, each a scope named once; `null` for anything else.
 */
function scopesSaid(cell, all) {
  if (cell === 'All scopes') return all
  const parts = cell.split(',').map((part) => part.trim())
  const scopes = parts.map((part) => /^`([A-Za-z]+)`$/.exec(part)?.[1])
  if (scopes.some((scope) => scope === undefined || !all.includes(scope))) return null
  return new Set(scopes).size === scopes.length ? scopes : null
}

let blockChecks = 0
for (const [, report] of reports) {
  const section = entrySections.get(report.name)
  if (section === undefined) continue
  const decls = declsFor(`${report.name}.api.md`)
  const exported = new Set(extractExportedSymbols(report.sf))
  const docDecls = indexTypeDecls(...tsFences(section, report.name))
  const readable = withReportDecls(docDecls, decls)
  for (const [name, decl] of docDecls) {
    if (!exported.has(name) || checkedTypes.has(`${report.name}:${name}`)) continue
    const label = `${name} (ts fence in ${report.name}'s section)`
    const reportDecl = decls.get(name)
    if (!reportDecl) {
      errors.push(`${label}: declared as a type, but etc/${report.name}.api.md exports ${name} as something else`)
      continue
    }
    const want = readDeclKeys(reportDecl, decls)
    const have = readDeclKeys(decl, readable)
    blockChecks++
    compareFieldSets(label, want.keys, have.keys, errors, 'member(s)')
    // What has no members to read (a function type, a mapped type, a literal, a type parameter) is held to the
    // report's text instead, part for part, and so is what a conditional type tests.
    compareParts(label, 'part(s) whose members cannot be read', want.hidden, have.hidden, errors)
    compareParts(label, 'conditional test(s)', want.tested, have.tested, errors)
  }
}

/** Two lists of printed parts, as multisets: what only the report has is missing, what only the page has is stale. */
function compareParts(label, what, expected, actual, errors) {
  const left = [...actual]
  const missing = []
  for (const part of expected) {
    const at = left.indexOf(part)
    if (at === -1) missing.push(part)
    else left.splice(at, 1)
  }
  if (missing.length) errors.push(`${label}: ${what} in the API report but not the page: ${missing.join(' ; ')}`)
  if (left.length) errors.push(`${label}: ${what} on the page but not in the API report: ${left.join(' ; ')}`)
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
    if (defDecl) collectDeclKeys(defDecl, decls, expectedDefKeys, (part) => hidden.push(partText(part)))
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
  const graphSrcSf = parseTs(GRAPH_SRC, fs.readFileSync(GRAPH_SRC, 'utf8').replaceAll('\r\n', '\n'))
  const accepted = readRunGraphCli(graphSrcSf, localImports(graphSrcSf))
  if (!accepted || accepted.flags.size === 0) {
    errors.push('runGraphCli flags: runGraphCli or its CLI flags not found in src/graph.ts')
  }
  for (const problem of accepted?.problems ?? []) errors.push(`runGraphCli flags: ${problem}`)
  if (accepted && accepted.flags.size > 0) {
    const expectedCliFlags = accepted.flags
    expectedCliFlagCount = expectedCliFlags.size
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
