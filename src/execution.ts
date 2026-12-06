// Private owned-execution engine (RFC Stage 2): structured close (`closed: Promise<void>`), child-before-parent
// teardown, per-branch scoped cancellation (`fork`), and LIFO async finalizer tracking without pulling external
// runtimes into core. Used by `src/kernel.ts` to track work lifetimes and power `sys.drain(handle)`.

/** @internal Structured exit classification for an owned execution. */
export type OwnedExit<A = unknown> =
  | { readonly kind: 'success'; readonly value: A }
  | { readonly kind: 'defect'; readonly cause: unknown }
  | { readonly kind: 'interrupted'; readonly reason: unknown }

/** @internal Child-capable execution context handed to an owned execution body. */
export interface OwnedContext {
  readonly signal: AbortSignal
  /** Registers a LIFO finalizer awaited before `closed` resolves; returns a disarm callback. */
  defer(release: () => void | PromiseLike<void>): () => void
  /** Starts an admitted child execution whose cancellation does not abort siblings. */
  fork<A>(body: (ctx: OwnedContext) => A | PromiseLike<A>): OwnedExecution<A>
}

/** @internal Handle to one started owned execution with single-decision `result` and structured `closed` drain. */
export interface OwnedExecution<A = unknown> {
  readonly signal: AbortSignal
  readonly result: Promise<OwnedExit<A>>
  readonly closed: Promise<void>
  interrupt(reason?: unknown): void
}

const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
  typeof value === 'object' && value !== null && typeof (value as PromiseLike<unknown>).then === 'function'

/**
 * Starts a private owned execution bound to `parentSignal`, tracking admitted children, LIFO async finalizers,
 * single-decision exit arbitration, and non-rejecting `closed` drain completion.
 *
 * @internal
 */
export const startOwnedExecution = <A>(
  body: (ctx: OwnedContext) => A | PromiseLike<A>,
  options: {
    readonly parentSignal?: AbortSignal
    readonly onDefect?: (error: unknown) => void
  } = {},
): OwnedExecution<A> => {
  const { parentSignal, onDefect } = options
  const own = new AbortController()
  const signal = parentSignal ? AbortSignal.any([parentSignal, own.signal]) : own.signal
  const children = new Set<OwnedExecution<unknown>>()
  const finalizers: Array<{ readonly release: () => void | PromiseLike<void> }> = []
  let closing = false
  let closedDone = false
  let decided = false

  let resolveResult!: (exit: OwnedExit<A>) => void
  const result = new Promise<OwnedExit<A>>((resolve) => {
    resolveResult = resolve
  })
  let resolveClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })

  const runFinalizer = async (fn: () => void | PromiseLike<void>): Promise<void> => {
    try {
      await fn()
    } catch (error) {
      onDefect?.(error)
    }
  }

  const decide = (exit: OwnedExit<A>): void => {
    if (decided) return
    decided = true
    resolveResult(exit)
  }

  const interrupt = (reason?: unknown): void => {
    if (closing) return
    own.abort(reason)
    decide({ kind: 'interrupted', reason: reason ?? signal.reason })
  }

  // If already aborted before launch, return an immediately interrupted and closed handle without running `body`.
  if (signal.aborted) {
    closing = true
    closedDone = true
    decided = true
    resolveResult({ kind: 'interrupted', reason: signal.reason })
    resolveClosed()
    return { signal, result, closed, interrupt }
  }

  const onParentAbort = (): void => {
    interrupt(parentSignal!.reason)
  }
  parentSignal?.addEventListener('abort', onParentAbort)

  const ctx: OwnedContext = {
    signal,
    defer: (release) => {
      if (closedDone) {
        void runFinalizer(release)
        return () => {}
      }
      const entry = { release }
      finalizers.push(entry)
      return () => {
        const idx = finalizers.indexOf(entry)
        if (idx >= 0) finalizers.splice(idx, 1)
      }
    },
    fork: <B>(childBody: (childCtx: OwnedContext) => B | PromiseLike<B>): OwnedExecution<B> => {
      if (closing) {
        const aborted = new AbortController()
        aborted.abort(signal.reason)
        return startOwnedExecution(childBody, { parentSignal: aborted.signal })
      }
      const child = startOwnedExecution(childBody, { parentSignal: signal, onDefect })
      children.add(child as OwnedExecution<unknown>)
      void child.closed.then(() => {
        children.delete(child as OwnedExecution<unknown>)
      })
      return child
    },
  }

  const finishBody = (exit: OwnedExit<A>): void => {
    parentSignal?.removeEventListener('abort', onParentAbort)
    closing = true
    decide(exit)
    void (async () => {
      const admitted = [...children]
      for (const child of admitted) child.interrupt()
      await Promise.all(admitted.map((child) => child.closed))
      while (finalizers.length > 0) await runFinalizer(finalizers.pop()!.release)
      closedDone = true
      resolveClosed()
    })()
  }

  try {
    const made = body(ctx)
    if (isPromiseLike(made)) {
      Promise.resolve(made).then(
        (value) => finishBody({ kind: 'success', value }),
        (cause) => finishBody({ kind: 'defect', cause }),
      )
    } else {
      finishBody({ kind: 'success', value: made })
    }
  } catch (cause) {
    finishBody({ kind: 'defect', cause })
  }

  return { signal, result, closed, interrupt }
}
