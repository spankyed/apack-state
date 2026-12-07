// The layers: each is a TypeScript project in a folder of its own, and may import only the layers it is listed as
// seeing. The compiler refuses the rest, since a project compiles no file outside its folder but through a
// reference. This holds each project's settings to the table, so the table is what is true.
import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * Each layer: what it is, and the layers it may import. None sees a library but the language's own, but for the
 * simulated host and the models, which `@apackdev/orderings` schedules. A `pure` layer
 * is one a step runs in: the linter refuses it a promise, a clock and a random number, which the language's own
 * library has (`.oxlintrc.json`, held to this table by `tools/purity.test.mjs`).
 */
export const LAYERS = {
  contract: { is: 'What a definition is, what a kernel is given and what it gives back', sees: [], pure: true },
  reference: { is: 'The contract as the simplest program that meets it', sees: ['contract'], pure: true },
  core: { is: 'The kernel: the contract, indexed and shared', sees: ['contract'], pure: true },
  conformance: { is: 'The contract as cases, run against every kernel', sees: ['contract'] },
  door: { is: 'A definition written against its shape, checked by the compiler', sees: ['contract'], pure: true },
  'type-tests': {
    is: 'Programs the door must refuse, and ones it must take',
    sees: ['contract', 'door', 'host', 'runtime', 'package'],
  },
  exemplars: {
    is: 'What apack needs, written the way apack would write it',
    sees: ['contract', 'door', 'conformance'],
  },
  host: {
    is: 'A kernel driven over a store, a clock and what is outside, each of them a port',
    sees: ['contract'],
  },
  sim: {
    is: 'The ports of a simulated host: a store, a clock and calls outside, done when a schedule says',
    sees: ['contract', 'host'],
  },
  runtime: {
    is: 'A system: the host on the store, clock and transport it is given, its states reached by handles',
    sees: ['contract', 'door', 'host'],
  },
  package: {
    is: 'What a program imports: the door, the system, a binding for Vue components and what a test uses',
    sees: ['contract', 'door', 'host', 'runtime', 'reference'],
  },
  models: {
    is: 'Small systems on the simulated host, run under every order their parts can land in',
    sees: ['contract', 'conformance', 'host', 'sim'],
  },
}

// Top-level folders that hold no layer: tooling, documents, what is built, and checks that run layers from outside
const NOT_LAYERS = new Set(['node_modules', 'dist', 'docs', 'tools', 'checks'])

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}
const sorted = (list) => [...list].sort().join(', ') || 'nothing'

/** What is wrong between the table and the projects under `root`. */
export function layersProblems(root, layers = LAYERS) {
  const problems = []
  const names = Object.keys(layers)
  for (const [name, { sees }] of Object.entries(layers)) {
    for (const seen of sees) {
      if (!names.includes(seen)) problems.push(`layer ${name}: sees ${seen}, which is no layer`)
    }
    const config = readJson(path.join(root, name, 'tsconfig.json'))
    if (config === undefined) {
      problems.push(`layer ${name}: has no ${name}/tsconfig.json that can be read`)
      continue
    }
    const references = (config.references ?? []).map((reference) => reference.path)
    const allowed = sees.map((seen) => `../${seen}`)
    if (sorted(references) !== sorted(allowed)) {
      problems.push(
        `layer ${name}: its project references ${sorted(references)}, and the table lets it see ${sorted(allowed)}`,
      )
    }
    if (config.extends !== '../tsconfig.base.json') problems.push(`layer ${name}: its project does not extend the base`)
    const options = config.compilerOptions ?? {}
    for (const key of ['lib', 'types', 'typeRoots', 'paths', 'composite']) {
      if (key in options) problems.push(`layer ${name}: its project sets ${key}, which only the base may`)
    }
    if (options.rootDir !== '.') problems.push(`layer ${name}: its project compiles files from outside its folder`)
  }

  const base = readJson(path.join(root, 'tsconfig.base.json'))?.compilerOptions ?? {}
  if (sorted(base.lib ?? ['<the default>']) !== 'es2022')
    problems.push('the base gives the layers a library other than es2022')
  if (sorted(base.types ?? ['<the default>']) !== 'nothing') problems.push('the base gives the layers ambient types')
  if (base.composite !== true) problems.push('the base does not make each layer a project of its own')

  const solution = (readJson(path.join(root, 'tsconfig.json'))?.references ?? []).map((reference) => reference.path)
  if (sorted(solution) !== sorted(names)) {
    problems.push(`tsconfig.json builds ${sorted(solution)}, and the layers are ${sorted(names)}`)
  }

  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || NOT_LAYERS.has(entry.name) || names.includes(entry.name))
      continue
    const holds = fs
      .readdirSync(path.join(root, entry.name))
      .some((file) => /\.[cm]?tsx?$|^tsconfig.*\.json$/.test(file))
    if (holds) problems.push(`${entry.name}/ holds TypeScript and is not a layer in tools/layers.mjs`)
  }
  return problems
}
