# Owned execution for apack-state and Effect TS

Request for comments, December 4, 2026

[Download the Word version](owned-execution.docx)

**Decision requested.** Prototype an optional Effect adapter at the existing apack work boundary. Keep async/await as the native authoring model. Publish a shared execution contract only after a native async implementation and the adapter pass the same ownership tests.

### What the two runtimes already own

An apack state has an address, data and a lifetime. A run or ask handler can finish while the state stays active. The kernel routes named messages and commits state changes in steps. Its public scope already offers ask, sleep, outside and work-scoped defer. State-scoped onExit can keep a resource alive beyond a single run.

[apack-state repository](https://github.com/spankyed/apack-state) · [State design](https://github.com/spankyed/apack-state/blob/master/docs/design.md) · [Scope types](https://github.com/spankyed/apack-state/blob/master/src/types.ts) · [Kernel](https://github.com/spankyed/apack-state/blob/master/src/kernel.ts)

An Effect<A, E, R> describes a computation with success value A, expected error E and required services R. Running it creates a fiber. The runtime controls the fiber’s suspension, interruption and completion. Its interpreter keeps track of what to do after success or failure. A generator is one way to author the description.

[Effect repository](https://github.com/Effect-TS/effect) · [Effect API](https://github.com/Effect-TS/effect/blob/main/packages/effect/src/Effect.ts) · [Interpreter primitives](https://github.com/Effect-TS/effect/blob/main/packages/effect/src/internal/core.ts) · [Running Effects, v4](https://effect.website/docs/v4/getting-started/running-effects)

### Why the recommendation changed

The first review considered sharing an instruction set so both runtimes could resume a computation one operation at a time. That would require apack authors to express each suspension in a form an interpreter can see. The immediate integration needs much less. A state needs to know who owns a computation, how it ended, how to interrupt it and when it has released its resources. An ordinary async function and an Effect fiber can both answer those questions.

**Evidence status.** The earlier discussion was a source review. This RFC checks its API assumptions against apack-state master and Effect main (v4). The adapter and protocol sketches are uncompiled design examples. Runtime behavior, overhead and version compatibility remain to be measured.

## 1. The immediate Effect adapter

Use an existing async run or answers handler as the integration point. Supply the Effect’s services at the application boundary so the program passed to runPromiseExit has no outstanding requirements. Keep the Effect import in the integration module. A core-only apack application should build and run without installing Effect.

### Existing APIs in an untested application example

```ts
import { Effect, Exit } from "effect"

// Inside a state's definition. loadUser returns a provided
// Effect<User, LookupError, never>. Both helpers are app code.
run: async (scope) => {
  const id = scope.data.userId
  const exit = await scope.outside(signal =>
    Effect.runPromiseExit(loadUser(id), { signal })
  )
  if (Exit.isSuccess(exit)) {
    return { data: { user: exit.value } }
  }
  return handleLookupCause(exit.cause)
}
```

The callback receives a signal tied to this work. It also aborts when the handler finishes normally, which matters for a pending operation the handler started and left behind. The public scope.signal tracks the wider owner and can stay live after normal return. Let apack’s Cancelled propagate when outside loses its owner. In that case the handler can leave the await without receiving an Effect exit.

[Signal and outside contract](https://github.com/spankyed/apack-state/blob/master/src/types.ts#L359-L370) · [Outside implementation](https://github.com/spankyed/apack-state/blob/master/src/kernel.ts#L1434-L1499) · [Effect run options](https://github.com/Effect-TS/effect/blob/main/packages/effect/src/Effect.ts#L9372-L9386) · [runPromiseExit](https://github.com/Effect-TS/effect/blob/main/packages/effect/src/Effect.ts#L9690-L9693)

handleLookupCause is where the application maps a declared lookup failure to state data, routes a defect to its failure path, or suppresses an obsolete update. Retain the complete Effect cause for diagnostics. A root fiber can also be interrupted while its apack owner remains live, so a failed Effect exit alone cannot identify an owner cancellation.

### What the first adapter can promise

This bridge can run a provided Effect and forward the work signal. A cancelled outer wait is insufficient evidence that the fiber’s finalizers have finished. For the later close guarantee, retain the underlying runPromiseExit promise at launch, supervise it independently of the apack wait, and observe its exit even after the wait has been cancelled.

## 2. Proposed protocol and native authoring API

Work describes a repeatable computation. Execution identifies one start. The owner is the state work instance or parent execution that admits that start and tracks it through close. R is the concrete set of capabilities supplied by the host, which can include a clock and typed apack operations. The shared types have no dependency on Effect.

```ts
type Work<A, E, R> =
  (ctx: WorkContext<R>) => Promise<WorkExit<A, E>>

interface WorkContext<R> {
  readonly signal: AbortSignal
  readonly env: R
  defer(release: () => void | Promise<void>): void
  fork<A, E>(child: Work<A, E, R>): Execution<A, E>
}

interface Execution<A, E> {
  readonly signal: AbortSignal
  readonly result: Promise<WorkExit<A, E>>
  readonly closed: Promise<void>
  interrupt(reason?: unknown): void
}
```

### Calling reusable work from an apack state

```ts
const loadUser = (id: string): Work<User, Missing, Users> =>
  async ({ env, signal }) => {
    const user = await env.lookup(id, signal)
    return user === undefined
      ? { kind: "failure", error: { kind: "missing", id } }
      : { kind: "success", value: user }
  }

run: async (scope) => {
  const exit = await scope.run(loadUser(scope.data.userId))
  return applyLookupExit(exit)
}
```

scope.run is proposed sugar for starting an owned child, observing its exit and waiting for close. Users and Missing are application types. applyLookupExit translates the result into an apack handler return value. Constructing loadUser(id) performs no lookup. Starting the same value twice creates two separately interruptible executions.

The host binds env at start. fork inherits those capabilities and creates a distinct work-scoped signal. A host clock or scheduler can control mediated waits. Neither needs to appear in the minimum portable handle.

## 3. Typed exits and structured close

```ts
type WorkExit<A, E> =
  | { kind: "success"; value: A }
  | { kind: "failure"; error: E }
  | { kind: "defect"; cause: unknown }
  | { kind: "interrupted"; reason: unknown }
  | { kind: "composite"; cause: unknown }
```

A Promise has no typed rejection parameter. Work returns an expected failure explicitly. The host catches an unexpected throw or rejection as a defect. Only a recognized owner cancellation or runtime interruption counts as interrupted. Never infer interruption from an arbitrary exception’s name.

The proposed Effect mapping uses success and the three single-reason cases above. Preserve the original Cause alongside the projection in adapter diagnostics, including annotations. A cause with multiple reasons, or one the adapter cannot classify, uses composite and carries the original cause intact. Only a declared, retryable failure is eligible for an automatic retry.

[Effect Exit](https://github.com/Effect-TS/effect/blob/main/packages/effect/src/Exit.ts) · [Effect Cause and reasons](https://github.com/Effect-TS/effect/blob/main/packages/effect/src/Cause.ts)

### Proposed lifecycle rules

**Start.** Register the child with its owner before invoking user code. If closure already began, return an interrupted, closed handle without starting the body. A child failure is visible through its result. Joining code decides whether it fails the parent.

**Decide the result once.** The first completion or interruption accepted by the host fixes the exit. Repeated interrupts are harmless. Close admission to new children and revoke writes immediately. A late result can be observed for diagnostics but cannot mutate state. On normal completion, cancel outstanding owned operations and children too.

**Drain.** A parent waits for admitted children to close before releasing resources they borrow. Invoke registered work finalizers once in reverse registration order and await them. Report each cleanup defect and continue draining. Result and closed are non-rejecting observations. A cleanup failure leaves the chosen result intact.

**Finish.** Resolve closed after the admitted body, supervised children and registered cleanup have settled. An abort-ignoring body can leave it pending. Detaching a raw promise or starting a daemon escapes this accounting. An ordinary state transition proceeds with authority revoked and can continue while drain is pending.

Track acquisition before it can race with close. If a resource arrives during drain, release it before closing. The native apack outside acquisition options already address late resources. Existing apack defer invokes releases synchronously and observes asynchronous failures. Awaited close is an additional protocol guarantee.

[Acquisition options](https://github.com/spankyed/apack-state/blob/master/src/types.ts#L332-L354) · [Cleanup guarantees](https://github.com/spankyed/apack-state/blob/master/docs/guarantees.md)

## 4. Transactions and deterministic scheduling

### A state can leave between a successful read and its delivery

Consider a profile state loading user A. Its entry step commits “loading.” The Effect reads a profile. Before apack delivers the result, navigation replaces the state with another instance loading user B. The same state name can now refer to a different owner.

**On delivery,** the kernel checks the original work instance. If it still has authority, its handler return can enter apack’s normal result step. A data update and any managed outgoing messages staged in that step follow the kernel’s commit and rollback rules. Use the existing return or event path. A fiber callback must never publish a state snapshot directly.

**If navigation wins,** the old result is discarded. Closing the old execution can release a connection, but it cannot undo a committed step or recall an HTTP request. A retry of an externally visible write needs an application idempotency key or compensation. No transaction spans the await.

**If the result step fails,** apack owns rollback of that step. If the outer transaction loses its commit, the kernel suppresses outgoing delivery and stops the system. The adapter must leave that path intact. A successful execution exit by itself says nothing about whether its resulting state change committed.

[Atomicity and delivery](https://github.com/spankyed/apack-state/blob/master/docs/guarantees.md#atomicity-and-delivery)

### What an ordering test can establish

apack’s testing entry point exposes a controlled clock and scheduled lanes. Tests can order a timer, a delivered external result and a state exit, then compare committed snapshots, messages and step logs. In this example, replay both “leave first” and “deliver first” using a controlled completion. Verify the owner again at the point of publication.

[Scheduling and replay entry point](https://github.com/spankyed/apack-state/blob/master/src/testing.ts)

JavaScript resumes an async function via the promise job queue. A raw await, real timer or network arrival introduces ordering outside those lanes. Effect also schedules its own fibers. A run option can supply a scheduler, but passing the apack signal does not connect either its clock or its scheduler. The first adapter treats the Effect as one external operation.

For code that needs reproducible races, inject the awaited services and route completions through the controlled host. Limit exhaustive claims to the modeled lanes and inputs. Instruction-level preemption, every possible promise interleaving and deterministic replay of live I/O would each require stronger controls.

## 5. Implementation sequence and release gates

**1. Prove the bridge.** Pin the apack revision and Effect v4 release in a small fixture. Exercise a real run and an answers handler with the outside callback signal. Test normal completion, owner loss, typed failures and finalizer delay. Keep the helper optional and use the native Effect Exit at this stage. Gate release on that fixture and a core-only import test.

**2. Implement the host privately.** Build an execution record around existing work-scope creation. Capture owner identity, result arbitration, child admission and drain completion. Preserve today’s ordering of existing defer and onExit callbacks. Track protocol-owned cleanup separately where required. Gate on the existing kernel suite plus lifecycle race tests through state transitions.

**3. Put both backends through one contract.** Expose a native Work runner and an Effect-backed runner to the same harness. Attach the Effect root completion to the execution record before returning the handle. Use scoped Effect resources and supervised fibers. Publish the minimum shared types once both runners satisfy the contract and their measured start/close overhead is acceptable for small state handlers.

**4. Extend only where the host can enforce ownership.** Offer typed apack capabilities to Effect code. Preserve Net inference for targets, arguments, answers and refusals. An askOutcome operation can retain the full apack outcome. An askOrFail convenience can lift declared refusals into E. Keep infrastructure failures distinguishable.

Today the kernel binds an ask to the enclosing work signal. Interrupting one Effect child can abandon its wait while the apack ask continues. Add a per-operation cancellation capability, or a kernel-backed child work scope, before promising that an interrupted child cancels its ask. Prove this with a sibling whose concurrent ask still completes.

[Kernel ask dispatch and work signal](https://github.com/spankyed/apack-state/blob/master/src/kernel.ts#L1407-L1426)

### Non-goals

The proposal excludes a shared bytecode, generator requirement, replacement fiber interpreter, port of Effect’s services and streams, and migration of existing states. It also excludes implicit detached children and cross-await transactions. A future upstream Effect implementation could target the tested handle directly. That decision belongs to Effect’s maintainers and is independent of the adapter.

## 6. Conformance tests and open decisions

Run the following cases against native and Effect-backed executions. For apack-specific behavior, drive a real system through state entry, message delivery and exit. Use controlled promises to hold a race open. These are acceptance criteria; results are pending.

**Creation and types.** Construct once, start twice, count two independent bodies. Start against a closing owner and count zero. Compile fixtures that infer A, E and Net refusals, reject a wrong ask argument and reject an Effect with an unprovided service.

**Exit fidelity.** Return a value, return a declared error, throw a defect and interrupt a waiting body. Assert distinct exit kinds. For Effect, combine interruption and a finalizer defect and recover both reasons from the retained cause or late diagnostic.

**Cancellation races.** Run finish-first and interrupt-first schedules. Assert a single stable result, idempotent interruption and zero stale writes. Repeat with state exit, asker withdrawal and system stop. Return normally with a pending wait and verify the callback signal aborts while the state remains live.

**Close and ownership.** Hold a child finalizer on a latch. Observe the parent result, verify closed is pending, then release the latch. Verify child-before-parent release, LIFO finalizers and exactly-once cleanup after a throw. Race acquisition with close. Track release of a late resource. Hold a noncooperative body open and verify closed stays pending.

**Transactions and scheduling.** Deliver an obsolete result after state re-entry. Assert no snapshot change or managed send. Force rollback of a result step and check the prior committed step survives. Replay both clock-controlled delivery orders. Mark uncontrolled external I/O outside the replay claim.

**Adapter isolation.** Interrupt only one sibling’s in-flight ask and verify cancellation reaches its handler while the other sibling answers. Require this for the per-fiber extension. Separately, build and run an existing apack-only application without Effect.

### Questions for maintainers

Should closed eventually expose a structured cleanup report? Start with Promise<void> and a host defect reporter. Revisit if callers need to decide whether to reuse a resource after cleanup failure.

Should a state wait for drain before entering its successor? Keep ordinary transition timing and model an explicit closing state when exclusive ownership must transfer. Test that handoff with a delayed finalizer.

Which capabilities merit a public shared package? Keep the contract private until both runners pass. Decide whether clocks, cancellation of individual asks and cross-runtime causes need common types based on those fixtures.
