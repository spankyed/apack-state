// Keeps docs/api.md in sync with the API Extractor reports under etc/*.api.md and source contracts:
//   1. Every exported symbol in every etc/*.api.md report must appear as a documented code identifier in docs/api.md.
//   2. Top-level fields of StateGraph and GraphOptions (etc/graph.api.md) and InspectorOptions (etc/inspect.api.md)
//      must match the fields documented in their respective sections of docs/api.md with no missing or stale entries.
//   3. Every Def key and its signature shape (function, object/record, value/name) in etc/index.api.md + src/types.ts
//      must match the documented Def keys table in docs/api.md.
//   4. Every Load option (Load / Loaded in etc/index.api.md + src/types.ts) and any object/union option shape and
//      nested object properties (e.g. every?: number | { ms, first? }) must match the documented loads options.
//   5. Every CLI flag accepted by runGraphCli (src/graph.ts) must match the documented CLI section in docs/api.md.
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

const LOADED_INTERNAL_KEYS = new Set(['of', 'ask', '_'])
const CLI_FLAG_EXACT_RE = /^(?:--|-[A-Za-z][A-Za-z0-9-]*|--[A-Za-z][A-Za-z0-9-]*)$/
const CLI_FLAG_PREFIX_RE = /^(--?[A-Za-z][A-Za-z0-9-]*)=$/
const WRAPPER_BUILTINS = new Set(['Readonly', 'Partial', 'Required'])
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

/** Parse top-level exported symbol names from an API Extractor TypeScript report. */
function extractExportedSymbols(code, file) {
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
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

/** Add all identifier/string-literal property and method names from a TS TypeElement NodeArray to `out`. */
function collectMemberKeys(members, out) {
  for (const member of members) {
    if (
      (ts.isPropertySignature(member) || ts.isMethodSignature(member)) &&
      member.name &&
      (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
    ) {
      out.add(member.name.text)
    }
  }
}

/** Extract top-level property/method names of an interface or object type alias from a TS SourceFile. */
function extractInterfaceFields(sf, targetName) {
  for (const stmt of sf.statements) {
    let members
    if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === targetName) {
      members = stmt.members
    } else if (ts.isTypeAliasDeclaration(stmt) && stmt.name.text === targetName && ts.isTypeLiteralNode(stmt.type)) {
      members = stmt.type.members
    }
    if (!members) continue
    const fields = new Set()
    collectMemberKeys(members, fields)
    return fields
  }
  return null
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

/** Record a property/method type entry under `name` in a Map<string, Array<{ typeNode, isMethod }>>. */
function addMemberEntry(out, name, entry) {
  let list = out.get(name)
  if (!list) {
    list = []
    out.set(name, list)
  }
  list.push(entry)
}

/** Add all identifier/string-literal property and method entries from a TS TypeElement NodeArray to `out`. */
function collectMemberEntries(members, out) {
  for (const member of members) {
    if (
      (ts.isPropertySignature(member) || ts.isMethodSignature(member)) &&
      member.name &&
      (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
    ) {
      addMemberEntry(out, member.name.text, {
        typeNode: ts.isPropertySignature(member) ? (member.type ?? null) : null,
        isMethod: ts.isMethodSignature(member),
      })
    }
  }
}

/** Recursively collect top-level object property/method type entries from a TS TypeNode, resolving referenced decls. */
function collectObjectMembers(typeNode, typeDecls, out, visited = new Set()) {
  if (!typeNode) return
  if (ts.isParenthesizedTypeNode(typeNode)) {
    collectObjectMembers(typeNode.type, typeDecls, out, visited)
    return
  }
  if (ts.isIntersectionTypeNode(typeNode) || ts.isUnionTypeNode(typeNode)) {
    for (const part of typeNode.types) collectObjectMembers(part, typeDecls, out, visited)
    return
  }
  if (ts.isConditionalTypeNode(typeNode)) {
    collectObjectMembers(typeNode.trueType, typeDecls, out, visited)
    collectObjectMembers(typeNode.falseType, typeDecls, out, visited)
    return
  }
  if (ts.isTypeLiteralNode(typeNode)) {
    collectMemberEntries(typeNode.members, out)
    return
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const name = typeNode.typeName.text
    if (WRAPPER_BUILTINS.has(name) && typeNode.typeArguments?.[0]) {
      collectObjectMembers(typeNode.typeArguments[0], typeDecls, out, visited)
      return
    }
    const decl = typeDecls.get(name)
    if (decl) collectDeclMembers(decl, typeDecls, out, visited)
  }
}

/** Collect top-level property/method type entries from an interface or type alias declaration. */
function collectDeclMembers(decl, typeDecls, out, visited = new Set()) {
  const name = decl.name.text
  if (visited.has(name)) return
  visited.add(name)
  if (ts.isTypeAliasDeclaration(decl)) {
    collectObjectMembers(decl.type, typeDecls, out, visited)
  } else if (ts.isInterfaceDeclaration(decl)) {
    collectMemberEntries(decl.members, out)
    for (const clause of decl.heritageClauses ?? []) {
      for (const expr of clause.types) {
        if (ts.isIdentifier(expr.expression)) {
          const base = typeDecls.get(expr.expression.text)
          if (base) collectDeclMembers(base, typeDecls, out, visited)
        }
      }
    }
  }
}

/** Collect option entries from every `options` parameter of call/function signatures reachable from `typeNode`. */
function collectCallOptionMembers(typeNode, typeDecls, out, visited = new Set()) {
  if (!typeNode) return
  if (ts.isParenthesizedTypeNode(typeNode)) {
    collectCallOptionMembers(typeNode.type, typeDecls, out, visited)
    return
  }
  if (ts.isIntersectionTypeNode(typeNode) || ts.isUnionTypeNode(typeNode)) {
    for (const part of typeNode.types) collectCallOptionMembers(part, typeDecls, out, visited)
    return
  }
  const inspectParams = (params) => {
    const optParam = params.find((p) => ts.isIdentifier(p.name) && p.name.text === 'options') ?? params.at(-1)
    if (optParam?.type) collectObjectMembers(optParam.type, typeDecls, out)
  }
  if (ts.isFunctionTypeNode(typeNode)) {
    inspectParams(typeNode.parameters)
    return
  }
  if (ts.isTypeLiteralNode(typeNode)) {
    for (const member of typeNode.members) {
      if (ts.isCallSignatureDeclaration(member)) inspectParams(member.parameters)
    }
    return
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const name = typeNode.typeName.text
    if (visited.has(name)) return
    const decl = typeDecls.get(name)
    if (!decl) return
    visited.add(name)
    if (ts.isTypeAliasDeclaration(decl)) {
      collectCallOptionMembers(decl.type, typeDecls, out, visited)
    } else if (ts.isInterfaceDeclaration(decl)) {
      for (const member of decl.members) {
        if (ts.isCallSignatureDeclaration(member)) inspectParams(member.parameters)
      }
    }
  }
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
    if (node.operator === ts.SyntaxKind.ReadonlyKeyword) {
      classifyTypeShapes(node.type, typeDecls, out, visited)
    } else {
      out.add('value')
    }
    return
  }
  if (ts.isIndexedAccessTypeNode(node)) {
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
        (m) =>
          (ts.isPropertySignature(m) || ts.isMethodSignature(m)) &&
          m.name &&
          (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) &&
          m.name.text === target,
      )
      if (prop && ts.isMethodSignature(prop)) out.add('function')
      else if (prop && ts.isPropertySignature(prop) && prop.type) classifyTypeShapes(prop.type, typeDecls, out, visited)
      else out.add('value')
      return
    }
    out.add('value')
    return
  }
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
    const name = node.typeName.text
    if (OBJECT_BUILTINS.has(name)) {
      out.add('object')
      return
    }
    if (WRAPPER_BUILTINS.has(name) && node.typeArguments?.[0]) {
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
    const decl = typeDecls.get(name)
    if (decl) {
      classifyDeclShapes(decl, typeDecls, out, visited)
      return
    }
    out.add('value')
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

/** Classify a type alias or interface declaration (and its heritage chain) into high-level shapes. */
function classifyDeclShapes(decl, typeDecls, out, visited) {
  const name = decl.name.text
  if (visited.has(name)) return
  visited.add(name)
  if (ts.isTypeAliasDeclaration(decl)) {
    classifyTypeShapes(decl.type, typeDecls, out, visited)
  } else if (ts.isInterfaceDeclaration(decl)) {
    const hasCall = decl.members.some((m) => ts.isCallSignatureDeclaration(m))
    const hasNonCall = decl.members.some((m) => !ts.isCallSignatureDeclaration(m))
    if (hasCall) out.add('function')
    if (hasNonCall || (!hasCall && !(decl.heritageClauses?.length > 0))) out.add('object')
    for (const clause of decl.heritageClauses ?? []) {
      for (const expr of clause.types) {
        if (ts.isIdentifier(expr.expression)) {
          const base = typeDecls.get(expr.expression.text)
          if (base) classifyDeclShapes(base, typeDecls, out, visited)
        }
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
    collectMemberKeys(node.members, out)
    return
  }
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
    const name = node.typeName.text
    if (WRAPPER_BUILTINS.has(name) && node.typeArguments?.[0]) {
      collectNestedObjectKeys(node.typeArguments[0], typeDecls, out, visited)
      return
    }
    if (NON_OBJECT_BUILTINS.has(name) || OBJECT_BUILTINS.has(name)) return
    const decl = typeDecls.get(name)
    if (decl) collectDeclNestedKeys(decl, typeDecls, out, visited)
  }
}

/** Collect nested property names from a type alias or non-callable interface declaration and its heritage chain. */
function collectDeclNestedKeys(decl, typeDecls, out, visited) {
  const name = decl.name.text
  if (visited.has(name)) return
  visited.add(name)
  if (ts.isTypeAliasDeclaration(decl)) {
    collectNestedObjectKeys(decl.type, typeDecls, out, visited)
  } else if (ts.isInterfaceDeclaration(decl) && !decl.members.some((m) => ts.isCallSignatureDeclaration(m))) {
    collectMemberKeys(decl.members, out)
    for (const clause of decl.heritageClauses ?? []) {
      for (const expr of clause.types) {
        if (ts.isIdentifier(expr.expression)) {
          const base = typeDecls.get(expr.expression.text)
          if (base) collectDeclNestedKeys(base, typeDecls, out, visited)
        }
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

/** Extract all CLI flag literals checked in `runGraphCli` from `src/graph.ts`. */
function extractRunGraphCliFlags(sf) {
  let fnBody = null
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === 'runGraphCli' && stmt.body) {
      fnBody = stmt.body
      break
    }
  }
  if (!fnBody) return null
  const flags = new Set()
  const addExact = (node) => {
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && CLI_FLAG_EXACT_RE.test(node.text)) {
      flags.add(node.text)
    }
  }
  const addPrefix = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const match = CLI_FLAG_PREFIX_RE.exec(node.text)
      if (match) flags.add(match[1])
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
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text
      if (method === 'startsWith' && node.arguments.length >= 1) {
        addPrefix(node.arguments[0])
      } else if (method === 'includes' && ts.isArrayLiteralExpression(node.expression.expression)) {
        for (const el of node.expression.expression.elements) addExact(el)
      } else if (
        method === 'has' &&
        ts.isNewExpression(node.expression.expression) &&
        ts.isIdentifier(node.expression.expression.expression) &&
        node.expression.expression.expression.text === 'Set' &&
        node.expression.expression.arguments?.[0] &&
        ts.isArrayLiteralExpression(node.expression.expression.arguments[0])
      ) {
        for (const el of node.expression.expression.arguments[0].elements) addExact(el)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(fnBody)
  return flags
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

/** Collect all code text (fenced blocks with comments stripped + inline backtick spans) from a markdown document. */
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

/** Extract a markdown section starting at a heading matching `headingRe` up to the next heading of same or higher level. */
function extractSection(markdown, headingRe, level) {
  const lines = markdown.split('\n')
  const stopRe = new RegExp(`^#{1,${level}}\\s`)
  let fence = null
  let start = -1
  let end = lines.length
  for (let i = 0; i < lines.length; i++) {
    const state = stepFence(lines[i], fence)
    fence = state.fence
    if (state.inFence) continue
    if (start === -1) {
      if (headingRe.test(lines[i])) start = i
    } else if (stopRe.test(lines[i])) {
      end = i
      break
    }
  }
  if (start === -1) return null
  return lines.slice(start, end).join('\n')
}

/** Extract documented fields of `interfaceName` from a markdown section (either a TS interface block or a markdown table). */
function extractDocumentedFields(section, interfaceName) {
  for (const match of section.matchAll(/^```(?:ts|typescript)\n([\s\S]*?)^```/gm)) {
    const sf = ts.createSourceFile(`${interfaceName}.ts`, match[1], ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const fields = extractInterfaceFields(sf, interfaceName)
    if (fields) return fields
  }
  const fields = new Set()
  let fence = null
  for (const line of section.split('\n')) {
    const state = stepFence(line, fence)
    fence = state.fence
    if (state.inFence) continue
    const match = /^\|\s*`([A-Za-z0-9_$]+)`\s*\|/.exec(line)
    if (match) fields.add(match[1])
  }
  return fields.size > 0 ? fields : null
}

/** Split a GFM markdown table row into cell strings, respecting escaped `\|` pipes and unescaping them in cells. */
function splitMarkdownTableRow(line) {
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
    if (trimmed[i] === '\\' && i + 1 < end && trimmed[i + 1] === '|') {
      current += '|'
      i++
    } else if (trimmed[i] === '|') {
      cells.push(current)
      current = ''
    } else {
      current += trimmed[i]
    }
  }
  cells.push(current)
  return cells
}

/** Extract data rows (each an array of cell strings) from the first markdown table in `section`. */
function extractFirstTableRows(section) {
  const rows = []
  let fence = null
  let inTable = false
  let pastSeparator = false
  for (const line of section.split('\n')) {
    const state = stepFence(line, fence)
    fence = state.fence
    if (state.inFence) continue
    if (!inTable) {
      if (line.startsWith('|')) inTable = true
      continue
    }
    if (!line.startsWith('|')) {
      if (pastSeparator) break
      inTable = false
      continue
    }
    if (!pastSeparator) {
      if (/^\|[\s:-]+(?:\|[\s:-]+)*\|?$/.test(line)) pastSeparator = true
      continue
    }
    rows.push(splitMarkdownTableRow(line))
  }
  return rows
}

/** Extract key names and their documented signature strings from the `#### Def keys` table in `section`. */
function extractTableKeySignatures(section) {
  const keys = new Set()
  const signatures = new Map()
  for (const cells of extractFirstTableRows(section)) {
    const firstCell = cells[0] ?? ''
    const sigCell = cells[1] ?? ''
    const rowKeys = [...firstCell.matchAll(/`([A-Za-z0-9_$]+)`/g)].map((m) => m[1])
    const sigSpans = [...sigCell.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim())
    for (const key of rowKeys) keys.add(key)
    if (rowKeys.length === 1) {
      const key = rowKeys[0]
      const labeledRe = new RegExp(`^${escapeRegExp(key)}\\??\\s*:\\s*([\\s\\S]+)$`)
      const labeled = sigSpans.map((s) => labeledRe.exec(s)).find(Boolean)
      if (labeled) signatures.set(key, labeled[1].trim())
      else if (sigSpans.length > 0) signatures.set(key, sigSpans[0])
    } else if (rowKeys.length > 1) {
      for (const key of rowKeys) {
        const labeledRe = new RegExp(`^${escapeRegExp(key)}\\??\\s*:\\s*([\\s\\S]+)$`)
        const labeled = sigSpans.map((s) => labeledRe.exec(s)).find(Boolean)
        if (labeled) signatures.set(key, labeled[1].trim())
      }
    }
  }
  return keys.size > 0 ? { keys, signatures } : null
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
  const sf = ts.createSourceFile(fileName, `type __T = ${normalized}`, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const stmt = sf.statements[0]
  return stmt && ts.isTypeAliasDeclaration(stmt) ? stmt.type : null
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
          const sf = ts.createSourceFile(
            'load-opt.ts',
            `type __O = ${objText}`,
            ts.ScriptTarget.Latest,
            true,
            ts.ScriptKind.TS,
          )
          const stmt = sf.statements[0]
          if (stmt && ts.isTypeAliasDeclaration(stmt) && ts.isTypeLiteralNode(stmt.type)) {
            for (const member of stmt.type.members) {
              if (
                (ts.isPropertySignature(member) || ts.isMethodSignature(member)) &&
                member.name &&
                (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
              ) {
                options.add(member.name.text)
                if (ts.isMethodSignature(member)) {
                  addMemberEntry(optionTypes, member.name.text, { typeNode: null, isMethod: true })
                } else if (member.type) {
                  addMemberEntry(optionTypes, member.name.text, { typeNode: member.type, isMethod: false })
                }
              }
            }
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
  let fence = null
  for (const line of text.split('\n')) {
    const state = stepFence(line, fence)
    fence = state.fence
    if (state.inFence) continue
    for (const match of line.matchAll(/`([^`\n]+)`/g)) {
      const span = match[1].trim()
      if (/\bload\s*\(/.test(span)) continue
      if (!/^(?:readonly\s+)?[A-Za-z0-9_$]+\??\s*:/.test(span)) continue
      const normalized = normalizeDocTypeText(span)
      const sf = ts.createSourceFile(
        'load-prop.ts',
        `type __P = { ${normalized} }`,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
      )
      const stmt = sf.statements[0]
      if (stmt && ts.isTypeAliasDeclaration(stmt) && ts.isTypeLiteralNode(stmt.type)) {
        for (const member of stmt.type.members) {
          if (
            (ts.isPropertySignature(member) || ts.isMethodSignature(member)) &&
            member.name &&
            (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
          ) {
            if (ts.isMethodSignature(member)) {
              addMemberEntry(optionTypes, member.name.text, { typeNode: null, isMethod: true })
            } else if (member.type) {
              addMemberEntry(optionTypes, member.name.text, { typeNode: member.type, isMethod: false })
            }
          }
        }
      }
    }
  }
}

/** Extract documented `Load` options and option type signatures from a dedicated `loads` section or the `loads` row. */
function extractDocumentedLoadOptions(markdown, defSection) {
  const optionTypes = new Map()
  const dedicated =
    extractSection(markdown, /^###\s+`(?:loads|Load)`(?:\s|$)/, 3) ??
    extractSection(markdown, /^####\s+`(?:loads|Load)`(?:\s|$)/, 4)
  if (dedicated) {
    const options = extractLoadCallOptionsFromText(dedicated, optionTypes)
    const fromTable = extractTableKeySignatures(dedicated)
    if (fromTable) {
      for (const k of fromTable.keys) options.add(k)
      for (const [k, sig] of fromTable.signatures) {
        const typeNode = parseDocTypeNode(sig, `load-table-${k}.ts`)
        if (typeNode) addMemberEntry(optionTypes, k, { typeNode, isMethod: false })
      }
    }
    extractInlineOptionSignatures(dedicated, optionTypes)
    return options.size > 0 ? { options, optionTypes } : null
  }
  if (!defSection) return null
  let fence = null
  let loadsRow = null
  for (const line of defSection.split('\n')) {
    const state = stepFence(line, fence)
    fence = state.fence
    if (state.inFence) continue
    if (/^\|\s*[^|]*`loads`[^|]*\|/.test(line)) {
      loadsRow = line
      break
    }
  }
  if (!loadsRow) return null
  const cells = splitMarkdownTableRow(loadsRow)
  const semanticsCell = cells[2] ?? loadsRow
  const options = extractLoadCallOptionsFromText(semanticsCell, optionTypes)
  extractInlineOptionSignatures(semanticsCell, optionTypes)
  return options.size > 0 ? { options, optionTypes } : null
}

/** Extract documented CLI flags from the `Flag` table and all long `--...` flags in code spans/fences of `section`. */
function extractDocumentedCliFlags(section) {
  const tableFlags = new Set()
  const mentionedLongFlags = new Set()
  let fence = null
  let inFlagTable = false
  let pastSeparator = false
  for (const line of section.split('\n')) {
    const state = stepFence(line, fence)
    fence = state.fence
    if (state.inFence) {
      for (const match of line.matchAll(/(?<![A-Za-z0-9_-])(--[A-Za-z][A-Za-z0-9-]*)(?![A-Za-z0-9_-])/g)) {
        mentionedLongFlags.add(match[1])
      }
      continue
    }
    for (const span of line.matchAll(/`([^`\n]+)`/g)) {
      for (const match of span[1].matchAll(/(?<![A-Za-z0-9_-])(--[A-Za-z][A-Za-z0-9-]*)(?![A-Za-z0-9_-])/g)) {
        mentionedLongFlags.add(match[1])
      }
    }
    if (!inFlagTable) {
      if (/^\|\s*Flag\s*\|/i.test(line)) inFlagTable = true
      continue
    }
    if (!line.startsWith('|')) {
      if (pastSeparator) inFlagTable = false
      continue
    }
    if (!pastSeparator) {
      if (/^\|[\s:-]+(?:\|[\s:-]+)*\|?$/.test(line)) pastSeparator = true
      continue
    }
    const firstCell = line.split('|')[1] ?? ''
    for (const span of firstCell.matchAll(/`([^`\n]+)`/g)) {
      const match = /^(--|--?[A-Za-z][A-Za-z0-9-]*)(?:[=\s]|$)/.exec(span[1].trim())
      if (match) tableFlags.add(match[1])
    }
  }
  return { tableFlags, mentionedLongFlags }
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
const reports = findApiReports(ETC_DIR)
if (reports.length === 0) {
  console.error(`No *.api.md reports found under ${path.relative(ROOT, ETC_DIR)}`)
  process.exit(1)
}

const apiDoc = fs.readFileSync(API_DOC, 'utf8').replaceAll('\r\n', '\n')
const documentedCode = extractDocumentedCode(apiDoc)

const errors = []
const reportSources = new Map()
let totalExports = 0

for (const reportPath of reports) {
  const rel = path.relative(ROOT, reportPath)
  const reportKey = path.relative(ETC_DIR, reportPath).split(path.sep).join('/')
  const markdown = fs.readFileSync(reportPath, 'utf8').replaceAll('\r\n', '\n')
  const code = extractReportTs(markdown, rel)
  reportSources.set(reportKey, ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS))
  const symbols = extractExportedSymbols(code, rel)
  totalExports += symbols.length
  const missing = symbols.filter(
    (name) => !new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(name)}(?![A-Za-z0-9_$])`).test(documentedCode),
  )
  if (missing.length) {
    errors.push(`${rel}: undocumented export(s) in docs/api.md: ${missing.join(', ')}`)
  }
}

const INTERFACE_CHECKS = [
  { report: 'graph.api.md', name: 'GraphOptions', heading: /^####\s+`GraphOptions`(?:\s|$)/, level: 4 },
  { report: 'graph.api.md', name: 'StateGraph', heading: /^####\s+`StateGraph`(?:\s|$)/, level: 4 },
  {
    report: 'inspect.api.md',
    name: 'InspectorOptions',
    heading: /^##\s+`@apackdev\/state\/inspect`(?:\s|$)/,
    level: 2,
  },
]

for (const check of INTERFACE_CHECKS) {
  const sf = reportSources.get(check.report)
  if (!sf) {
    errors.push(`${check.name}: report etc/${check.report} not found`)
    continue
  }
  const expected = extractInterfaceFields(sf, check.name)
  if (!expected) {
    errors.push(`${check.name}: interface not found in etc/${check.report}`)
    continue
  }
  const section = extractSection(apiDoc, check.heading, check.level)
  if (!section) {
    errors.push(`${check.name}: documented section not found in docs/api.md`)
    continue
  }
  const actual = extractDocumentedFields(section, check.name)
  if (!actual) {
    errors.push(`${check.name}: no fields found in documented section of docs/api.md`)
    continue
  }
  compareFieldSets(check.name, expected, actual, errors)
}

const typesSrcSf = fs.existsSync(TYPES_SRC)
  ? ts.createSourceFile(
      path.relative(ROOT, TYPES_SRC),
      fs.readFileSync(TYPES_SRC, 'utf8').replaceAll('\r\n', '\n'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    )
  : null

const indexReportSf = reportSources.get('index.api.md')
const defSection = extractSection(apiDoc, /^####\s+`Def`\s+keys(?:\s|$)/, 4)

// Def keys & signature shapes: union keys and shapes from etc/index.api.md and src/types.ts.
const expectedDefKeys = new Set()
if (!indexReportSf) {
  errors.push('Def keys: report etc/index.api.md not found')
} else if (!typesSrcSf) {
  errors.push('Def keys: source src/types.ts not found')
} else {
  const declOrders = [indexTypeDecls(indexReportSf, typesSrcSf), indexTypeDecls(typesSrcSf, indexReportSf)]
  const expectedDefShapes = new Map()
  for (const decls of declOrders) {
    const defDecl = decls.get('Def')
    if (!defDecl) continue
    const members = new Map()
    collectDeclMembers(defDecl, decls, members)
    for (const [key, entries] of members) {
      expectedDefKeys.add(key)
      let shapes = expectedDefShapes.get(key)
      if (!shapes) {
        shapes = new Set()
        expectedDefShapes.set(key, shapes)
      }
      inspectMemberEntries(entries, decls, shapes)
    }
  }
  if (expectedDefKeys.size === 0) {
    errors.push('Def keys: type Def not found in etc/index.api.md or src/types.ts')
  } else if (!defSection) {
    errors.push('Def keys: documented section `#### \\`Def\\` keys` not found in docs/api.md')
  } else {
    const documentedDef = extractTableKeySignatures(defSection)
    if (!documentedDef) {
      errors.push('Def keys: no keys found in `#### \\`Def\\` keys` table of docs/api.md')
    } else {
      compareFieldSets('Def keys', expectedDefKeys, documentedDef.keys, errors, 'key(s)', 'Def type')
      const docDecls = declOrders[1]
      for (const key of [...expectedDefKeys].sort()) {
        if (!documentedDef.keys.has(key)) continue
        const expectedShapes = expectedDefShapes.get(key)
        if (!expectedShapes || expectedShapes.size === 0) continue
        const sigText = documentedDef.signatures.get(key)
        if (!sigText) {
          errors.push(
            `Def key '${key}': missing documented signature in \`#### \\\`Def\\\` keys\` table of docs/api.md`,
          )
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
  }
}

// Load options & option signature shapes: union options from Load (LoadWork & LoadAsk) and Loaded.
const expectedLoadOptions = new Set()
if (indexReportSf && typesSrcSf) {
  const declOrders = [indexTypeDecls(indexReportSf, typesSrcSf), indexTypeDecls(typesSrcSf, indexReportSf)]
  const expectedLoadInfo = new Map()
  const recordLoadOption = (key, entries, decls) => {
    expectedLoadOptions.add(key)
    let info = expectedLoadInfo.get(key)
    if (!info) {
      info = { shapes: new Set(), nestedKeys: new Set() }
      expectedLoadInfo.set(key, info)
    }
    inspectMemberEntries(entries, decls, info.shapes, info.nestedKeys)
  }
  for (const decls of declOrders) {
    const loadDecl = decls.get('Load')
    if (loadDecl && ts.isTypeAliasDeclaration(loadDecl)) {
      const loadMembers = new Map()
      collectCallOptionMembers(loadDecl.type, decls, loadMembers)
      for (const [key, entries] of loadMembers) recordLoadOption(key, entries, decls)
    }
    const loadedDecl = decls.get('Loaded')
    if (loadedDecl) {
      const loadedMembers = new Map()
      collectDeclMembers(loadedDecl, decls, loadedMembers)
      for (const [key, entries] of loadedMembers) {
        if (!LOADED_INTERNAL_KEYS.has(key)) recordLoadOption(key, entries, decls)
      }
    }
  }
  if (expectedLoadOptions.size === 0) {
    errors.push('Load options: types Load / Loaded not found in etc/index.api.md or src/types.ts')
  } else {
    const documentedLoad = extractDocumentedLoadOptions(apiDoc, defSection)
    if (!documentedLoad) {
      errors.push('Load options: no documented load(...) options found in docs/api.md')
    } else {
      compareFieldSets(
        'Load options',
        expectedLoadOptions,
        documentedLoad.options,
        errors,
        'option(s)',
        'Load / Loaded',
      )
      const docDecls = declOrders[1]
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
        compareTypeShapes(`Load option '${opt}'`, expected.shapes, actual.shapes, errors, 'Load / Loaded')
        if (expected.nestedKeys.size > 0 || actual.nestedKeys.size > 0) {
          compareFieldSets(
            `Load option '${opt}'`,
            expected.nestedKeys,
            actual.nestedKeys,
            errors,
            'nested property(ies)',
            'Load / Loaded',
          )
        }
      }
    }
  }
}

// CLI flags accepted by runGraphCli in src/graph.ts.
let expectedCliFlagCount = 0
if (!fs.existsSync(GRAPH_SRC)) {
  errors.push('runGraphCli flags: source src/graph.ts not found')
} else {
  const graphSrcSf = ts.createSourceFile(
    path.relative(ROOT, GRAPH_SRC),
    fs.readFileSync(GRAPH_SRC, 'utf8').replaceAll('\r\n', '\n'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  )
  const expectedCliFlags = extractRunGraphCliFlags(graphSrcSf)
  if (!expectedCliFlags || expectedCliFlags.size === 0) {
    errors.push('runGraphCli flags: runGraphCli or its CLI flags not found in src/graph.ts')
  } else {
    expectedCliFlagCount = expectedCliFlags.size
    const cliSection = extractSection(apiDoc, /^####\s+`apack-state-graph`\s+CLI(?:\s|$)/, 4)
    if (!cliSection) {
      errors.push('runGraphCli flags: documented section `#### \\`apack-state-graph\\` CLI` not found in docs/api.md')
    } else {
      const { tableFlags, mentionedLongFlags } = extractDocumentedCliFlags(cliSection)
      if (tableFlags.size === 0) {
        errors.push('runGraphCli flags: no flags found in CLI Flag table of docs/api.md')
      } else {
        const missing = [...expectedCliFlags].filter((f) => !tableFlags.has(f)).sort()
        const stale = new Set([...tableFlags, ...mentionedLongFlags].filter((f) => !expectedCliFlags.has(f)))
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
  `docs/api.md in sync with ${reports.length} API reports (${totalExports} exports, ${INTERFACE_CHECKS.map((c) => c.name).join(', ')} fields, ${expectedDefKeys.size} Def keys & signatures, ${expectedLoadOptions.size} Load options & shapes, ${expectedCliFlagCount} CLI flags verified)`,
)
