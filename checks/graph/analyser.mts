// `analyseGraphs` and `runGraphCli` as the graph check calls them: each reading done on a thread of its own, waited for
// as a call is, and bounded by the work it does rather than by a time. A reading that spends `CPU_CEILING_MS` of CPU
// without coming to an end is one that does not end, and one that does no work at all for `IDLE_MS` is one stopped on
// something that does not come: either fails the case it was read in, saying what was being read and,
// for the first, where on the thread the reading was. The thread is then stopped and the next reading starts another,
// so the cases after it run.
//
// The thread loads `graph/index.ts` itself, as Node strips its types, so what it runs is the analyser and nothing the
// check runner put in front of it, with the TypeScript a check reads with (`typescript.mjs`).
import './typescript.mjs'
import {
  isMainThread,
  MessageChannel,
  type MessagePort,
  parentPort,
  receiveMessageOnPort,
  Worker,
  workerData,
} from 'node:worker_threads'
import type { GraphFinding, GraphOptions, StateGraph } from '../../graph/index.ts'

type Request =
  | { readonly kind: 'analyse'; readonly files: readonly string[]; readonly options?: Omit<GraphOptions, 'onSkipped'> }
  | { readonly kind: 'cli'; readonly argv: readonly string[] }
  // A reading that goes round without end, and one that waits on what never comes: what the bounds are held to.
  | { readonly kind: 'spin' }
  | { readonly kind: 'block' }
type Reply =
  | {
      readonly kind: 'analysed'
      readonly graphs: ReadonlyArray<readonly [string, readonly StateGraph[]]>
      readonly skipped: readonly GraphFinding[]
    }
  | { readonly kind: 'ran'; readonly out: string; readonly err: string; readonly status: number }
  | { readonly kind: 'threw'; readonly message: string; readonly stack?: string; readonly fatal?: true }

/**
 * The most CPU one reading may spend. The slowest reading the check makes spends a small part of it on the slowest
 * runner the suite runs on, so a reading that spends it all is going round without end.
 */
export const CPU_CEILING_MS = 120_000
/** A reading that does no work for this long is waiting on what never comes. */
export const IDLE_MS = 60_000
/** How often the wait looks at the work done. It decides nothing: a reading ends when its answer arrives. */
const LOOK_MS = 250
/**
 * Less CPU than this in a look is none. It is an amount of CPU and not a share of the look: a reading that can run is
 * given slices of a core however many others want one, but on a busy machine they can add up to a small part of the
 * look, while a reading that waits is given nothing, and the threads a process has beside it do next to nothing.
 */
const SOME_WORK_MS = 1

/** The bounds a reading is held to. */
export interface Bounds {
  readonly cpuCeilingMs: number
  readonly idleMs: number
}
const BOUNDS: Bounds = { cpuCeilingMs: CPU_CEILING_MS, idleMs: IDLE_MS }

interface Thread {
  readonly worker: Worker
  readonly answered: Int32Array
  readonly replies: MessagePort
}
let thread: Thread | undefined

const start = (): Thread => {
  const answered = new Int32Array(new SharedArrayBuffer(4))
  const { port1, port2 } = new MessageChannel()
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { analyser: true, answered, replies: port2 },
    transferList: [port2],
  })
  // A thread waiting for its next reading does not keep the process alive.
  worker.unref()
  return { worker, answered, replies: port1 }
}
const stop = (): void => {
  const was = thread
  thread = undefined
  void was?.worker.terminate()
  was?.replies.close()
}
const cpuMs = (used: NodeJS.CpuUsage): number => (used.user + used.system) / 1000
/** The CPU spent by the process's threads but this one, which only waits: the work the reading does. */
const workDone = (): number => cpuMs(process.cpuUsage()) - cpuMs(process.threadCpuUsage())
/** Where the reading thread is, from the report Node makes of each thread; only asked of one that is running. */
const whereItIs = (threadId: number): string => {
  const report = process.report.getReport() as {
    workers?: Array<{ header?: { threadId?: number }; javascriptStack?: { stack?: string[] } }>
  }
  const match =
    report.workers?.find((one) => one.header?.threadId === threadId) ??
    report.workers?.find((one) => one.javascriptStack?.stack?.length)
  const stack = match?.javascriptStack?.stack ?? []
  return stack.length ? `\n  it was at:\n    ${stack.slice(0, 12).join('\n    ')}` : ''
}

const rethrow = (reply: Extract<Reply, { kind: 'threw' }>): never => {
  const error = new Error(reply.message)
  if (reply.stack) error.stack = reply.stack
  throw error
}

/** One reading, waited for on this thread, as `what` says it. */
const read = (what: string, request: Request, bounds = BOUNDS): Reply => {
  thread ??= start()
  const { worker, answered, replies } = thread
  Atomics.store(answered, 0, 0)
  worker.postMessage(request)
  const began = workDone()
  let looked = began
  let lastWorked = Date.now()
  for (;;) {
    Atomics.wait(answered, 0, 0, LOOK_MS)
    if (Atomics.load(answered, 0) === 1) {
      const reply = receiveMessageOnPort(replies)!.message as Reply
      if (reply.kind === 'threw' && reply.fatal) stop()
      return reply
    }
    const now = workDone()
    if (now - began > bounds.cpuCeilingMs) {
      const at = whereItIs(worker.threadId)
      stop()
      throw new Error(`reading ${what} spent ${Math.round((now - began) / 1000)}s of CPU without coming to an end${at}`)
    }
    if (now - looked >= SOME_WORK_MS) lastWorked = Date.now()
    else if (Date.now() - lastWorked > bounds.idleMs) {
      stop()
      throw new Error(
        `reading ${what} did no work for ${Math.round(bounds.idleMs / 1000)}s: it is waiting on what never comes`,
      )
    }
    looked = now
  }
}

/** A reading that does not end, held to `bounds`: what fails it, said as it fails a case. */
export const readWithoutEnd = (kind: 'spin' | 'block', bounds: Bounds): Reply =>
  read(`one that ${kind === 'spin' ? 'goes round' : 'waits'} without end`, { kind }, bounds)

/** `analyseGraphs`, read on the thread. */
export const analyseGraphs = (
  files: readonly string[],
  options?: GraphOptions,
): ReadonlyMap<string, readonly StateGraph[]> => {
  const { onSkipped, ...rest } = options ?? {}
  const reply = read(files.join(', '), { kind: 'analyse', files, ...(options ? { options: rest } : {}) })
  if (reply.kind === 'threw') rethrow(reply)
  if (reply.kind !== 'analysed') throw new Error(`analyseGraphs was answered ${reply.kind}`)
  if (onSkipped) for (const entry of reply.skipped) onSkipped(entry)
  return new Map(reply.graphs)
}

/** `runGraphCli`, run on the thread: what it printed to each, and the code it ended with. */
export const runGraphCli = (argv: readonly string[]): { out: string; err: string; status: number } => {
  const reply = read(`the CLI given ${argv.join(' ') || 'nothing'}`, { kind: 'cli', argv })
  if (reply.kind === 'threw') rethrow(reply)
  if (reply.kind !== 'ran') throw new Error(`runGraphCli was answered ${reply.kind}`)
  return { out: reply.out, err: reply.err, status: reply.status }
}

const failReply = (error: unknown, fatal?: true): Reply => ({
  kind: 'threw',
  message: error instanceof Error ? error.message : String(error),
  ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
  ...(fatal ? { fatal } : {}),
})
const sendReply = (replies: MessagePort, answered: Int32Array, reply: Reply): void => {
  replies.postMessage(reply)
  Atomics.store(answered, 0, 1)
  Atomics.notify(answered, 0)
}

if (!isMainThread && (workerData as { analyser?: boolean } | undefined)?.analyser) {
  const { answered, replies } = workerData as { answered: Int32Array; replies: MessagePort }
  let graph: typeof import('../../graph/index.ts')
  try {
    graph = await import('../../graph/index.ts')
  } catch (error) {
    sendReply(replies, answered, failReply(error, true))
    throw error
  }
  parentPort!.on('message', (request: Request) => {
    let reply: Reply
    try {
      switch (request.kind) {
        case 'analyse': {
          const skipped: GraphFinding[] = []
          const graphs = [
            ...graph.analyseGraphs(request.files, {
              ...request.options,
              onSkipped: (entry) => skipped.push(entry),
            }),
          ]
          reply = { kind: 'analysed', graphs, skipped }
          break
        }
        case 'cli': {
          let out = ''
          let err = ''
          const status = graph.runGraphCli(request.argv, {
            out: (text) => {
              out += text
            },
            err: (text) => {
              err += text
            },
          })
          reply = { kind: 'ran', out, err, status }
          break
        }
        case 'spin':
          for (;;) {
            /* without end */
          }
        case 'block':
          for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
      }
    } catch (error) {
      reply = failReply(error)
    }
    sendReply(replies, answered, reply)
  })
}
