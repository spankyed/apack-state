// No script of the manifest runs a command more than one installed package declares. npm links one of them into
// `node_modules/.bin`, and which one depends on the install: `typescript`, `typescript-6` (which `vue-tsc` runs on)
// and `typescript-5.7` each declare `tsc`, so `tsc -b` in a script, `npx tsc`, or `node_modules/.bin/tsc` may run
// another TypeScript than the one `typescript` names. Which commands are declared twice is read from
// `package-lock.json`, which says what every installed package declares. It fails naming each script that calls one,
// and the package to call it through instead.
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

/** What runs a command it is given: npx, `npm exec`, `npm x` and the shell's `exec`, each before its own options. */
const RUNNERS = [['npx'], ['pnpx'], ['npm', 'exec'], ['npm', 'x'], ['exec']]

/** Each command a script runs that resolves through `node_modules/.bin` to one of `ambiguous`. */
export const ambiguousCalls = (script, ambiguous) => {
  const found = []
  // A command starts at the start, and after `&&`, `||`, `;`, `|`, `(`, a backquote or `$(`.
  for (const command of script.split(/&&|\|\||[;|()`]|\$\(/)) {
    let words = command.trim().split(/\s+/).filter(Boolean)
    while (words.length && /^[A-Za-z_]\w*=/.test(words[0])) words = words.slice(1)
    for (const runner of RUNNERS) {
      if (runner.every((word, i) => words[i] === word)) {
        words = words.slice(runner.length)
        while (words.length && words[0].startsWith('-')) words = words.slice(1)
        break
      }
    }
    if (!words.length) continue
    // `node node_modules/.bin/tsc` runs the link npm made, as `node_modules/.bin/tsc` does.
    const called = words[0] === 'node' ? words.find((word, i) => i > 0 && !word.startsWith('-')) : words[0]
    if (!called) continue
    const through = called.includes('/') ? called.split('/').at(-2) === '.bin' : words[0] !== 'node'
    const bin = called.split('/').at(-1)
    if (through && ambiguous.has(bin)) found.push(bin)
  }
  return found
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
        `package.json scripts.${name} calls \`${bin}\` through node_modules/.bin, which ${packages.join(', ')} each ` +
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
