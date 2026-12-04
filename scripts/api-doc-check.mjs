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
//   4. The `Def` keys table names every key of `Def` (etc/index.api.md + src/types.ts) and matches each key's
//      signature shape (function, object/record, value/name, array).
//   5. The `load(...)` options documented are every key of the options `Load` takes (src/types.ts), and every
//      object/union option shape and nested object property (e.g. `every?: number | { ms, first? }`) matches.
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
const OBJECT_BUILTINS = new Set(['Record', 'Pick', 'Omit'])
const NON_OBJECT_BUILTINS = new Set([
  'Array',
  'ReadonlyArray',
  'Promise',
  'PromiseLike',
  'Map',
  'Set',
  'ReadonlyMap',
  'ReadonlySet',
])
const SHAPE_LABELS = {
  function: 'function (=>)',
  object: 'object ({ ... })',
  value: 'value/name',
  array: 'array',
}

/**
 * Each documented members table or declaration block held to a type in a report. `type` names an interface or type
 * alias (several are one set of members); `param` names a function's parameter whose type is an object literal.
 * `table` is the first header cell of the table to read; without it, a `ts` fence declaring `type` is read.
 */
const MEMBER_CHECKS = [
  { report: 'graph.api.md', type: ['GraphOptions'], heading: /^####\s+`GraphOptions`(?:\s|$)/, table: 'Option' },
  { report: 'graph.api.md', type: ['StateGraph'], heading: /^####\s+`StateGraph`(?:\s|$)/ },
  { report: 'graph.api.md', type: ['GraphJson'], heading: /^####\s+`StateGraph`(?:\s|$)/ },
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
  { report: 'testing-core.api.md', type: ['ExploreStateOptions'], heading: /^####\s+`ExploreStateOptions`(?:\s|$)/ },
  { report: 'testing-core.api.md', type: ['ExploreStateResult'], heading: /^####\s+`ExploreStateResult`(?:\s|$)/ },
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
  const fence = splitFences(markdown).fences.find((f) => f.lang === 'ts')
  if (!fence) throw new Error(`${file}: missing \`\`\`ts code block`)
  return fence.body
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

/** Record a property/method type entry under `name` in a Map<string, Array<{ typeNode, isMethod }>>. */
function addMemberEntry(out, name, entry) {
  let list = out.get(name)
  if (!list) {
    list = []
    out.set(name, list)
  }
  list.push(entry)
}

/**
 * Add a type literal's or interface's members to `out`: its properties, methods and accessors by name (with their
 * type nodes), and each index signature as the page writes it, `[key: string]`. A member with no name (a call or
 * construct signature) and a computed name it cannot print are handed to `unreadable`.
 */
function collectMemberEntries(members, out, unreadable) {
  for (const member of members) {
    if (
      ts.isPropertySignature(member) ||
      ts.isMethodSignature(member) ||
      ts.isGetAccessorDeclaration(member) ||
      ts.isSetAccessorDeclaration(member)
    ) {
      const name = memberName(member.name)
      if (name === undefined) {
        unreadable(member)
        continue
      }
      addMemberEntry(out, name, {
        typeNode: ts.isPropertySignature(member) || ts.isGetAccessorDeclaration(member) ? (member.type ?? null) : null,
        isMethod: ts.isMethodSignature(member),
      })
    } else if (ts.isIndexSignatureDeclaration(member)) {
      const [param] = member.parameters
      addMemberEntry(out, `[${param.name.getText()}: ${normalizedText(param.type)}]`, {
        typeNode: member.type ?? null,
        isMethod: false,
      })
    } else {
      unreadable(member)
    }
  }
}

/** Add the member names of a type literal or interface to `out`. */
function collectMemberKeys(members, out, unreadable) {
  const entries = new Map()
  collectMemberEntries(members, entries, unreadable)
  for (const key of entries.keys()) out.add(key)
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

/**
 * Index top-level `interface` and `type` declarations across SourceFiles as `Map<name, Decl[]>`.
 * Within each file, all declarations of the same name are kept (preserving interface merging and exposing duplicates);
 * across files, earlier files win.
 */
function indexTypeDecls(...sourceFiles) {
  const map = new Map()
  for (const sf of sourceFiles) {
    if (!sf) continue
    const perFile = new Map()
    for (const stmt of sf.statements) {
      if (!ts.isInterfaceDeclaration(stmt) && !ts.isTypeAliasDeclaration(stmt)) continue
      const list = perFile.get(stmt.name.text) ?? []
      list.push(stmt)
      perFile.set(stmt.name.text, list)
    }
    for (const [name, list] of perFile) {
      if (!map.has(name)) map.set(name, list)
    }
  }
  return map
}

/** Index top-level `interface` and `type` declarations across all fences of one doc section, keeping every duplicate. */
function indexDocTypeDecls(sourceFiles) {
  const map = new Map()
  for (const sf of sourceFiles) {
    if (!sf) continue
    for (const stmt of sf.statements) {
      if (!ts.isInterfaceDeclaration(stmt) && !ts.isTypeAliasDeclaration(stmt)) continue
      const list = map.get(stmt.name.text) ?? []
      list.push(stmt)
      map.set(stmt.name.text, list)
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
 * Collect the top-level members of an object type as `Map<name, Entry[]>`, resolving the aliases and interfaces
 * `typeDecls` holds. A part whose keys cannot be read this way is handed to `unreadable` as its node, so a key it
 * hides is a failure and never a silent pass. A conditional type's members are those of its two branches; what it
 * tests is handed to `tested`.
 */
function collectObjectMembers(typeNode, typeDecls, out, unreadable, visited = new Set(), tested = () => {}) {
  if (!typeNode) return
  const recur = (node, into = out) => collectObjectMembers(node, typeDecls, into, unreadable, visited, tested)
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
    collectMemberEntries(typeNode.members, out, unreadable)
    return
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    if (
      !collectReferenceMembers(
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
 * Collect members visible to `keyof` on `typeNode` for `Pick`/`Omit`: for a union `A | B`, only keys present in every
 * branch are kept (matching TypeScript's `keyof (A | B) = (keyof A) & (keyof B)`). Returns `false` if any part is unreadable.
 */
function collectPickOmitSource(typeNode, typeDecls, out, visited, tested) {
  const node = unwrapParens(typeNode)
  if (!node) return false
  if (ts.isUnionTypeNode(node)) {
    const branches = []
    for (const part of node.types) {
      const branch = new Map()
      if (!collectPickOmitSource(part, typeDecls, branch, visited, tested)) return false
      branches.push(branch)
    }
    if (!branches.length) return false
    for (const [key, entries] of branches[0]) {
      if (!branches.every((b) => b.has(key))) continue
      for (const entry of entries) addMemberEntry(out, key, entry)
      for (let i = 1; i < branches.length; i++) {
        for (const entry of branches[i].get(key)) addMemberEntry(out, key, entry)
      }
    }
    return true
  }
  if (ts.isIntersectionTypeNode(node)) {
    for (const part of node.types) {
      if (!collectPickOmitSource(part, typeDecls, out, visited, tested)) return false
    }
    return true
  }
  if (ts.isConditionalTypeNode(node)) {
    tested(node.checkType)
    tested(node.extendsType)
    return (
      collectPickOmitSource(node.trueType, typeDecls, out, visited, tested) &&
      collectPickOmitSource(node.falseType, typeDecls, out, visited, tested)
    )
  }
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
    const name = node.typeName.text
    if (SAME_KEYS.has(name) && node.typeArguments?.[0]) {
      return collectPickOmitSource(node.typeArguments[0], typeDecls, out, visited, tested)
    }
    const decls = typeDecls.get(name)
    if (decls && decls.length === 1 && ts.isTypeAliasDeclaration(decls[0]) && !visited.has(name)) {
      const nextVisited = new Set(visited)
      nextVisited.add(name)
      return collectPickOmitSource(decls[0].type, typeDecls, out, nextVisited, tested)
    }
  }
  let hadUnreadable = false
  collectObjectMembers(
    node,
    typeDecls,
    out,
    () => {
      hadUnreadable = true
    },
    visited,
    tested,
  )
  return !hadUnreadable
}

/**
 * The members of a reference to `name` with `typeArguments`, written as a type (`Pick<A, 'x'>`) or as what an
 * interface extends: a wrapper that keeps its first argument's keys, `Pick` or `Omit` of named keys (refusing
 * unreadable inner types and `Pick` keys absent from the inner type), or a declaration `typeDecls` holds.
 */
function collectReferenceMembers(node, name, typeArguments, recur, typeDecls, out, unreadable, visited, tested) {
  const [first, second] = typeArguments ?? []
  if (SAME_KEYS.has(name) && first) {
    recur(first)
    return true
  }
  if ((name === 'Pick' || name === 'Omit') && first && second) {
    const named = literalKeys(second)
    if (!named) return false
    const inner = new Map()
    const innerTested = []
    if (!collectPickOmitSource(first, typeDecls, inner, visited, (part) => innerTested.push(part))) return false
    if (name === 'Pick' && named.some((key) => !inner.has(key))) return false
    for (const part of innerTested) tested(part)
    for (const [key, entries] of inner) {
      if (named.includes(key) === (name === 'Pick')) {
        for (const entry of entries) addMemberEntry(out, key, entry)
      }
    }
    return true
  }
  const decls = typeDecls.get(name)
  if (!decls || decls.length === 0) return false
  if (decls.length > 1 && !decls.every((d) => ts.isInterfaceDeclaration(d))) {
    unreadable(`duplicate declaration of ${name}`)
    return true
  }
  for (const decl of decls) collectDeclMembers(decl, typeDecls, out, unreadable, visited, tested)
  return true
}

/** Collect the top-level members of an interface (with what it extends) or a type alias. */
function collectDeclMembers(decl, typeDecls, out, unreadable, visited = new Set(), tested = () => {}) {
  const name = decl.name.text
  if (visited.has(name)) return
  const nextVisited = new Set(visited)
  nextVisited.add(name)
  if (ts.isTypeAliasDeclaration(decl)) {
    collectObjectMembers(decl.type, typeDecls, out, unreadable, nextVisited, tested)
    return
  }
  collectMemberEntries(decl.members, out, unreadable)
  for (const clause of decl.heritageClauses ?? []) {
    for (const expr of clause.types) {
      const recur = (node, into = out) => collectObjectMembers(node, typeDecls, into, unreadable, nextVisited, tested)
      const read =
        ts.isIdentifier(expr.expression) &&
        collectReferenceMembers(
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

/** Collect the top-level member names of an object type into a `Set`. */
function collectObjectKeys(typeNode, typeDecls, out, unreadable, visited = new Set(), tested = () => {}) {
  const members = new Map()
  collectObjectMembers(typeNode, typeDecls, members, unreadable, visited, tested)
  for (const key of members.keys()) out.add(key)
}

/** Collect the top-level member names of a declaration (or merged interface declarations) into a `Set`. */
function collectDeclsKeys(decls, typeDecls, out, unreadable, visited = new Set(), tested = () => {}) {
  if (decls.length > 1 && !decls.every((d) => ts.isInterfaceDeclaration(d))) {
    unreadable(`duplicate declaration of ${decls[0].name.text}`)
    return
  }
  const members = new Map()
  for (const decl of decls) collectDeclMembers(decl, typeDecls, members, unreadable, visited, tested)
  for (const key of members.keys()) out.add(key)
}

/** What `unreadable` was handed, as text: a node as the printer writes it, a description as it is. */
const partText = (part) => (typeof part === 'string' ? part : normalizedText(part))

/**
 * The keys of a declaration (or merged interfaces), the parts whose keys could not be read (`hidden`), and the types
 * its conditional types test (`tested`), each part and type as the printer writes it.
 */
function readDeclsKeys(decls, typeDecls) {
  const keys = new Set()
  const hidden = []
  const tested = []
  collectDeclsKeys(
    Array.isArray(decls) ? decls : [decls],
    typeDecls,
    keys,
    (part) => hidden.push(partText(part)),
    new Set(),
    (part) => tested.push(partText(part)),
  )
  return { keys, hidden, tested }
}

/** Collect option entries from the `options` parameter (or the last) of every call signature `typeNode` resolves to. */
function collectCallOptionMembers(typeNode, typeDecls, out, unreadable, visited = new Set()) {
  if (!typeNode) return
  if (ts.isParenthesizedTypeNode(typeNode)) {
    collectCallOptionMembers(typeNode.type, typeDecls, out, unreadable, visited)
    return
  }
  if (ts.isIntersectionTypeNode(typeNode) || ts.isUnionTypeNode(typeNode)) {
    for (const part of typeNode.types) collectCallOptionMembers(part, typeDecls, out, unreadable, visited)
    return
  }
  const inspectParams = (params) => {
    const optParam = params.find((p) => ts.isIdentifier(p.name) && p.name.text === 'options') ?? params.at(-1)
    if (optParam?.type) collectObjectMembers(optParam.type, typeDecls, out, (part) => unreadable(partText(part)))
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
    const decls = typeDecls.get(name)
    if (decls && decls.length > 0) {
      if (decls.length > 1 && !decls.every((d) => ts.isInterfaceDeclaration(d))) {
        unreadable(`duplicate declaration of ${name}`)
        return
      }
      const nextVisited = new Set(visited)
      nextVisited.add(name)
      for (const decl of decls) {
        if (ts.isTypeAliasDeclaration(decl))
          collectCallOptionMembers(decl.type, typeDecls, out, unreadable, nextVisited)
        else signaturesOf(decl.members)
      }
      return
    }
  }
  unreadable(partText(typeNode))
}

/** Unwrap nested parentheses around a TS TypeNode. */
function unwrapParens(typeNode) {
  let node = typeNode
  while (node && ts.isParenthesizedTypeNode(node)) node = node.type
  return node
}

/** Classify a TS TypeNode into high-level signature shapes: `'function'`, `'object'`, `'value'`, `'array'`. */
function classifyTypeShapes(typeNode, typeDecls, out, visited = new Set()) {
  const node = unwrapParens(typeNode)
  if (!node) return
  if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
    for (const part of node.types) classifyTypeShapes(part, typeDecls, out, visited)
    return
  }
  if (ts.isConditionalTypeNode(node)) {
    classifyTypeShapes(node.trueType, typeDecls, out, visited)
    classifyTypeShapes(node.falseType, typeDecls, out, visited)
    return
  }
  if (ts.isFunctionTypeNode(node) || ts.isConstructorTypeNode(node)) {
    out.add('function')
    return
  }
  if (ts.isMappedTypeNode(node)) {
    out.add('object')
    return
  }
  if (ts.isTypeLiteralNode(node)) {
    const hasCall = node.members.some((m) => ts.isCallSignatureDeclaration(m))
    const hasNonCall = node.members.some((m) => !ts.isCallSignatureDeclaration(m))
    if (hasCall) out.add('function')
    if (hasNonCall || node.members.length === 0) out.add('object')
    return
  }
  if (ts.isArrayTypeNode(node) || ts.isTupleTypeNode(node)) {
    out.add('array')
    return
  }
  if (ts.isTypeOperatorNode(node)) {
    if (node.operator === ts.SyntaxKind.ReadonlyKeyword) classifyTypeShapes(node.type, typeDecls, out, visited)
    else out.add('value')
    return
  }
  if (ts.isIndexedAccessTypeNode(node)) {
    classifyIndexedAccessShapes(node, typeDecls, out, visited)
    return
  }
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
    classifyTypeReferenceShapes(node, typeDecls, out, visited)
    return
  }
  if (ts.isLiteralTypeNode(node) || ts.isTemplateLiteralTypeNode(node) || ts.isTypeQueryNode(node)) {
    out.add('value')
    return
  }
  if (
    node.kind === ts.SyntaxKind.NeverKeyword ||
    node.kind === ts.SyntaxKind.UndefinedKeyword ||
    node.kind === ts.SyntaxKind.VoidKeyword
  ) {
    return
  }
  if (node.kind === ts.SyntaxKind.ObjectKeyword) {
    out.add('object')
    return
  }
  out.add('value')
}

function classifyIndexedAccessShapes(node, typeDecls, out, visited) {
  const obj = unwrapParens(node.objectType)
  if (obj && ts.isMappedTypeNode(obj)) {
    const paramName = obj.typeParameter.name.text
    const val = unwrapParens(obj.type)
    if (val && ts.isTypeReferenceNode(val) && ts.isIdentifier(val.typeName) && val.typeName.text === paramName) {
      if (obj.typeParameter.constraint) classifyTypeShapes(obj.typeParameter.constraint, typeDecls, out, visited)
      else out.add('value')
    } else if (val) {
      classifyTypeShapes(val, typeDecls, out, visited)
    } else {
      out.add('value')
    }
    return
  }
  if (
    obj &&
    ts.isTypeLiteralNode(obj) &&
    ts.isLiteralTypeNode(node.indexType) &&
    ts.isStringLiteral(node.indexType.literal)
  ) {
    const target = node.indexType.literal.text
    const prop = obj.members.find(
      (m) => (ts.isPropertySignature(m) || ts.isMethodSignature(m)) && memberName(m.name) === target,
    )
    if (prop && ts.isMethodSignature(prop)) out.add('function')
    else if (prop && ts.isPropertySignature(prop) && prop.type) classifyTypeShapes(prop.type, typeDecls, out, visited)
    else out.add('value')
    return
  }
  out.add('value')
}

function classifyTypeReferenceShapes(node, typeDecls, out, visited) {
  const name = node.typeName.text
  if (OBJECT_BUILTINS.has(name)) {
    out.add('object')
    return
  }
  if (SAME_KEYS.has(name) && node.typeArguments?.[0]) {
    classifyTypeShapes(node.typeArguments[0], typeDecls, out, visited)
    return
  }
  if (name === 'Array' || name === 'ReadonlyArray') {
    out.add('array')
    return
  }
  if (NON_OBJECT_BUILTINS.has(name)) {
    out.add('value')
    return
  }
  const decls = typeDecls.get(name)
  if (decls && decls.length > 0) {
    classifyDeclsShapes(name, decls, typeDecls, out, visited)
    return
  }
  out.add('value')
}

/** Classify a declaration list (and heritage chains) into high-level shapes. */
function classifyDeclsShapes(name, decls, typeDecls, out, visited) {
  if (visited.has(name)) return
  visited.add(name)
  for (const decl of decls) {
    if (ts.isTypeAliasDeclaration(decl)) {
      classifyTypeShapes(decl.type, typeDecls, out, visited)
      continue
    }
    const hasCall = decl.members.some((m) => ts.isCallSignatureDeclaration(m))
    const hasNonCall = decl.members.some((m) => !ts.isCallSignatureDeclaration(m))
    if (hasCall) out.add('function')
    if (hasNonCall || (!hasCall && !(decl.heritageClauses?.length > 0))) out.add('object')
    for (const clause of decl.heritageClauses ?? []) {
      for (const expr of clause.types) {
        if (!ts.isIdentifier(expr.expression)) continue
        const baseName = expr.expression.text
        const base = typeDecls.get(baseName)
        if (base) classifyDeclsShapes(baseName, base, typeDecls, out, visited)
      }
    }
  }
}

/** Collect nested object property names from any object literal or non-callable interface reachable in `typeNode`. */
function collectNestedObjectKeys(typeNode, typeDecls, out, visited = new Set()) {
  const node = unwrapParens(typeNode)
  if (!node) return
  if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
    for (const part of node.types) collectNestedObjectKeys(part, typeDecls, out, visited)
    return
  }
  if (ts.isConditionalTypeNode(node)) {
    collectNestedObjectKeys(node.trueType, typeDecls, out, visited)
    collectNestedObjectKeys(node.falseType, typeDecls, out, visited)
    return
  }
  if (ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword) {
    collectNestedObjectKeys(node.type, typeDecls, out, visited)
    return
  }
  if (ts.isTypeLiteralNode(node)) {
    collectMemberKeys(node.members, out, () => {})
    return
  }
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
    const name = node.typeName.text
    if (SAME_KEYS.has(name) && node.typeArguments?.[0]) {
      collectNestedObjectKeys(node.typeArguments[0], typeDecls, out, visited)
      return
    }
    if ((name === 'Pick' || name === 'Omit') && node.typeArguments?.[0] && node.typeArguments?.[1]) {
      const named = literalKeys(node.typeArguments[1])
      if (!named) return
      const inner = new Map()
      if (!collectPickOmitSource(node.typeArguments[0], typeDecls, inner, visited, () => {})) return
      if (name === 'Pick' && named.some((key) => !inner.has(key))) return
      for (const key of inner.keys()) {
        if (named.includes(key) === (name === 'Pick')) out.add(key)
      }
      return
    }
    if (NON_OBJECT_BUILTINS.has(name) || OBJECT_BUILTINS.has(name)) return
    const decls = typeDecls.get(name)
    if (decls) collectDeclsNestedKeys(name, decls, typeDecls, out, visited)
  }
}

/** Collect nested property names from declarations and their heritage chains. */
function collectDeclsNestedKeys(name, decls, typeDecls, out, visited) {
  if (visited.has(name)) return
  visited.add(name)
  for (const decl of decls) {
    if (ts.isTypeAliasDeclaration(decl)) {
      collectNestedObjectKeys(decl.type, typeDecls, out, visited)
      continue
    }
    if (decl.members.some((m) => ts.isCallSignatureDeclaration(m))) continue
    collectMemberKeys(decl.members, out, () => {})
    for (const clause of decl.heritageClauses ?? []) {
      for (const expr of clause.types) {
        if (!ts.isIdentifier(expr.expression)) continue
        const baseName = expr.expression.text
        const base = typeDecls.get(baseName)
        if (base) collectDeclsNestedKeys(baseName, base, typeDecls, out, visited)
      }
    }
  }
}

/** Classify all member entries collected for a key into `{ shapes: Set<string>, nestedKeys: Set<string> }`. */
function inspectMemberEntries(entries, typeDecls, shapes = new Set(), nestedKeys = new Set()) {
  for (const entry of entries) {
    if (entry.isMethod) {
      shapes.add('function')
    } else if (entry.typeNode) {
      classifyTypeShapes(entry.typeNode, typeDecls, shapes)
      collectNestedObjectKeys(entry.typeNode, typeDecls, nestedKeys)
    }
  }
  return { shapes, nestedKeys }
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
  let list = [...statements]
  for (;;) {
    while (
      list.length > 1 &&
      ts.isBreakStatement(list.at(-1)) &&
      (ts.isBlock(list.at(-2)) || ts.isReturnStatement(list.at(-2)))
    ) {
      list.pop()
    }
    if (list.length === 1 && ts.isBlock(list[0])) {
      list = [...list[0].statements]
      continue
    }
    break
  }
  const last = list.at(-1)
  if (!last || !ts.isReturnStatement(last) || !last.expression) return false
  const code = unwrapExpression(last.expression)
  const value = ts.isNumericLiteral(code)
    ? Number(code.text)
    : ts.isPrefixUnaryExpression(code) &&
        code.operator === ts.SyntaxKind.MinusToken &&
        ts.isNumericLiteral(code.operand)
      ? -Number(code.operand.text)
      : 0
  return value !== 0 && list.slice(0, -1).every((s) => ts.isExpressionStatement(s) && ts.isCallExpression(s.expression))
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
  const stringOf = (node, record = true) => {
    const cur = resolve(node)
    if (!ts.isStringLiteral(cur) && !ts.isNoSubstitutionTemplateLiteral(cur)) return undefined
    if (record) read.add(cur)
    return cur.text
  }
  /** The strings an array literal or `new Set([...])` holds, or `undefined` where it holds anything else. */
  const stringsOf = (node, record = true) => {
    const cur = resolve(node)
    if (
      ts.isNewExpression(cur) &&
      ts.isIdentifier(cur.expression) &&
      cur.expression.text === 'Set' &&
      cur.arguments?.length === 1
    )
      return stringsOf(cur.arguments[0], record)
    if (!ts.isArrayLiteralExpression(cur)) return undefined
    const texts = cur.elements.map((el) => stringOf(el, record))
    return texts.every((t) => t !== undefined) ? texts : undefined
  }

  // The names an argument is held under: `const arg = argv[i]` and `for (const arg of argv)`.
  const args = new Set()
  const isArgv = (node) => ts.isIdentifier(node) && node.text === argvName
  const isConstSingleArgForOf = (node) => {
    const decl = node.initializer
    return (
      ts.isVariableDeclarationList(decl) &&
      Boolean(decl.flags & ts.NodeFlags.Const) &&
      decl.declarations.length === 1 &&
      ts.isIdentifier(decl.declarations[0].name)
    )
  }
  const findArgs = (node) => {
    if (ts.isFunctionLike(node) && node !== fn) return
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapExpression(node.initializer)
      if (
        ts.isElementAccessExpression(init) &&
        isArgv(init.expression) &&
        ts.isIdentifier(unwrapExpression(init.argumentExpression))
      )
        args.add(node.name.text)
    }
    if (ts.isForOfStatement(node) && isArgv(unwrapExpression(node.expression)) && isConstSingleArgForOf(node)) {
      args.add(node.initializer.declarations[0].name.text)
    }
    ts.forEachChild(node, findArgs)
  }
  findArgs(fn.body)
  const isArg = (node) => ts.isIdentifier(unwrapExpression(node)) && args.has(unwrapExpression(node).text)

  /** The tests of an `if` condition: `null` where it is not a `||` of tests of an argument, `[]` where it tests none. */
  const testsOf = (cond, record = true) => {
    const cur = unwrapExpression(cond)
    if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      const left = testsOf(cur.left, record)
      const right = testsOf(cur.right, record)
      // A `||` of tests of the argument and of something else takes the branch for more than the tests say.
      if (!left || !right || (left.length === 0) !== (right.length === 0)) return null
      return [...left, ...right]
    }
    const test = testOf(cur, record)
    if (test) return test
    return mentionsArg(cur) ? null : []
  }
  /** One test of an argument, as the flags it takes (`exact` or `prefix`), or `undefined` if it is none. */
  const testOf = (node, record = true) => {
    if (ts.isBinaryExpression(node) && EQUALS.has(node.operatorToken.kind)) {
      const [subject, other] = isArg(node.left) ? [node.left, node.right] : [node.right, node.left]
      const text = isArg(subject) ? stringOf(other, record) : undefined
      return text === undefined ? undefined : [{ kind: 'exact', text, node }]
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.arguments.length === 1) {
      const method = node.expression.name.text
      if (method === 'startsWith' && isArg(node.expression.expression)) {
        const text = stringOf(node.arguments[0], record)
        return text === undefined ? undefined : [{ kind: 'prefix', text, node }]
      }
      if ((method === 'has' || method === 'includes') && isArg(node.arguments[0])) {
        const texts = stringsOf(node.expression.expression, record)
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
  const covers = (a, b) => (a.kind === 'prefix' ? b.text.startsWith(a.text) : b.kind === 'exact' && b.text === a.text)
  const overlaps = (a, b) => covers(a, b) || covers(b, a)
  const takeTest = (test, refused, before) => {
    const coveredBy = before.find((b) => covers(b, test) && !b.except?.some((e) => overlaps(e, test)))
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
    if (!catchAll && test.kind === 'prefix' && !test.text.endsWith('=')) {
      problems.push(`${at(test.node)} tests a prefix flag without a trailing \`=\``)
      return
    }
    if (!catchAll && test.kind === 'exact' && test.text.endsWith('=')) {
      problems.push(`${at(test.node)} tests an exact flag ending in \`=\``)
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
  const exits = (stmt) => {
    if (!stmt) return false
    if (
      ts.isReturnStatement(stmt) ||
      ts.isBreakStatement(stmt) ||
      ts.isContinueStatement(stmt) ||
      ts.isThrowStatement(stmt)
    )
      return true
    if (ts.isBlock(stmt)) return stmt.statements.length > 0 && exits(stmt.statements.at(-1))
    if (ts.isIfStatement(stmt)) return exits(stmt.thenStatement) && exits(stmt.elseStatement)
    return false
  }
  const walkStatements = (statements, inherited) => {
    let current = [...inherited]
    for (const stmt of statements) {
      if (ts.isIfStatement(stmt)) current = walkIfChain(stmt, current)
      else walkChains(stmt, current)
    }
  }
  const walkIfChain = (node, inherited) => {
    const before = [...inherited]
    const nonExiting = []
    const exited = []
    let opaqueNonExiting = false
    let link = node
    while (link) {
      const prior = [...before]
      const tests = testsOf(link.expression)
      const branchExits = exits(link.thenStatement)
      if (tests === null) {
        unreadConditions.add(link.expression)
        problems.push(`${at(link.expression)} is a condition on the argument this check cannot read`)
        if (!branchExits) opaqueNonExiting = true
      } else {
        for (const test of tests) takeTest(test, refuses(link.thenStatement), before)
        if (!branchExits) {
          if (tests.length) nonExiting.push(...tests)
          else opaqueNonExiting = true
        } else if (!opaqueNonExiting) {
          const except = nonExiting.length ? [...nonExiting] : undefined
          for (const test of tests) exited.push(except ? { ...test, except } : test)
        }
      }
      walkChains(link.thenStatement, prior)
      if (link.elseStatement && ts.isIfStatement(link.elseStatement)) {
        link = link.elseStatement
      } else {
        if (link.elseStatement) walkChains(link.elseStatement, [...before])
        break
      }
    }
    return exited.length ? [...inherited, ...exited] : inherited
  }
  const walkSwitch = (node, inherited) => {
    const before = [...inherited]
    const clauses = node.caseBlock.clauses
    clauses.forEach((clause, i) => {
      const prior = [...before]
      if (ts.isCaseClause(clause)) {
        const text = stringOf(clause.expression)
        if (text === undefined) {
          problems.push(`${at(clause.expression)} is a case of the argument this check cannot read`)
        } else {
          // A case with no statements falls through to the next one's.
          let j = i
          while (j < clauses.length - 1 && !clauses[j].statements.length) j++
          takeTest({ kind: 'exact', text, node: clause.expression }, refusesWith(clauses[j].statements), before)
        }
      }
      const nextInherited = ts.isDefaultClause(clause) ? [...before] : prior
      walkStatements(clause.statements, nextInherited)
    })
  }
  const walkChains = (node, inherited = []) => {
    if (ts.isFunctionLike(node) && node !== fn) return
    if (ts.isBlock(node)) {
      walkStatements(node.statements, inherited)
      return
    }
    if (ts.isIfStatement(node)) {
      walkIfChain(node, inherited)
      return
    }
    if (ts.isSwitchStatement(node) && isArg(node.expression)) {
      walkSwitch(node, inherited)
      return
    }
    ts.forEachChild(node, (child) => walkChains(child, inherited))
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
  const pushedTargets = new Set()
  const pushedOnto = (node) => {
    const call = node.parent
    if (
      ts.isCallExpression(call) &&
      call.arguments.length === 1 &&
      call.arguments[0] === node &&
      ts.isPropertyAccessExpression(call.expression) &&
      call.expression.name.text === 'push' &&
      ts.isIdentifier(call.expression.expression)
    ) {
      pushedTargets.add(call.expression.expression.text)
      return true
    }
    return false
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
  const isArgSwitchCase = (clause) =>
    ts.isCaseClause(clause) &&
    ts.isCaseBlock(clause.parent) &&
    ts.isSwitchStatement(clause.parent.parent) &&
    isArg(clause.parent.parent.expression) &&
    stringOf(clause.expression, false) !== undefined
  const isInsideExactFlagBranch = (node) => {
    const stmt = outerOf(node).parent?.parent?.parent
    if (!stmt || !ts.isVariableStatement(stmt)) return false
    const container = stmt.parent
    if (isArgSwitchCase(container)) return true
    if (!ts.isBlock(container)) return false
    if (isArgSwitchCase(container.parent)) return true
    const branch = container.parent
    if (!ts.isIfStatement(branch) || branch.thenStatement !== container) return false
    const tests = testsOf(branch.expression, false)
    return Boolean(tests && tests.length > 0 && tests.every((t) => t.kind === 'exact'))
  }
  const isPreIncrementId = (node) =>
    ts.isPrefixUnaryExpression(node) &&
    node.operator === ts.SyntaxKind.PlusPlusToken &&
    ts.isIdentifier(unwrapExpression(node.operand))
  const allowedArgvUse = (ref) => {
    const p = ref.parent
    if (ts.isPropertyAccessExpression(p) && p.expression === ref && p.name.text === 'length') return true
    if (ts.isElementAccessExpression(p) && p.expression === ref) {
      if (!declaresConst(p)) return false
      const idx = unwrapExpression(p.argumentExpression)
      if (ts.isIdentifier(idx)) return true
      return isPreIncrementId(idx) && isInsideExactFlagBranch(p)
    }
    if (ts.isForOfStatement(p) && p.expression === ref) return isConstSingleArgForOf(p)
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
    if (ts.isBinaryExpression(p) && EQUALS.has(p.operatorToken.kind)) return Boolean(testOf(p, false)) && isCondition(p)
    if (
      ts.isPropertyAccessExpression(p) &&
      p.expression === ref &&
      ts.isCallExpression(p.parent) &&
      p.parent.expression === p
    ) {
      const call = p.parent
      if (p.name.text === 'startsWith') return Boolean(testOf(call, false)) && isCondition(call)
      if (p.name.text === 'slice') {
        // The value after a `--x=` the branch it is in has just tested for.
        if (!declaresConst(call)) return false
        const block = outerOf(call).parent.parent.parent.parent
        const branch = block?.parent
        if (!ts.isBlock(block) || !ts.isIfStatement(branch) || branch.thenStatement !== block) return false
        const tests = testOf(unwrapExpression(branch.expression), false)
        return Boolean(tests?.length === 1 && tests[0].kind === 'prefix' && tests[0].text.endsWith('='))
      }
      return false
    }
    const call = p
    if (ts.isCallExpression(call) && call.arguments[0] === ref && ts.isPropertyAccessExpression(call.expression)) {
      const method = call.expression.name.text
      if (method === 'has' || method === 'includes') return Boolean(testOf(call, false)) && isCondition(call)
    }
    return false
  }
  const allowedPushedTargetUse = (ref) => {
    const p = ref.parent
    if (
      ts.isVariableDeclaration(p) &&
      p.name === ref &&
      p.initializer &&
      ts.isArrayLiteralExpression(unwrapExpression(p.initializer)) &&
      unwrapExpression(p.initializer).elements.length === 0 &&
      ts.isVariableDeclarationList(p.parent) &&
      Boolean(p.parent.flags & ts.NodeFlags.Const)
    )
      return true
    if (ts.isPropertyAccessExpression(p) && p.expression === ref) {
      if (p.name.text === 'length') return true
      if (p.name.text === 'push' && ts.isCallExpression(p.parent) && p.parent.expression === p) return true
    }
    if (
      ts.isCallExpression(p) &&
      p.arguments[0] === ref &&
      ts.isIdentifier(p.expression) &&
      p.expression.text === 'analyseGraphs'
    )
      return true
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
  const checkUses = (node, inNested = false) => {
    // A condition already named as unreadable is not named again for each use inside it.
    if (unreadConditions.has(node)) return
    const nextNested = inNested || (ts.isFunctionLike(node) && node !== fn)
    if (ts.isIdentifier(node) && !isPropertyName(node)) {
      if (node.text === argvName && (nextNested || !allowedArgvUse(node)))
        problems.push(`${at(useOf(node))} reads argv in a way this check cannot`)
      else if (args.has(node.text) && (nextNested || !allowedArgUse(node)))
        problems.push(`${at(useOf(node))} uses an argument in a way this check cannot read`)
    }
    ts.forEachChild(node, (child) => checkUses(child, nextNested))
  }
  checkUses(fn.body)
  if (pushedTargets.size) {
    const declaredTargets = new Set()
    const checkPushedTargets = (node, inNested = false) => {
      const nextNested = inNested || (ts.isFunctionLike(node) && node !== fn)
      if (ts.isIdentifier(node) && !isPropertyName(node) && pushedTargets.has(node.text)) {
        if (nextNested || !allowedPushedTargetUse(node))
          problems.push(`${at(useOf(node))} reads pushed arguments \`${node.text}\` in a way this check cannot`)
        else if (ts.isVariableDeclaration(node.parent) && node.parent.name === node) declaredTargets.add(node.text)
      }
      ts.forEachChild(node, (child) => checkPushedTargets(child, nextNested))
    }
    checkPushedTargets(fn.body)
    for (const target of pushedTargets) {
      if (!declaredTargets.has(target))
        problems.push(`pushed arguments target \`${target}\` is not declared as a local \`const ${target} = []\``)
    }
  }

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
        regexCouldMatchDash(node.text.slice(1, node.text.lastIndexOf('/')))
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

const CLASS_ESCAPES = { b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 }

/** Read one character-class atom starting at `i` inside `[...]`, reporting whether it is a literal char or matches `-`. */
function readClassChar(source, i) {
  const ch = source[i]
  if (ch !== '\\') return { code: ch.charCodeAt(0), next: i + 1, matchesDash: ch === '-', literal: true }
  const esc = source[i + 1]
  if (esc === undefined) return { code: -1, next: i + 1, matchesDash: false, literal: false }
  if (esc === '-' || /[WDSPpxuc0-7]/.test(esc)) return { code: -1, next: i + 2, matchesDash: true, literal: false }
  if (/[wds]/.test(esc)) return { code: -1, next: i + 2, matchesDash: false, literal: false }
  return { code: CLASS_ESCAPES[esc] ?? esc.charCodeAt(0), next: i + 2, matchesDash: false, literal: true }
}

/**
 * Whether a regex literal's source could match a `-`: a literal or escaped `-`, an unescaped `.` outside a character
 * class, a negated character class `[^...]`, a character-class range spanning ASCII 45 (`[,-.]`, `[+-/]`), a literal
 * leading/trailing `-` in a class (`[-a]`, `[a-]`), `\W`, `\D`, `\S`, a code point (`\x`, `\u`), a property (`\p`, `\P`)
 * or an octal escape (`\0`-`\7`), without falsely flagging escaped literals (`\.`, `\\W`) or non-dash ranges (`[a-z]`).
 */
function regexCouldMatchDash(source) {
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    if (ch === '\\') {
      const next = source[i + 1]
      if (next === '-' || (next !== undefined && /[WDSPpxu0-7]/.test(next))) return true
      i += 2
      continue
    }
    if (ch === '[') {
      i++
      if (source[i] === '^') return true
      let prev = null
      while (i < source.length && source[i] !== ']') {
        if (source[i] === '-' && prev !== null && i + 1 < source.length && source[i + 1] !== ']') {
          const end = readClassChar(source, i + 1)
          if (end.matchesDash || !end.literal || (prev <= 45 && 45 <= end.code)) return true
          prev = null
          i = end.next
          continue
        }
        const cur = readClassChar(source, i)
        if (cur.matchesDash) return true
        prev = cur.literal ? cur.code : null
        i = cur.next
      }
      i++
      continue
    }
    if (ch === '.' || ch === '-') return true
    i++
  }
  return false
}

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

/** Split markdown into fenced code blocks (with their info language) and text outside fences, via `stepFence`. */
function splitFences(markdown) {
  const fences = []
  const outside = []
  let fence = null
  let body = null
  for (const line of markdown.split('\n')) {
    const prev = fence
    const state = stepFence(line, fence)
    fence = state.fence
    if (!prev && state.inFence) {
      body = []
    } else if (prev && !fence) {
      fences.push({ lang: prev.info.trim().split(/\s+/)[0]?.toLowerCase() ?? '', body: body.join('\n') })
      body = null
    } else if (state.inFence) {
      body.push(line)
    } else {
      outside.push(line)
    }
  }
  if (fence && body) {
    fences.push({ lang: fence.info.trim().split(/\s+/)[0]?.toLowerCase() ?? '', body: body.join('\n') })
  }
  return { fences, outside: outside.join('\n') }
}

/** Collect all code text (fenced blocks with comments stripped + inline backtick spans) from a markdown text. */
function extractDocumentedCode(markdown) {
  const pieces = []
  const { fences, outside } = splitFences(markdown)
  for (const { lang, body } of fences) {
    pieces.push(lang === 'ts' || lang === 'typescript' || lang === 'js' ? stripTsComments(body) : body)
  }
  for (const match of outside.matchAll(/`([^`\n]+)`/g)) {
    pieces.push(match[1])
  }
  return pieces.join('\n')
}

/** Update CommonMark fenced code block state for a line; returns whether the line is part of a fenced block. */
function stepFence(line, fence) {
  if (!fence) {
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (open && (open[1][0] === '~' || !open[2].includes('`'))) {
      return { inFence: true, fence: { char: open[1][0], len: open[1].length, info: open[2] } }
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

/** Split a GFM table row into trimmed cells, unescaping `\|` inside cells while respecting backslash parity. */
function splitRow(line) {
  const trimmed = line.trim()
  const start = trimmed.startsWith('|') ? 1 : 0
  let end = trimmed.length
  if (trimmed.endsWith('|')) {
    let backslashes = 0
    for (let i = end - 2; i >= start && trimmed[i] === '\\'; i--) backslashes++
    if (backslashes % 2 === 0) end--
  }
  const cells = []
  let current = ''
  for (let i = start; i < end; i++) {
    if (trimmed[i] === '\\' && i + 1 < end && trimmed[i + 1] === '\\') {
      current += '\\\\'
      i++
    } else if (trimmed[i] === '\\' && i + 1 < end && trimmed[i + 1] === '|') {
      current += '|'
      i++
    } else if (trimmed[i] === '|') {
      cells.push(current.trim())
      current = ''
    } else {
      current += trimmed[i]
    }
  }
  cells.push(current.trim())
  return cells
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

/** The `ts` fences of a markdown section, parsed via CommonMark `stepFence`. */
function tsFences(section, label) {
  const files = []
  for (const { lang, body } of splitFences(section).fences) {
    if (lang === 'ts' || lang === 'typescript') files.push(parseTs(`${label}.ts`, body))
  }
  return files
}

/** Normalize doc shorthand placeholders (`Promise<...>`, `Called*`, `\|`) into parseable TypeScript type syntax. */
function normalizeDocTypeText(text) {
  return text
    .replaceAll('\\|', '|')
    .replace(/(?<![A-Za-z0-9_$.])\.\.\.(?![A-Za-z0-9_$])/g, 'unknown')
    .replace(/([A-Za-z0-9_$]+)\*/g, '$1_')
}

/** Parse a documented TypeScript type expression into a TS TypeNode, or null if not parseable. */
function parseDocTypeNode(text, fileName = 'doc-type.ts') {
  const normalized = normalizeDocTypeText(text.trim())
  if (!normalized) return null
  const sf = parseTs(fileName, `type __T = ${normalized}`)
  if (sf.parseDiagnostics?.length || sf.statements.length !== 1) return null
  const stmt = sf.statements[0]
  return stmt && ts.isTypeAliasDeclaration(stmt) ? stmt.type : null
}

/** Extract key names and their documented signature strings from rows of a table whose columns are `Key | Signature`. */
function extractTableKeySignatures(rows) {
  const keys = new Set()
  const signatures = new Map()
  for (const cells of rows) {
    const rowKeys = cellMembers(cells[0] ?? '')
    const sigSpans = [...(cells[1] ?? '').matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim())
    for (const key of rowKeys) keys.add(key)
    for (const key of rowKeys) {
      const labeledRe = new RegExp(`^${escapeRegExp(key)}\\??\\s*:\\s*([\\s\\S]+)$`)
      const labeled = sigSpans.map((s) => labeledRe.exec(s)).find(Boolean)
      if (labeled) signatures.set(key, labeled[1].trim())
      else if (rowKeys.length === 1 && sigSpans.length > 0) signatures.set(key, sigSpans[0])
    }
  }
  return { keys, signatures }
}

/** Record property/method type entries from a parsed TS TypeLiteralNode into `optionTypes` (and optionally `options`). */
function recordLiteralMembers(members, optionTypes, options) {
  for (const member of members) {
    if (!ts.isPropertySignature(member) && !ts.isMethodSignature(member)) continue
    const name = memberName(member.name)
    if (name === undefined) continue
    options?.add(name)
    if (ts.isMethodSignature(member)) {
      addMemberEntry(optionTypes, name, { typeNode: null, isMethod: true })
    } else if (member.type) {
      addMemberEntry(optionTypes, name, { typeNode: member.type, isMethod: false })
    }
  }
}

/** Extract option names and any inline typed option signatures from `{ ... }` inside `load(...)` spans in `text`. */
function extractLoadCallOptionsFromText(text, optionTypes) {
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
          const objText = normalizeDocTypeText(span.slice(braceStart, i + 1))
          const stmt = parseTs('load-opt.ts', `type __O = ${objText}`).statements[0]
          if (stmt && ts.isTypeAliasDeclaration(stmt) && ts.isTypeLiteralNode(stmt.type)) {
            recordLiteralMembers(stmt.type.members, optionTypes, options)
          }
          braceStart = -1
        }
      }
    }
  }
  return options
}

/** Extract standalone `opt?: Type` / `opt: Type` option signatures from inline code spans (outside fences) in `text`. */
function extractInlineOptionSignatures(text, optionTypes) {
  const { outside } = splitFences(text)
  for (const match of outside.matchAll(/`([^`\n]+)`/g)) {
    const span = match[1].trim()
    if (/\bload\s*\(/.test(span)) continue
    if (!/^(?:readonly\s+)?[A-Za-z0-9_$]+\??\s*:/.test(span)) continue
    const stmt = parseTs('load-prop.ts', `type __P = { ${normalizeDocTypeText(span)} }`).statements[0]
    if (stmt && ts.isTypeAliasDeclaration(stmt) && ts.isTypeLiteralNode(stmt.type)) {
      recordLiteralMembers(stmt.type.members, optionTypes)
    }
  }
}

/** Extract documented `Load` options and option type signatures from a dedicated `loads` section or the `loads` row. */
function extractDocumentedLoadOptions(markdown, defSection) {
  const optionTypes = new Map()
  const dedicated = extractSection(markdown, /^#{3,4}\s+`(?:loads|Load)`(?:\s|$)/)
  if (dedicated) {
    const options = extractLoadCallOptionsFromText(dedicated, optionTypes)
    const rows = extractTable(dedicated, 'Option')
    if (rows) {
      const fromTable = extractTableKeySignatures(rows)
      for (const k of fromTable.keys) options.add(k)
      for (const [k, sig] of fromTable.signatures) {
        const typeNode = parseDocTypeNode(sig, `load-table-${k}.ts`)
        if (typeNode) addMemberEntry(optionTypes, k, { typeNode, isMethod: false })
      }
    }
    extractInlineOptionSignatures(dedicated, optionTypes)
    return options.size > 0 ? { options, optionTypes } : null
  }
  const row =
    defSection && (extractTable(defSection, 'Key') ?? []).find((cells) => cellMembers(cells[0]).includes('loads'))
  if (!row) return null
  const semanticsCell = row[2] ?? row.join(' | ')
  const options = extractLoadCallOptionsFromText(semanticsCell, optionTypes)
  extractInlineOptionSignatures(semanticsCell, optionTypes)
  return options.size > 0 ? { options, optionTypes } : null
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

function formatShapes(shapes) {
  return [...shapes]
    .sort()
    .map((s) => SHAPE_LABELS[s] ?? s)
    .join(', ')
}

function compareTypeShapes(label, expected, actual, errors, source = 'Def type') {
  const missing = [...expected].filter((s) => !actual.has(s)).sort()
  const extra = [...actual].filter((s) => !expected.has(s)).sort()
  if (missing.length) {
    errors.push(
      `${label}: missing documented shape(s): ${formatShapes(missing)} (expected: ${formatShapes(expected)}; documented: ${formatShapes(actual)})`,
    )
  }
  if (extra.length) {
    errors.push(
      `${label}: stale documented shape(s) not in ${source}: ${formatShapes(extra)} (expected: ${formatShapes(expected)}; documented: ${formatShapes(actual)})`,
    )
  }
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
      const targetDecls = decls.get(name)
      if (!targetDecls) hidden.push(`${name} (not declared in etc/${check.report})`)
      else
        collectDeclsKeys(
          targetDecls,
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
    const docDecls = indexDocTypeDecls(tsFences(section, label))
    const targetDocDecls = docDecls.get(check.type[0])
    if (!targetDocDecls) {
      errors.push(`${label}: no \`ts\` fence declaring it in its section of docs/api.md`)
      continue
    }
    if (targetDocDecls.length > 1) {
      errors.push(`${label}: declared ${targetDocDecls.length} times in its section of docs/api.md`)
    }
    const readable = withReportDecls(docDecls, decls)
    for (const decl of targetDocDecls) {
      const read = readDeclsKeys(decl, readable)
      compareParts(label, 'part(s) whose members cannot be read', [], read.hidden, errors)
      compareParts(label, 'conditional test(s)', tested, read.tested, errors)
      if (!actual) actual = read.keys
      else compareFieldSets(label, expected, read.keys, errors, 'member(s)')
    }
  }
  memberChecks++
  compareFieldSets(label, expected, actual, errors, 'member(s)')
}

/**
 * The scopes table's second column against what has each member: `AskScope`'s own members are on it alone, the
 * members `EventScope` omits from `Scope` are on `Scope` and `AskScope`, and the rest are on all three.
 */
function checkScopeAvailability(rows, decls, errors) {
  const eventScopeList = decls.get('EventScope')
  const eventScope = eventScopeList?.length === 1 ? eventScopeList[0] : undefined
  const omit = eventScope && ts.isTypeAliasDeclaration(eventScope) ? eventScope.type : undefined
  const omitted =
    omit && ts.isTypeReferenceNode(omit) && omit.typeName.getText() === 'Omit' && omit.typeArguments?.[1]
      ? literalKeys(omit.typeArguments[1])
      : null
  const askOwn = new Set()
  const askScopeList = decls.get('AskScope') ?? []
  for (const decl of askScopeList) {
    if (ts.isInterfaceDeclaration(decl)) collectMemberKeys(decl.members, askOwn, () => {})
  }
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
  const docDecls = indexDocTypeDecls(tsFences(section, report.name))
  const readable = withReportDecls(docDecls, decls)
  for (const [name, list] of docDecls) {
    if (!exported.has(name) || checkedTypes.has(`${report.name}:${name}`)) continue
    const label = `${name} (ts fence in ${report.name}'s section)`
    const reportDecls = decls.get(name)
    if (!reportDecls) {
      errors.push(`${label}: declared as a type, but etc/${report.name}.api.md exports ${name} as something else`)
      continue
    }
    if (list.length > 1) {
      errors.push(`${label}: declared ${list.length} times in ${report.name}'s section of docs/api.md`)
    }
    const want = readDeclsKeys(reportDecls, decls)
    for (const decl of list) {
      const have = readDeclsKeys(decl, readable)
      blockChecks++
      compareFieldSets(label, want.keys, have.keys, errors, 'member(s)')
      // What has no members to read (a function type, a mapped type, a literal, a type parameter) is held to the
      // report's text instead, part for part, and so is what a conditional type tests.
      compareParts(label, 'part(s) whose members cannot be read', want.hidden, have.hidden, errors)
      compareParts(label, 'conditional test(s)', want.tested, have.tested, errors)
    }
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

function checkDefSignatures(expectedDefKeys, expectedDefShapes, documentedDef, docDecls, errors) {
  for (const key of [...expectedDefKeys].sort()) {
    if (!documentedDef.keys.has(key)) continue
    const expectedShapes = expectedDefShapes.get(key)
    if (!expectedShapes || expectedShapes.size === 0) continue
    const sigText = documentedDef.signatures.get(key)
    if (!sigText) {
      errors.push(`Def key '${key}': missing documented signature in \`#### \\\`Def\\\` keys\` table of docs/api.md`)
      continue
    }
    const typeNode = parseDocTypeNode(sigText, `def-${key}.ts`)
    const actualShapes = new Set()
    if (typeNode) classifyTypeShapes(typeNode, docDecls, actualShapes)
    if (actualShapes.size === 0) {
      errors.push(`Def key '${key}': could not parse documented signature \`${sigText}\` in docs/api.md`)
      continue
    }
    compareTypeShapes(`Def key '${key}'`, expectedShapes, actualShapes, errors, 'Def type')
  }
}

function checkLoadOptionShapes(expectedLoadOptions, expectedLoadInfo, documentedLoad, docDecls, errors) {
  for (const opt of [...expectedLoadOptions].sort()) {
    if (!documentedLoad.options.has(opt)) continue
    const expected = expectedLoadInfo.get(opt)
    const docEntries = documentedLoad.optionTypes.get(opt) ?? []
    const actual = inspectMemberEntries(docEntries, docDecls)
    const expectsObject = expected.shapes.has('object') || expected.nestedKeys.size > 0
    const documentsObject = actual.shapes.has('object') || actual.nestedKeys.size > 0
    if (!expectsObject && !documentsObject) continue
    if (expectsObject && docEntries.length === 0) {
      const nestedList = [...expected.nestedKeys].sort().join(', ')
      errors.push(
        `Load option '${opt}': missing documented signature showing object form { ${nestedList} } in docs/api.md`,
      )
      continue
    }
    compareTypeShapes(`Load option '${opt}'`, expected.shapes, actual.shapes, errors, 'Load')
    if (expected.nestedKeys.size > 0 || actual.nestedKeys.size > 0) {
      compareFieldSets(
        `Load option '${opt}'`,
        expected.nestedKeys,
        actual.nestedKeys,
        errors,
        'nested property(ies)',
        'Load',
      )
    }
  }
}

const typesSrcSf = fs.existsSync(TYPES_SRC)
  ? parseTs(path.relative(ROOT, TYPES_SRC), fs.readFileSync(TYPES_SRC, 'utf8').replaceAll('\r\n', '\n'))
  : null

const indexReportSf = reports.get('index.api.md')?.sf
const defSection = extractSection(apiDoc, /^####\s+`Def`\s+keys(?:\s|$)/)

// 4. Def keys & signature shapes: union keys and shapes from etc/index.api.md and src/types.ts.
const expectedDefKeys = new Set()
if (!indexReportSf) {
  errors.push('Def keys: report etc/index.api.md not found')
} else if (!typesSrcSf) {
  errors.push('Def keys: source src/types.ts not found')
} else {
  const declOrders = [indexTypeDecls(indexReportSf, typesSrcSf), indexTypeDecls(typesSrcSf, indexReportSf)]
  const expectedDefShapes = new Map()
  const hidden = []
  for (const decls of declOrders) {
    const defDecls = decls.get('Def')
    if (!defDecls) continue
    if (defDecls.length > 1 && !defDecls.every((d) => ts.isInterfaceDeclaration(d))) {
      hidden.push('duplicate declaration of Def')
      continue
    }
    const members = new Map()
    for (const defDecl of defDecls) collectDeclMembers(defDecl, decls, members, (part) => hidden.push(partText(part)))
    for (const [key, entries] of members) {
      expectedDefKeys.add(key)
      const shapes = expectedDefShapes.get(key) ?? new Set()
      expectedDefShapes.set(key, shapes)
      inspectMemberEntries(entries, decls, shapes)
    }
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
      const documentedDef = extractTableKeySignatures(rows)
      compareFieldSets('Def keys', expectedDefKeys, documentedDef.keys, errors, 'key(s)', 'Def type')
      checkDefSignatures(expectedDefKeys, expectedDefShapes, documentedDef, declOrders[1], errors)
    }
  }
}

// 5. Load options & option signature shapes: keys, shapes, and nested properties of `Load` (LoadWork & LoadAsk).
const expectedLoadOptions = new Set()
if (indexReportSf && typesSrcSf) {
  const declOrders = [indexTypeDecls(indexReportSf, typesSrcSf), indexTypeDecls(typesSrcSf, indexReportSf)]
  const expectedLoadInfo = new Map()
  const hidden = []
  for (const decls of declOrders) {
    const loadDecls = decls.get('Load')
    if (!loadDecls) continue
    if (loadDecls.length > 1 && !loadDecls.every((d) => ts.isInterfaceDeclaration(d))) {
      hidden.push('duplicate declaration of Load')
      continue
    }
    const loadMembers = new Map()
    for (const loadDecl of loadDecls) {
      if (ts.isTypeAliasDeclaration(loadDecl)) {
        collectCallOptionMembers(loadDecl.type, decls, loadMembers, (text) => hidden.push(text))
      }
    }
    for (const [key, entries] of loadMembers) {
      expectedLoadOptions.add(key)
      const info = expectedLoadInfo.get(key) ?? { shapes: new Set(), nestedKeys: new Set() }
      expectedLoadInfo.set(key, info)
      inspectMemberEntries(entries, decls, info.shapes, info.nestedKeys)
    }
  }
  if (hidden.length) {
    errors.push(`Load options: cannot read the keys of ${[...new Set(hidden)].join(', ')}`)
  } else if (expectedLoadOptions.size === 0) {
    errors.push('Load options: type Load not found in etc/index.api.md or src/types.ts')
  } else {
    const documentedLoad = extractDocumentedLoadOptions(apiDoc, defSection)
    if (!documentedLoad) {
      errors.push('Load options: no documented load(...) options found in docs/api.md')
    } else {
      compareFieldSets('Load options', expectedLoadOptions, documentedLoad.options, errors, 'option(s)', 'Load')
      checkLoadOptionShapes(expectedLoadOptions, expectedLoadInfo, documentedLoad, declOrders[1], errors)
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
  `docs/api.md in sync with ${reports.size} API reports (${totalExports} exports, each in its entry's section; ${memberChecks} members tables/blocks and ${blockChecks} other declared types; ${expectedDefKeys.size} Def keys & signatures, ${expectedLoadOptions.size} Load options & shapes, ${expectedCliFlagCount} CLI flag spellings verified)`,
)
