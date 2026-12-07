// The files a TypeScript project names for its compiler, read from its tsconfig.json without the compiler: `files`,
// `include` and `exclude`, each taken from the nearest config of the `extends` chain that sets it. A file the compiler
// reaches only because an included one imports it is not one the project names. Nor is a file the compiler names and
// does not check: a declaration file, and one that says `@ts-nocheck`. What is not read here is refused
// rather than guessed: an `extends` that is not one relative path, a pattern that leaves its config's directory, and
// a `**` that is not a whole segment.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { codeOf } from './source.mjs'

// What the compiler reads without `allowJs`, which is not read here
const COMPILED = /\.(?:[cm]?ts|tsx)$/
const WILD = /[*?]/
// A file with no program in it that could fail to compile
// A declaration file: `.d.ts`, and since the compiler reads `a.d.json.ts` as one, any name that holds `.d.` before it
const DECLARES = /\.d\.(?:[^/]+\.)?[cm]?ts$/
// A wildcard does not stand for a name that begins with a dot, a file's or a directory's
const SHOWN = '(?!\\.)'

/** A tsconfig.json as data: JSON that may hold comments and a comma before a closing bracket. */
function parsed(file) {
  const text = fs.readFileSync(file, 'utf8')
  const code = codeOf(text)
  const kept = codeOf(text, { only: 'comments' }).split('')
  for (const found of code.matchAll(/,(?=\s*[}\]])/g)) kept[found.index] = ' '
  return JSON.parse(kept.join(''))
}

/** The configs from `file` up its `extends` chain, nearest first, each with the directory its paths are relative to. */
function chain(file) {
  const configs = []
  const seen = new Set()
  for (let at = file; at !== undefined;) {
    if (seen.has(at)) throw new Error(`${at} extends itself`)
    seen.add(at)
    const config = parsed(at)
    configs.push({ dir: path.dirname(at), config })
    const base = config.extends
    if (base !== undefined && (typeof base !== 'string' || !base.startsWith('.'))) {
      throw new Error(`${at} extends ${JSON.stringify(base)}, and only one relative path is read`)
    }
    at = base === undefined ? undefined : path.resolve(path.dirname(at), base.endsWith('.json') ? base : `${base}.json`)
  }
  return configs
}

/** The regular expression a pattern is, over a path relative to its config's directory and slash-separated. */
function pattern(written, { excludes }) {
  const segments = written.replace(/^\.\//, '').replace(/\/$/, '').split('/')
  const refused =
    path.isAbsolute(written) ||
    written.includes('${') ||
    segments.some((s) => s === '..' || (s.includes('**') && s !== '**'))
  if (refused) throw new Error(`the pattern ${JSON.stringify(written)} is not one that is read`)
  const last = segments.at(-1)
  // A last segment that names no file is a directory, and stands for everything under it
  if (!excludes && (last === '**' || !(WILD.test(last) || last.includes('.')))) segments.push('**', '*')
  if (segments.at(-1) === '**') segments.push('*')
  const body = segments
    .map((segment, index) => {
      if (segment === '**') return `(?:${SHOWN}[^/]+/)*`
      const text = segment
        .replace(/[.+^$()|[\]{}\\]/g, '\\$&')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
      const named = /^[*?]/.test(segment) ? `${SHOWN}${text}` : text
      return index === segments.length - 1 ? named : `${named}/`
    })
    .join('')
  // What is excluded takes everything under it along
  return new RegExp(`^${body}${excludes ? '(?:/.*)?' : ''}$`)
}

/**
 * Whether the project of the tsconfig.json at `config` names a file and checks it, as a function of the file's
 * absolute path. It
 * throws where the config is not there, is not JSON, or says something that is not read here.
 */
export function projectIncludes(config) {
  const configs = chain(config)
  const nearest = (key) => configs.find((each) => each.config[key] !== undefined)
  const set = (key) => {
    const found = nearest(key)
    if (found === undefined) return undefined
    if (!Array.isArray(found.config[key]) || found.config[key].some((each) => typeof each !== 'string')) {
      throw new Error(`its \`${key}\` is not a list of strings`)
    }
    return { dir: found.dir, list: found.config[key] }
  }
  const relative = (dir, file) => path.relative(dir, file).split(path.sep).join('/')
  const under = (dir, file) => !/^\.\.(?:\/|$)/.test(relative(dir, file))
  const matcher = (key, excludes) => {
    const found = set(key)
    if (found === undefined) return undefined
    const patterns = found.list.map((written) => pattern(written, { excludes }))
    return (file) => patterns.some((each) => each.test(relative(found.dir, file)))
  }

  const files = set('files')
  const listed = new Set((files?.list ?? []).map((file) => path.resolve(files.dir, file)))
  // With neither `files` nor `include`, a project is everything under its config
  const top = configs[0].dir
  const included = matcher('include', false) ?? (files ? () => false : (file) => under(top, file))
  const outDir = configs.find((each) => each.config.compilerOptions?.outDir !== undefined)
  const built = outDir === undefined ? undefined : path.resolve(outDir.dir, outDir.config.compilerOptions.outDir)
  // Left out unless `exclude` says otherwise: what is installed, and what the project itself builds
  const excluded =
    matcher('exclude', true) ??
    ((file) => file.split(path.sep).includes('node_modules') || (built !== undefined && under(built, file)))
  const named = (file) => COMPILED.test(file) && (listed.has(file) || (included(file) && !excluded(file)))
  // A file that asks not to be checked is taken at its word wherever it says so, in whatever case, as the compiler
  // reads it: this errs towards not counting
  // A project that says `noCheck` compiles its files and checks none of them
  const unchecked = configs.find((each) => each.config.compilerOptions?.noCheck !== undefined)
  const checks = unchecked === undefined || unchecked.config.compilerOptions.noCheck === false
  const checked = (file) => checks && !DECLARES.test(file) && !/@ts-nocheck/i.test(fs.readFileSync(file, 'utf8'))
  return (file) => named(file) && checked(file)
}
