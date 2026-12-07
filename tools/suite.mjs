// The entries of the list a suite exports, read from its source: each object written in that list, or in an array the
// list spreads, wherever that array is declared. What is read is what is written. A list that is built some other way
// (a call, a loop, `export *`) has no entry this can find, and a mark over its cases does not count.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterSpace, closeOf, codeOf, depthsOf } from './source.mjs'

const NAME = String.raw`[\w$]+`
// A declaration, which the `const` of `as const` is not
const DECLARED = new RegExp(String.raw`(?<!\bas\s+)\b(export\s+)?const\s+(${NAME})`, 'g')
const IMPORTED = new RegExp(String.raw`\bimport\s*\{([^}]*)\}\s*from\s*(['"])`, 'g')
const EXPORTED = new RegExp(String.raw`\bexport\s*\{([^}]*)\}(?:\s*from\s*(['"]))?`, 'g')
const BOUND = new RegExp(String.raw`^(${NAME})(?:\s+as\s+(${NAME}))?$`)
const SPREAD = new RegExp(String.raw`^\.\.\.\s*(${NAME})$`)
const ALONE = new RegExp(`^${NAME}$`)

/** The module a specifier written at `quote` in `text` names, as a file, or undefined where it is not relative. */
function moduleAt(file, text, quote) {
  const specifier = text.slice(quote + 1, text.indexOf(text[quote], quote + 1))
  return specifier.startsWith('.') ? path.resolve(path.dirname(file), specifier) : undefined
}

/** The names between the braces of an import or an export, each as `[written first, written after as]`. */
const boundIn = (braced) =>
  braced
    .split(',')
    .map((item) => BOUND.exec(item.trim()))
    .filter((found) => found !== null)
    .map((found) => [found[1], found[2] ?? found[1]])

/** Where the value a `const` is given starts: past the `=` that follows its name and its type, or -1. */
function valueAt(code, depths, from) {
  for (let i = from; i < code.length && code[i] !== ';' && depths[i] >= depths[from]; i += 1) {
    if (depths[i] !== depths[from] || code[i] !== '=') continue
    if ('=>'.includes(code[i + 1]) || '=!<>'.includes(code[i - 1])) continue
    return afterSpace(code, i + 1)
  }
  return -1
}

/**
 * A file's top-level names: `locals` maps each to the array or object it is declared as, or to the export of another
 * module it is imported as, and `exports` maps what the file exports to the same.
 */
function read(file) {
  const text = fs.readFileSync(file, 'utf8')
  const code = codeOf(text)
  const depths = depthsOf(code)
  const locals = new Map()
  const exports = new Map()
  const top = (pattern) => [...code.matchAll(pattern)].filter((found) => depths[found.index] === 0)

  for (const found of top(DECLARED)) {
    const at = valueAt(code, depths, found.index + found[0].length)
    const close = at === -1 || !'[{'.includes(code[at]) ? -1 : closeOf(code, depths, at)
    // A literal that something is then done to (a call, an index, a member) is not the value the name has
    if (close === -1 || '.[(?'.includes(code[afterSpace(code, close + 1)] ?? ' ')) continue
    const literal = { file, kind: code[at] === '[' ? 'array' : 'object', at }
    locals.set(found[2], literal)
    if (found[1] !== undefined) exports.set(found[2], literal)
  }
  for (const found of top(IMPORTED)) {
    const from = moduleAt(file, text, found.index + found[0].length - 1)
    for (const [theirs, mine] of boundIn(found[1])) locals.set(mine, { from, name: theirs })
  }
  for (const found of top(EXPORTED)) {
    const from = found[2] === undefined ? undefined : moduleAt(file, text, found.index + found[0].length - 1)
    for (const [mine, theirs] of boundIn(found[1])) {
      exports.set(theirs, found[2] === undefined ? { local: mine } : { from, name: mine })
    }
  }
  return { code, depths, locals, exports }
}

/** The pieces of the array that opens at `open`, each as its trimmed code and where that starts. */
function elements({ code, depths }, open) {
  const close = closeOf(code, depths, open)
  const pieces = []
  let from = open + 1
  for (let i = open + 1; i <= close; i += 1) {
    if (depths[i] !== depths[open] + (i === close ? 0 : 1) || (code[i] !== ',' && i !== close)) continue
    const at = afterSpace(code, from)
    if (at < i) pieces.push({ at, code: code.slice(at, i).trimEnd() })
    from = i + 1
  }
  return pieces
}

/**
 * Where every entry of the list `list`, exported by the module `index`, is written: a set of `<file>:<offset>`, the
 * file absolute and the offset that of the entry's opening brace. Undefined where the list is not written as an array.
 */
export function suiteEntries(index, list) {
  const files = new Map()
  const fileOf = (file) => {
    if (!files.has(file)) files.set(file, fs.existsSync(file) ? read(file) : undefined)
    return files.get(file)
  }
  /** The array or object a name stands for, through every import and re-export between it and its declaration. */
  const follow = (bound, file, seen) => {
    if (bound === undefined) return undefined
    if (bound.kind !== undefined) return bound
    const [next, table] = bound.local === undefined ? [bound.from, 'exports'] : [file, 'locals']
    const name = bound.local ?? bound.name
    if (next === undefined || seen.has(`${next}:${table}:${name}`)) return undefined
    seen.add(`${next}:${table}:${name}`)
    return follow(fileOf(next)?.[table].get(name), next, seen)
  }
  const localOf = (file, name) => follow({ local: name }, file, new Set())

  const entries = new Set()
  const arrays = new Set()
  const collect = (array) => {
    if (arrays.has(`${array.file}:${array.at}`)) return
    arrays.add(`${array.file}:${array.at}`)
    const source = fileOf(array.file)
    for (const piece of elements(source, array.at)) {
      const whole =
        piece.code[0] === '{' && closeOf(source.code, source.depths, piece.at) === piece.at + piece.code.length - 1
      const spread = SPREAD.exec(piece.code)
      const named = spread ?? ALONE.exec(piece.code)
      const value = named === null ? undefined : localOf(array.file, named[1] ?? named[0])
      if (whole) entries.add(`${array.file}:${piece.at}`)
      else if (spread !== null && value?.kind === 'array') collect(value)
      else if (spread === null && value?.kind === 'object') entries.add(`${value.file}:${value.at}`)
    }
  }
  const exported = follow({ from: path.resolve(index), name: list }, undefined, new Set())
  if (exported?.kind !== 'array') return undefined
  collect(exported)
  return entries
}
