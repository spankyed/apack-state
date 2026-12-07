// Cached TypeScript compiler loading, tsconfig option parsing, and SourceFile reuse for `@apackdev/state/graph`.
import { statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type * as TS from 'typescript'

export type TsModule = typeof TS

const MAX_CONFIG_CACHE = 32
const MAX_PROGRAM_BUCKETS = 8
const MAX_LIB_FILES = 2_000
const MAX_USER_FILES = 500

class LruCache<K, V> {
  readonly #map = new Map<K, V>()
  readonly #limit: number

  constructor(limit: number) {
    this.#limit = limit
  }

  get(key: K): V | undefined {
    const value = this.#map.get(key)
    if (value === undefined) return undefined
    this.#map.delete(key)
    this.#map.set(key, value)
    return value
  }

  set(key: K, value: V): void {
    this.#map.delete(key)
    if (this.#map.size >= this.#limit) {
      const oldest = this.#map.keys().next().value
      if (oldest !== undefined) this.#map.delete(oldest)
    }
    this.#map.set(key, value)
  }

  delete(key: K): void {
    this.#map.delete(key)
  }
}

interface CachedConfig {
  readonly files: ReadonlyArray<readonly [string, string | undefined]>
  readonly exists: ReadonlyArray<readonly [string, boolean]>
  readonly options: TS.CompilerOptions | undefined
  readonly error: number | undefined
}

type CachedFile =
  | { readonly kind: 'lib'; readonly mtimeMs: number; readonly size: number; readonly sf: TS.SourceFile }
  | { readonly kind: 'user'; readonly text: string; readonly sf: TS.SourceFile }

interface OptionsBucket {
  readonly libFiles: LruCache<string, CachedFile>
  readonly userFiles: LruCache<string, CachedFile>
}

interface TsCache {
  readonly configs: LruCache<string, CachedConfig>
  readonly buckets: LruCache<string, OptionsBucket>
}

const tsCaches = new WeakMap<TsModule, TsCache>()

const cacheFor = (ts: TsModule): TsCache => {
  let cache = tsCaches.get(ts)
  if (!cache) {
    cache = { configs: new LruCache(MAX_CONFIG_CACHE), buckets: new LruCache(MAX_PROGRAM_BUCKETS) }
    tsCaches.set(ts, cache)
  }
  return cache
}

const bucketFor = (cache: TsCache, optionsKey: string): OptionsBucket => {
  let bucket = cache.buckets.get(optionsKey)
  if (!bucket) {
    bucket = { libFiles: new LruCache(MAX_LIB_FILES), userFiles: new LruCache(MAX_USER_FILES) }
    cache.buckets.set(optionsKey, bucket)
  }
  return bucket
}

const sourceFileKey = (langOrOpts: TS.ScriptTarget | TS.CreateSourceFileOptions): string =>
  typeof langOrOpts === 'object'
    ? `${langOrOpts.languageVersion}:${langOrOpts.impliedNodeFormat ?? ''}:${langOrOpts.jsDocParsingMode ?? ''}`
    : String(langOrOpts)

const isLibFile = (fileName: string, defaultLibDir: string): boolean =>
  fileName.includes('/node_modules/') ||
  fileName.includes('\\node_modules\\') ||
  fileName.startsWith(`${defaultLibDir}/`) ||
  fileName.startsWith(`${defaultLibDir}\\`)

const statIfPresent = (fileName: string): { readonly mtimeMs: number; readonly size: number } | undefined => {
  try {
    return statSync(fileName)
  } catch {
    return undefined
  }
}

/**
 * Every `typescript` a resolution root reaches, in order: the target project's, then this package's. One without a
 * compiler API, as TypeScript 7 has none, is passed over, and an error names the versions found when none has one.
 */
export const loadTsFrom = (roots: readonly string[], accept: (ts: TsModule) => boolean = () => true): TsModule => {
  const found = new Set<string>()
  for (const root of roots) {
    let candidate: TsModule
    try {
      candidate = createRequire(root)('typescript') as TsModule
    } catch {
      continue
    }
    if (typeof candidate.createProgram !== 'function') {
      found.add(`${String(candidate.version)} (no compiler API)`)
      continue
    }
    if (accept(candidate)) return candidate
    found.add(candidate.version)
  }
  throw new Error(
    `@apackdev/state/graph needs typescript's compiler API, from a version >=5.7.0 <7` +
      (found.size ? `; found ${[...found].join(', ')}` : '; none resolves'),
  )
}

/** Loads the peer `typescript` module from the target project or this package. */
export const loadTs = (fromDir: string): TsModule => loadTsFrom([join(fromDir, 'package.json'), import.meta.url])

// Expected when parsing a tsconfig solely for compiler options: no matched inputs (readDirectory returns []) or a
// not-yet-present extended config file.
const IGNORED_CONFIG_ERRORS = new Set([18003, 5083, 6053])

/** Parses compiler options from `configPath`, caching across calls until any read or probed config file changes. */
export const readConfigOptions = (
  ts: TsModule,
  configPath: string,
  explicit: boolean,
): TS.CompilerOptions | undefined => {
  const cache = cacheFor(ts)
  const hit = cache.configs.get(configPath)
  if (
    hit &&
    hit.files.every(([path, text]) => ts.sys.readFile(path) === text) &&
    hit.exists.every(([path, present]) => ts.sys.fileExists(path) === present)
  ) {
    if (explicit && hit.error !== undefined) throw new Error(`Invalid tsconfig: ${configPath} (TS${hit.error})`)
    return hit.options
  }

  const files: Array<readonly [string, string | undefined]> = []
  const exists: Array<readonly [string, boolean]> = []
  let unrecoverable: number | undefined
  const host: TS.ParseConfigFileHost = {
    ...ts.sys,
    readDirectory: () => [],
    fileExists: (path) => {
      const present = ts.sys.fileExists(path)
      exists.push([path, present])
      return present
    },
    readFile: (path) => {
      const text = ts.sys.readFile(path)
      files.push([path, text])
      return text
    },
    onUnRecoverableConfigFileDiagnostic: (diag) => {
      unrecoverable ??= diag.code
    },
  }
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath.replaceAll('\\', '/'), {}, host)
  const error = unrecoverable ?? parsed?.errors.find((diag) => !IGNORED_CONFIG_ERRORS.has(diag.code))?.code
  const options = parsed?.options
  cache.configs.set(configPath, { files, exists, options, error })
  if (explicit && error !== undefined) throw new Error(`Invalid tsconfig: ${configPath} (TS${error})`)
  return options
}

/** Creates a fresh `ts.Program` backed by bounded per-options `SourceFile` caches for fast repeated analysis. */
export const createCachedProgram = (
  ts: TsModule,
  resolved: readonly string[],
  compilerOptions: TS.CompilerOptions,
): TS.Program => {
  const bucket = bucketFor(cacheFor(ts), JSON.stringify(compilerOptions))
  const host = ts.createCompilerHost(compilerOptions, true)
  const defaultLibDir = host.getDefaultLibLocation?.() ?? dirname(host.getDefaultLibFileName(compilerOptions))

  host.getSourceFile = (fileName, langOrOpts, onError, shouldCreateNewSourceFile) => {
    const key = `${sourceFileKey(langOrOpts)}\0${fileName}`
    const isLib = isLibFile(fileName, defaultLibDir)
    const store = isLib ? bucket.libFiles : bucket.userFiles
    const stat = isLib ? statIfPresent(fileName) : undefined
    if (isLib && !stat) {
      store.delete(key)
      return undefined
    }
    const hit = shouldCreateNewSourceFile ? undefined : store.get(key)
    if (hit?.kind === 'lib' && stat && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.sf

    let text: string | undefined
    try {
      text = ts.sys.readFile(fileName)
    } catch (err) {
      onError?.(err instanceof Error ? err.message : String(err))
      return ts.createSourceFile(fileName, '', langOrOpts, true)
    }
    if (text === undefined) {
      store.delete(key)
      return undefined
    }
    if (hit?.kind === 'user' && hit.text === text) return hit.sf

    const sf = ts.createSourceFile(fileName, text, langOrOpts, true)
    store.set(key, stat ? { kind: 'lib', mtimeMs: stat.mtimeMs, size: stat.size, sf } : { kind: 'user', text, sf })
    return sf
  }

  return ts.createProgram(resolved, compilerOptions, host)
}
