// No script of the manifest runs a command more than one installed package declares. npm links one of them into
// `node_modules/.bin`, and which one depends on the install: `typescript`, `typescript-6` (which `vue-tsc` runs on)
// and `typescript-5.7` each declare `tsc`, so `tsc -b` in a script, `npx tsc`, or `node_modules/.bin/tsc` may run
// another TypeScript than the one `typescript` names. Which commands are declared twice is read from
// `package-lock.json`, which says what every installed package declares. It fails naming each script with a word that
// is one, anywhere in it, and the package to call it through instead.
//
// It catches the forms a script's author writes, however the command is quoted, escaped, wrapped, defaulted or cased.
// It is not a sandbox against a script built to hide one: the shell can assemble a word from parts no reading of the
// text sees.
//
//   node tools/scripts-check.mjs
//   node tools/scripts-check.mjs <directory>   (a copy of the repository, to see it fail)
import * as fs from 'node:fs'
import * as path from 'node:path'

/** Each command more than one package installed at the top of `node_modules` declares, with the packages. */
export const ambiguousBins = (lock) => {
  const declared = new Map()
  for (const [where, entry] of Object.entries(lock.packages ?? {})) {
    const name = where.startsWith('node_modules/') ? where.slice('node_modules/'.length) : undefined
    // Only a package at the top of `node_modules` is linked into its `.bin`.
    if (!name || name.includes('node_modules/') || !entry.bin) continue
    for (const bin of Object.keys(entry.bin)) declared.set(bin, [...(declared.get(bin) ?? []), name])
  }
  return new Map([...declared].filter(([, packages]) => packages.length > 1))
}

/**
 * What separates the shell's words: whitespace and newlines, quotes, backquotes, `;`, `&`, `|`, `!`, `=`,
 * parentheses (`$(` included), redirections, and the braces, commas and colons of a parameter's expansion and of a
 * brace's. A word read this way is what a script may run, however it is run: first in its command, after `env`,
 * `time`, `npx` or `sh -c "…"`, quoted, as an option's value, as a parameter's default (`${x:-tsc}`), or as an
 * argument another tool runs (`concurrently "tsc -b"`).
 */
const SHELL_WORDS = /[\s'"`;&|!=()<>{},:]+/

/** What opens a parameter's expansion up to its operator: `${x` of `${x-tsc}`, `${x:-tsc}` or `${x+tsc}`. */
const EXPANSION = /\$\{[A-Za-z_][A-Za-z0-9_]*/g

/**
 * How a command is called by the package that declares it: `node_modules/<package>/bin/<command>`, the whole word,
 * its parts split on `/` or, as Windows writes them, `\`, with no `..` among them (`climbs`).
 */
const BY_PACKAGE = /^(?:\.\/)?node_modules\/(?:@[^/]+\/)?[^/]+\/bin\/[^/]+$/
const byPackage = (word) => BY_PACKAGE.test(word.replaceAll('\\', '/')) && !climbs(word)

/** Whether a word's path climbs out of where it says it is, which a call by its package never does. */
const climbs = (word) => word.split(/[/\\]/).includes('..')

/**
 * The command a word names: the last part of its path, split on `/` or `\`, without a Windows `.cmd`, in lower case,
 * since the file systems macOS and Windows make by default find a file in any case: `TSC` runs `.bin/tsc` there.
 */
const commandOf = (word) =>
  word
    .split(/[/\\]/)
    .at(-1)
    .toLowerCase()
    .replace(/\.cmd$/, '')

/**
 * Each command of `ambiguous` a script names, once, other than by its package. The script is read as written, and
 * again with its quotes and escapes taken out, as the shell joins `t"s"c` or `t\sc` into one word; a word's leading
 * `-`, `+` and `?` are an operator of an expansion or an option's dashes, not part of a command. This reads no shell
 * grammar, so it also refuses a command only named, as in `echo tsc`, which errs the way that keeps a script from
 * running another TypeScript than it names.
 */
export const ambiguousCalls = (script, ambiguous) => {
  const named = new Map([...ambiguous.keys()].map((bin) => [bin.toLowerCase(), bin]))
  const found = new Set()
  for (const reading of [script, script.replace(/[\\'"]/g, '')])
    for (const written of reading.replace(EXPANSION, ' ').split(SHELL_WORDS)) {
      const word = written.replace(/^[-+?]+/, '')
      const command = named.get(commandOf(word))
      if (command !== undefined && !byPackage(word)) found.add(command)
    }
  return [...found]
}

/** What is wrong with the scripts of the manifest in `root`, read against its lockfile. */
export const scriptsProblems = (root) => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'))
  const scripts = Object.entries(manifest.scripts ?? {})
  if (scripts.length === 0) throw new Error(`${root}/package.json has no scripts to read`)
  const ambiguous = ambiguousBins(lock)
  const problems = []
  for (const [name, script] of scripts) {
    for (const bin of ambiguousCalls(script, ambiguous)) {
      const packages = ambiguous.get(bin)
      problems.push(
        `package.json scripts.${name} runs \`${bin}\` through node_modules/.bin, which ${packages.join(', ')} each ` +
          `declare, so which one runs depends on the install: call it by its package, ` +
          `\`node node_modules/<package>/bin/${bin}\` (for TypeScript, \`node node_modules/typescript/bin/tsc\`)`,
      )
    }
  }
  return { problems, scripts: scripts.length, ambiguous }
}

if (import.meta.main) {
  const root = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, '..'))
  const { problems, scripts, ambiguous } = scriptsProblems(root)
  if (problems.length) {
    console.error(problems.join('\n'))
    process.exit(1)
  }
  const names = [...ambiguous.keys()].map((bin) => `\`${bin}\``).join(', ')
  console.log(`${scripts} scripts, none calling a command two packages declare (${names || 'none is'})`)
}
