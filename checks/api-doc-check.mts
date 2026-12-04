// Hardening and contract checks for `scripts/api-doc-check.mjs`: Def/Load signature shapes, argv tracking,
// switch block refusals, else { if } chain reachability, CommonMark fences, duplicate type declarations,
// Pick/Omit strictness, and dash-matching regex inspection.
//
//   npx vitest run api-doc-check
import { ok, strictEqual } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from './checks.mts'

const root = join(import.meta.dirname, '..')
const script = join(root, 'scripts', 'api-doc-check.mjs')

interface RunResult {
  readonly status: number | null
  readonly out: string
  readonly err: string
}

const withFixture = (mutate: (dir: string) => void): RunResult => {
  const dir = mkdtempSync(join(tmpdir(), 'api-doc-check-'))
  try {
    cpSync(join(root, 'etc'), join(dir, 'etc'), { recursive: true })
    cpSync(join(root, 'docs', 'api.md'), join(dir, 'docs', 'api.md'))
    cpSync(join(root, 'src', 'types.ts'), join(dir, 'src', 'types.ts'))
    cpSync(join(root, 'src', 'graph.ts'), join(dir, 'src', 'graph.ts'))
    cpSync(join(root, 'src', 'graph'), join(dir, 'src', 'graph'), { recursive: true })
    mutate(dir)
    const ran = spawnSync(process.execPath, [script, dir], { cwd: root, encoding: 'utf8' })
    return { status: ran.status, out: ran.stdout, err: ran.stderr }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const editFile = (file: string, find: string, replace: string): void => {
  const before = readFileSync(file, 'utf8')
  ok(before.includes(find), `Expected snippet not found in ${file}: ${find}`)
  writeFileSync(file, before.replace(find, replace))
}

const WAIT_FOR_DOC = [
  '```ts',
  'interface WaitForOptions {',
  '  readonly timeout?: number             // reject when the predicate has not matched within this many ms (finite, >= 0)',
  "  readonly clock?: Pick<Clock, 'after'> // what schedules `timeout` (defaults to `setTimeout`, in parts past its 2^31 - 1 ms limit)",
  '  readonly signal?: AbortSignal         // reject with `signal.reason` when it aborts',
  '}',
  '```',
].join('\n')

const WAIT_FOR_REPORT = [
  'export interface WaitForOptions {',
  "    readonly clock?: Pick<Clock, 'after'>;",
  '    readonly signal?: AbortSignal;',
  '    readonly timeout?: number;',
  '}',
].join('\n')

await run([
  [
    'passes on an unmodified copy of the repo reports, docs, and sources',
    () => {
      const res = withFixture(() => {})
      strictEqual(res.status, 0, res.err)
      ok(res.out.includes('Def keys & signatures'), res.out)
      ok(res.out.includes('Load options & shapes'), res.out)
    },
  ],
  [
    'catches Def key signature shape drift',
    () => {
      const missingFn = withFixture((dir) => {
        editFile(
          join(dir, 'docs', 'api.md'),
          '`initial: Names<S> \\| ((data: Read<DataAt<R, H>>) => Names<S>)`',
          '`initial: Names<S>`',
        )
      })
      strictEqual(missingFn.status, 1)
      ok(missingFn.err.includes("Def key 'initial': missing documented shape(s): function (=>)"), missingFn.err)

      const wrongShape = withFixture((dir) => {
        editFile(
          join(dir, 'docs', 'api.md'),
          '`(scope: EventScope) => (() => void \\| PromiseLike<void>) \\| void`',
          '`{ readonly cleanup?: () => void }`',
        )
      })
      strictEqual(wrongShape.status, 1)
      ok(wrongShape.err.includes("Def key 'setup': missing documented shape(s): function (=>)"), wrongShape.err)
      ok(wrongShape.err.includes("Def key 'setup': stale documented shape(s)"), wrongShape.err)
    },
  ],
  [
    'catches Load option object shape and nested property drift',
    () => {
      const droppedObject = withFixture((dir) => {
        editFile(
          join(dir, 'docs', 'api.md'),
          "`every?: number \\| { readonly ms: number; readonly first?: 'immediately' \\| 'after' }`",
          '`every?: number`',
        )
      })
      strictEqual(droppedObject.status, 1)
      ok(droppedObject.err.includes("Load option 'every': missing documented shape(s): object"), droppedObject.err)
      ok(
        droppedObject.err.includes("Load option 'every': missing documented nested property(ies): first, ms"),
        droppedObject.err,
      )

      const staleNested = withFixture((dir) => {
        editFile(
          join(dir, 'docs', 'api.md'),
          "`every?: number \\| { readonly ms: number; readonly first?: 'immediately' \\| 'after' }`",
          "`every?: number \\| { readonly ms: number; readonly first?: 'immediately' \\| 'after'; readonly bogus?: boolean }`",
        )
      })
      strictEqual(staleNested.status, 1)
      ok(
        staleNested.err.includes("Load option 'every': stale documented nested property(ies) not in Load: bogus"),
        staleNested.err,
      )
    },
  ],
  [
    'rejects untracked argv[0], argv[i++], and out-of-branch argv[++i]',
    () => {
      const zero = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          '  for (let i = 0; i < argv.length; i++) {',
          '  const first = argv[0]\n  void first\n  for (let i = 0; i < argv.length; i++) {',
        )
      })
      strictEqual(zero.status, 1)
      ok(zero.err.includes('reads argv in a way this check cannot'), zero.err)

      const postInc = withFixture((dir) => {
        editFile(join(dir, 'src', 'graph.ts'), 'const next = argv[++i]', 'const next = argv[i++]')
      })
      strictEqual(postInc.status, 1)
      ok(postInc.err.includes('reads argv in a way this check cannot'), postInc.err)

      const outsideBranch = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          '    const arg = argv[i]!',
          '    const arg = argv[i]!\n    const peek = argv[++i]\n    void peek',
        )
      })
      strictEqual(outsideBranch.status, 1)
      ok(outsideBranch.err.includes('reads argv in a way this check cannot'), outsideBranch.err)
    },
  ],
  [
    'recognizes switch (arg) block refusals without marking refused flags as accepted',
    () => {
      const res = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          "    } else if (arg === '--check') {\n      check = true\n    } else if (arg === '--strict') {\n      strict = true\n    } else if (arg === '--json') {\n      json = true\n    } else if (arg === '--compose') {\n      compose = true\n    } else if (arg === '--closed') {\n      closed = true\n    } else if (arg === '--unused') {\n      unused = true\n    } else if (arg.startsWith('--')) {\n      err(`Unknown option: ${arg}\\n`)\n      return 1\n    } else {\n      files.push(arg)\n    }",
          "    } else {\n      switch (arg) {\n        case '--check':\n          check = true\n          break\n        case '--strict':\n          strict = true\n          break\n        case '--json':\n          json = true\n          break\n        case '--compose':\n          compose = true\n          break\n        case '--closed':\n          closed = true\n          break\n        case '--unused':\n          unused = true\n          break\n        case '--blocked': {\n          err('Blocked\\n')\n          return 1\n        }\n        default:\n          if (arg.startsWith('--')) {\n            err(`Unknown option: ${arg}\\n`)\n            return 1\n          }\n          files.push(arg)\n      }\n    }",
        )
      })
      strictEqual(res.status, 0, res.err)
    },
  ],
  [
    'keeps prior branch tests across else { if (...) } blocks',
    () => {
      const res = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          "    } else if (arg.startsWith('--')) {\n      err(`Unknown option: ${arg}\\n`)\n      return 1\n    } else {\n      files.push(arg)\n    }",
          "    } else if (arg.startsWith('--')) {\n      err(`Unknown option: ${arg}\\n`)\n      return 1\n    } else {\n      if (arg === '--unreachable') {\n        check = true\n      }\n      files.push(arg)\n    }",
        )
      })
      strictEqual(res.status, 1)
      ok(res.err.includes('is never reached'), res.err)
    },
  ],
  [
    'parses tilde and 4-backtick fences via stepFence without leaking nested backticks',
    () => {
      const tildeDrift = withFixture((dir) => {
        editFile(
          join(dir, 'docs', 'api.md'),
          WAIT_FOR_DOC,
          '~~~ts\ninterface WaitForOptions {\n  readonly timeout?: number\n}\n~~~',
        )
      })
      strictEqual(tildeDrift.status, 1)
      ok(tildeDrift.err.includes('WaitForOptions: missing documented member(s): clock, signal'), tildeDrift.err)

      const nestedFence = withFixture((dir) => {
        editFile(
          join(dir, 'docs', 'api.md'),
          WAIT_FOR_DOC,
          "````ts\ninterface WaitForOptions {\n  readonly timeout?: number\n  readonly clock?: Pick<Clock, 'after'>\n  readonly signal?: AbortSignal\n}\n````\n\n````md\n```ts\ninterface WaitForOptions {\n  bogus?: number\n}\n```\n````",
        )
      })
      strictEqual(nestedFence.status, 0, nestedFence.err)
    },
  ],
  [
    'flags duplicate type declarations instead of silently dropping the second',
    () => {
      const dupMemberCheck = withFixture((dir) => {
        editFile(
          join(dir, 'docs', 'api.md'),
          WAIT_FOR_DOC,
          `${WAIT_FOR_DOC}\n\n\`\`\`ts\ninterface WaitForOptions {\n  readonly timeout?: number\n  readonly clock?: Pick<Clock, 'after'>\n  readonly signal?: AbortSignal\n  readonly stale?: boolean\n}\n\`\`\``,
        )
      })
      strictEqual(dupMemberCheck.status, 1)
      ok(dupMemberCheck.err.includes('WaitForOptions: declared 2 times'), dupMemberCheck.err)
      ok(dupMemberCheck.err.includes('stale documented member(s) not in API report: stale'), dupMemberCheck.err)

      const dupBlockCheck = withFixture((dir) => {
        editFile(
          join(dir, 'docs', 'api.md'),
          '```ts\ninterface GraphFinding {',
          '```ts\ninterface GraphFinding {\n  bogus: string\n}\n```\n\n```ts\ninterface GraphFinding {',
        )
      })
      strictEqual(dupBlockCheck.status, 1)
      ok(dupBlockCheck.err.includes("GraphFinding (ts fence in graph's section): declared 2 times"), dupBlockCheck.err)
    },
  ],
  [
    'refuses Pick/Omit on unreadable inner types and nonexistent keys in Pick',
    () => {
      const badPickKey = withFixture((dir) => {
        editFile(
          join(dir, 'docs', 'api.md'),
          WAIT_FOR_DOC,
          "```ts\ntype WaitForOptions = Pick<{ timeout?: number; clock?: unknown; signal?: AbortSignal }, 'timeout' | 'clock' | 'signal' | 'nonexistent'>\n```",
        )
      })
      strictEqual(badPickKey.status, 1)
      ok(badPickKey.err.includes('part(s) whose members cannot be read on the page'), badPickKey.err)
      ok(badPickKey.err.includes('nonexistent'), badPickKey.err)

      const unreadableOmit = withFixture((dir) => {
        editFile(
          join(dir, 'etc', 'testing-core.api.md'),
          WAIT_FOR_REPORT,
          "export type WaitForOptions = Omit<Record<string, number>, 'a'>;",
        )
        editFile(
          join(dir, 'docs', 'api.md'),
          WAIT_FOR_DOC,
          "```ts\ntype WaitForOptions = Omit<Record<string, number>, 'b'>\n```",
        )
      })
      strictEqual(unreadableOmit.status, 1)
      ok(unreadableOmit.err.includes("Omit<Record<string, number>, 'a'>"), unreadableOmit.err)
    },
  ],
  [
    'ignores escaped dots in regexes while still catching unescaped dots, dashes, and dash-matching escapes',
    () => {
      const escapedDot = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          '  const files: string[] = []',
          '  const files: string[] = []\n  const isTs = /\\.ts$/\n  const litW = /\\\\W/\n  void isTs; void litW',
        )
      })
      strictEqual(escapedDot.status, 0, escapedDot.err)

      const unescapedDotAfterEscapedSlash = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          '  const files: string[] = []',
          '  const files: string[] = []\n  const bad = /\\\\./\n  void bad',
        )
      })
      strictEqual(unescapedDotAfterEscapedSlash.status, 1)
      ok(
        unescapedDotAfterEscapedSlash.err.includes('a regex that could match a `-`'),
        unescapedDotAfterEscapedSlash.err,
      )

      const nonWord = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          '  const files: string[] = []',
          '  const files: string[] = []\n  const bad = /\\W/\n  void bad',
        )
      })
      strictEqual(nonWord.status, 1)
      ok(nonWord.err.includes('a regex that could match a `-`'), nonWord.err)

      const safeRanges = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          '  const files: string[] = []',
          '  const files: string[] = []\n  const okRe = /[a-z0-9]/\n  void okRe',
        )
      })
      strictEqual(safeRanges.status, 0, safeRanges.err)

      for (const badRe of ['/[-a]/', '/[a-]/', '/[,-.]/', '/[+-/]/', '/[\\t-0]/', '/[\\n-0]/', '/[\\cA-0]/']) {
        const res = withFixture((dir) => {
          editFile(
            join(dir, 'src', 'graph.ts'),
            '  const files: string[] = []',
            `  const files: string[] = []\n  const bad = ${badRe}\n  void bad`,
          )
        })
        strictEqual(res.status, 1, `expected ${badRe} to fail`)
        ok(res.err.includes('a regex that could match a `-`'), `${badRe}: ${res.err}`)
      }
    },
  ],
  [
    'refuses nested-function arg reads, bad for-of forms, exiting-if unreachable flags, mismatched =, untracked push sinks, and union Pick misses',
    () => {
      const nestedArg = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          "    } else if (arg === '--json') {\n      json = true",
          "    } else if (arg === '--json') {\n      json = true\n      const sneaky = () => {\n        if (arg === '--secret') check = true\n      }\n      sneaky()",
        )
      })
      strictEqual(nestedArg.status, 1)
      ok(nestedArg.err.includes('uses an argument in a way this check cannot read'), nestedArg.err)
      ok(nestedArg.err.includes('"--secret"'), nestedArg.err)

      const badForOf = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          '  const files: string[] = []',
          '  const files: string[] = []\n  let x: string\n  for (x of argv) void x',
        )
      })
      strictEqual(badForOf.status, 1)
      ok(badForOf.err.includes('reads argv in a way this check cannot'), badForOf.err)

      const exitingIf = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          "    } else if (arg.startsWith('--')) {\n      err(`Unknown option: ${arg}\\n`)\n      return 1\n    } else {\n      files.push(arg)\n    }",
          "    } else {\n      if (arg.startsWith('--')) {\n        err(`Unknown option: ${arg}\\n`)\n        return 1\n      }\n      if (arg === '--late') {\n        check = true\n      }\n      files.push(arg)\n    }",
        )
      })
      strictEqual(exitingIf.status, 1)
      ok(exitingIf.err.includes('is never reached'), exitingIf.err)

      const prefixNoEq = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          "    } else if (arg === '--json') {",
          "    } else if (arg.startsWith('--json')) {",
        )
      })
      strictEqual(prefixNoEq.status, 1)
      ok(prefixNoEq.err.includes('tests a prefix flag without a trailing `=`'), prefixNoEq.err)

      const exactWithEq = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          "    } else if (arg.startsWith('--tsconfig=')) {",
          "    } else if (arg === '--tsconfig=') {",
        )
      })
      strictEqual(exactWithEq.status, 1)
      ok(exactWithEq.err.includes('tests an exact flag ending in `=`'), exactWithEq.err)

      const untrackedPush = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          "    if (arg === '--') {\n      files.push(...argv.slice(i + 1))\n      break",
          "    if (arg === '--') {\n      const copy: string[] = []\n      copy.push(...argv.slice(i + 1))\n      if (copy.includes('--hidden')) check = true\n      files.push(...argv.slice(i + 1))\n      break",
        )
      })
      strictEqual(untrackedPush.status, 1)
      ok(untrackedPush.err.includes('reads pushed arguments `copy` in a way this check cannot'), untrackedPush.err)

      const switchBreakAfterBlock = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          "    } else if (arg === '--check') {\n      check = true\n    } else if (arg === '--strict') {\n      strict = true\n    } else if (arg === '--json') {\n      json = true\n    } else if (arg === '--compose') {\n      compose = true\n    } else if (arg === '--closed') {\n      closed = true\n    } else if (arg === '--unused') {\n      unused = true\n    } else if (arg.startsWith('--')) {\n      err(`Unknown option: ${arg}\\n`)\n      return 1\n    } else {\n      files.push(arg)\n    }",
          "    } else {\n      switch (arg) {\n        case '--check':\n          check = true\n          break\n        case '--strict':\n          strict = true\n          break\n        case '--json':\n          json = true\n          break\n        case '--compose':\n          compose = true\n          break\n        case '--closed':\n          closed = true\n          break\n        case '--unused':\n          unused = true\n          break\n        case '--blocked': {\n          err('Blocked\\n')\n          return 1\n        }\n        break\n        default:\n          if (arg.startsWith('--')) {\n            err(`Unknown option: ${arg}\\n`)\n            return 1\n          }\n          files.push(arg)\n      }\n    }",
        )
      })
      strictEqual(switchBreakAfterBlock.status, 0, switchBreakAfterBlock.err)

      const unionPickMiss = withFixture((dir) => {
        editFile(
          join(dir, 'docs', 'api.md'),
          WAIT_FOR_DOC,
          "```ts\ntype WaitForOptions = Pick<{ timeout?: number; clock?: unknown; signal?: AbortSignal } | { clock?: unknown; signal?: AbortSignal }, 'timeout' | 'clock' | 'signal'>\n```",
        )
      })
      strictEqual(unionPickMiss.status, 1)
      ok(unionPickMiss.err.includes('part(s) whose members cannot be read on the page'), unionPickMiss.err)

      const unionInIntersectionPick = withFixture((dir) => {
        editFile(
          join(dir, 'docs', 'api.md'),
          WAIT_FOR_DOC,
          "```ts\ntype WaitForOptions = Pick<({ timeout?: number; clock?: unknown } | { clock?: unknown }) & { signal?: AbortSignal }, 'timeout' | 'clock' | 'signal'>\n```",
        )
      })
      strictEqual(unionInIntersectionPick.status, 1)
      ok(
        unionInIntersectionPick.err.includes('part(s) whose members cannot be read on the page'),
        unionInIntersectionPick.err,
      )

      const moduleSinkPush = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          'export function runGraphCli(',
          'const sink: string[] = []\nexport function runGraphCli(',
        )
        editFile(join(dir, 'src', 'graph.ts'), '      files.push(arg)', '      sink.push(arg)\n      files.push(arg)')
      })
      strictEqual(moduleSinkPush.status, 1)
      ok(
        moduleSinkPush.err.includes('pushed arguments target `sink` is not declared as a local `const sink = []`'),
        moduleSinkPush.err,
      )

      const mixedExitingIf = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          "    } else if (arg === '--unused') {\n      unused = true\n    } else if (arg.startsWith('--')) {\n      err(`Unknown option: ${arg}\\n`)\n      return 1\n    } else {\n      files.push(arg)\n    }",
          "    } else {\n      if (arg === '--unused') {\n        unused = true\n      } else if (arg.startsWith('--')) {\n        err(`Unknown option: ${arg}\\n`)\n        return 1\n      } else {\n        files.push(arg)\n      }\n      if (arg === '--late') {\n        check = true\n      }\n    }",
        )
      })
      strictEqual(mixedExitingIf.status, 1)
      ok(mixedExitingIf.err.includes('is never reached'), mixedExitingIf.err)

      const switchBreakInsideBlock = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          "    } else if (arg === '--check') {\n      check = true\n    } else if (arg === '--strict') {\n      strict = true\n    } else if (arg === '--json') {\n      json = true\n    } else if (arg === '--compose') {\n      compose = true\n    } else if (arg === '--closed') {\n      closed = true\n    } else if (arg === '--unused') {\n      unused = true\n    } else if (arg.startsWith('--')) {\n      err(`Unknown option: ${arg}\\n`)\n      return 1\n    } else {\n      files.push(arg)\n    }",
          "    } else {\n      switch (arg) {\n        case '--check':\n          check = true\n          break\n        case '--strict':\n          strict = true\n          break\n        case '--json':\n          json = true\n          break\n        case '--compose':\n          compose = true\n          break\n        case '--closed':\n          closed = true\n          break\n        case '--unused':\n          unused = true\n          break\n        case '--blocked': {\n          err('Blocked\\n')\n          return 1\n          break\n        }\n        default:\n          if (arg.startsWith('--')) {\n            err(`Unknown option: ${arg}\\n`)\n            return 1\n          }\n          files.push(arg)\n      }\n    }",
        )
      })
      strictEqual(switchBreakInsideBlock.status, 0, switchBreakInsideBlock.err)

      const nonArgNonExitingBranch = withFixture((dir) => {
        editFile(
          join(dir, 'src', 'graph.ts'),
          "    } else if (arg === '--unused') {\n      unused = true\n    } else if (arg.startsWith('--')) {\n      err(`Unknown option: ${arg}\\n`)\n      return 1\n    } else {\n      files.push(arg)\n    }",
          "    } else {\n      if (check) {\n        strict = true\n      } else if (arg.startsWith('--')) {\n        err(`Unknown option: ${arg}\\n`)\n        return 1\n      } else {\n        files.push(arg)\n      }\n      if (arg === '--unused') {\n        unused = true\n      }\n    }",
        )
      })
      strictEqual(nonArgNonExitingBranch.status, 0, nonArgNonExitingBranch.err)
    },
  ],
])
