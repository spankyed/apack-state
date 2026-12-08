// The runtime: a system, which is the host on the store, the clock and the transport it is given, with the states
// it runs reached by a handle that carries what they take and what they show. It adds nothing a step could tell:
// what it does beyond the host is name things, peers, ports and handles, and hand each to the host's ports.
import type { AnyEvent, Data, Kernel, Limits, Outcome, StepLog, Unit } from '../contract/index.ts'
import type { AskEnded, Asks, AskShape, DataAt, InFlight, Net, Paths, Read, Shape, State } from '../door/index.ts'
import { host, type Clock, type Store, type Tie } from '../host/index.ts'

export type { Clock, Store, Tie }

// ---- A handle ----

declare const HANDLE: unique symbol

/** A running state, by its address, carrying its shape, the events it takes and the asks it answers. */
export interface Handle<S extends Shape = Shape, E extends AnyEvent = never, A extends Asks = Asks> {
  readonly ref: string
  readonly [HANDLE]?: { readonly shape: S; readonly takes: (event: E) => void; readonly asks: A }
}

declare const OWNED: unique symbol

/** The address of a state another started, as `address` makes it. */
export type ChildAddress = string & { readonly [OWNED]: true }

/**
 * The handle of a state another started. It is read, sent to and asked as any handle is, and it is its starter's to
 * stop, by a change to what its starter holds: a system's `stop` does not take it.
 */
export type Owned<S extends Shape = Shape, E extends AnyEvent = never, A extends Asks = Asks> = Handle<S, E, A> & {
  readonly [OWNED]: true
}

/**
 * What a reader is shown of a state: where it is, the fields of the states on the way there, frozen through, so
 * nothing of them is written at any depth, and what the calls, reads and timers its shape names have in flight.
 */
export type Shown<S> = ([Paths<S>] extends [never]
  ? { readonly at: ''; readonly data: Read<DataAt<S, ''>> }
  : { [P in Paths<S>]: { readonly at: P; readonly data: Read<DataAt<S, P>> } }[Paths<S>]) &
  InFlight<S>

/**
 * What a state must be given to be started: nothing, where its shape marks no field as given, and otherwise every
 * field it marks, an optional one included.
 */
export type Giving<S> = S extends { readonly given: infer G } ? [given: Required<G> | Read<Required<G>>] : []

/** How an ask of `Q` ends. */
export type Ended<Q extends AskShape> = AskEnded<Q>

/** An ask under way, and a promise of how it ends: awaited, it is what `outcome` is. */
export interface Asking<Q extends AskShape = AskShape> extends Promise<Ended<Q>> {
  /** How it ends. It always ends: with an answer, or with why there is none. */
  readonly outcome: Promise<Ended<Q>>
  /** Whoever asked has gone: the ask is given up, and nothing is sent for it. */
  readonly gone: () => void
}

// ---- What joins two systems ----

/** How something sent from another system came to be sent. */
export interface Sending {
  /** The step of that system that caused it. */
  readonly origin?: Tie
}

/** How an ask came to be sent, and what it is delivered as. */
export interface Delivering extends Sending {
  /**
   * What it was delivered as, which the system's `deliver` is handed: the step the ask begins, and each step the
   * settling of its work begins, are run inside it.
   */
  readonly delivery?: unknown
}

/**
 * One system as another reaches it: it is told, asked, and asked to follow a view. A system gives its own as
 * `port`, and is given another's with `attach`. What goes between two of them is a transport's to carry.
 */
export interface Port {
  readonly tell: (to: string, event: AnyEvent, how?: Sending) => void
  /** Asks, and gives a way to say the asker has gone. `done` is called once. */
  readonly ask: (
    to: string,
    name: string,
    args: unknown,
    progress: (updates: readonly unknown[]) => void,
    done: (outcome: Outcome) => void,
    how?: Delivering,
  ) => () => void
  /** Follows a view, and gives a way to stop. */
  readonly follow: (feature: string, view: string, args: unknown, rows: (rows: unknown) => void) => () => void
}

/** Serves the views states follow: hands `rows` the rows each time it has them, and gives a way to stop. */
export type ViewHost = (feature: string, view: string, args: unknown, rows: (rows: unknown) => void) => () => void

/**
 * A peer: something that is told and never answers. As a function it is given the step that told it, and is called
 * unbound, as every function a program gives is; as a port, the name it was told by and that step, as `origin`, so a
 * full `Port` is a peer too. A port is an object, and its `tell` is called as its method, as `attach` calls a port's.
 */
export type Peer<E extends AnyEvent = AnyEvent> =
  | ((this: void, event: E, tie: Tie) => void)
  | { readonly tell: (to: string, event: E, how?: Sending) => void }

/**
 * The names a system held to `N` gives its peers: those `N` declares, none where it declares no peers, or any where
 * it is held to no net.
 */
export type PeerName<N extends Net> = [N] extends [never] ? string : keyof N['peers'] & string

/** What a peer of that name is told, each event as `Read` types it: any event where the system is held to no net. */
export type PeerEvent<N extends Net, K extends string> = [N] extends [never]
  ? AnyEvent
  : K extends keyof N['peers']
    ? NonNullable<N['peers']>[K]['events'] extends infer E
      ? E extends AnyEvent
        ? Read<E>
        : never
      : never
    : never

export interface Defect {
  readonly message: string
  readonly ref?: string
  readonly error?: unknown
}

export interface Options {
  /** What this system is called where its steps tie to another's. */
  readonly name?: string
  /** The store its steps commit to. One that says how far it is durable holds each step back until it is. */
  readonly store?: Store
  /** Without a store: runs a handler as one unit, kept when it returns and undone when it throws. */
  readonly transact?: Unit
  readonly clock: Clock
  /**
   * Runs a step inside what an ask was delivered as, by calling `run` there: each step an ask given a delivery
   * begins, and each step the settling of its work begins. What a handler reads of its delivery, a client say, is
   * then the ask's as it prepares and as its work is done.
   */
  readonly deliver?: <T>(this: void, delivery: unknown, run: () => T) => T
  /**
   * Runs something once, at the next frame: `windowFrame(...)` in a window. With it, what each piece of work reports
   * within a frame is one input, so a state, or whoever asked, takes it in one step. Without it, each update is one.
   */
  readonly frame?: (this: void, run: () => void) => void
  /** Serves what its states follow. Without it, a view is followed through a system it is attached to. */
  readonly views?: ViewHost
  readonly onDefect?: (defect: Defect) => void
  /** Each step's log, and the step of another system that caused it where one did. It carries no payload. */
  readonly log?: (step: StepLog, from: Tie | undefined) => void
  readonly trace?: (about: string, line: string) => void
  /** A callback this system was given threw. */
  readonly onFault?: (error: unknown, what: string) => void
  readonly limits?: Partial<Limits>
}

/**
 * A running set of states. Held to a net `N`, its peers are the ones `N` declares, each told what `N` says it takes;
 * held to none, a peer is any name told any event. A system held to a net is a system, for whatever takes one.
 */
export interface System<N extends Net = never> {
  /** Starts a state at an address. `owner` is whose it is, which a drain waits by. */
  readonly start: <S extends Shape, E extends AnyEvent, A extends Asks>(
    ref: string,
    state: State<S, E, A>,
    ...given: Giving<S>
  ) => Handle<S, E, A>
  /** As `start`, for an owner a drain names. */
  readonly startFor: <S extends Shape, E extends AnyEvent, A extends Asks>(
    owner: string,
    ref: string,
    state: State<S, E, A>,
    ...given: Giving<S>
  ) => Handle<S, E, A>
  /**
   * The handle of the state at an address, typed by the definition named with it. At an address `address` made, it
   * is a state another started, and the handle is that starter's.
   */
  readonly at: {
    <S extends Shape, E extends AnyEvent, A extends Asks>(ref: ChildAddress, of?: State<S, E, A>): Owned<S, E, A>
    <S extends Shape, E extends AnyEvent, A extends Asks>(ref: string, of?: State<S, E, A>): Handle<S, E, A>
  }
  /**
   * Stops one state an input started, or all of them. It settles, with what was given up, once all is given back. A
   * state another started is not taken: it is its starter's to stop.
   */
  readonly stop: (of?: Handle<Shape, never> & { readonly [OWNED]?: never }) => Promise<readonly string[]>
  /** Stops every state of an owner, and settles once all they had is given back. */
  readonly drain: (owner: string) => Promise<readonly string[]>
  /**
   * Sends a state an event. It settles once the step the event began has left, so what is read then is what that
   * step left or later; or once it is taken where it began no step; or once the system has closed. What is sent may
   * be what was read from a state, as it is.
   */
  readonly send: <E extends AnyEvent>(to: Handle<Shape, E>, event: NoInfer<Read<E>>) => Promise<void>
  /** Asks a state. `how` says what it is delivered as, and the step of another system that caused it. */
  readonly ask: <A extends Asks, Q extends keyof A & string>(
    of: Handle<Shape, never, A>,
    name: Q,
    args: NoInfer<Read<A[Q]['args']>>,
    progress?: (updates: readonly A[Q]['progress'][]) => void,
    how?: Delivering,
  ) => Asking<A[Q]>
  /** What a reader sees: the state as of the last step that left, or nothing where none runs there. */
  readonly read: <S extends Shape>(of: Handle<S, never>) => Shown<S> | undefined
  /** Every running state, as of the last step that left. */
  readonly snapshot: () => Readonly<Record<string, { readonly at: string; readonly data: Data }>>
  /** Told the addresses that changed, each time a step that changed any leaves. It gives a way to stop. */
  readonly subscribe: (changed: (refs: readonly string[]) => void) => () => void
  /** This system, as another reaches it. */
  readonly port: Port
  /**
   * Joins another system: what is told to a name no peer has goes to it, and views are followed through it. What
   * work asks of a peer is asked of the first that is joined. One joined twice is told once, and is parted when
   * each join has been taken back, which each can be once.
   */
  readonly attach: (port: Port) => () => void
  /**
   * Names a peer: one the net declares, told what the net says it takes. A name is one peer's: a second is refused.
   * It gives a way to take the name back.
   */
  peer<K extends PeerName<N>>(name: K, peer: Peer<PeerEvent<N, K>>): () => void
  /** Whether nothing is under way and no step is held back. */
  readonly idle: () => boolean
  /** Settles once nothing is in flight, nothing is held back and nothing outside is still to land. */
  readonly settled: () => Promise<void>
  /** Stops the system: what is durable leaves, the rest is dropped, and everything outside is given back. */
  readonly close: (why?: string) => void
  readonly closed: () => boolean
  /** Told once, with why, when the system stops, or at once where it has. It gives a way to stop being told. */
  readonly onClose: (told: (this: void, why: string) => void) => () => void
}

/**
 * The address of a state another started: `<ref>/<name>`, or `<ref>/<name>/<key>` for one of many, with the key's
 * `%` written `%25` and its `/` written `%2F`, as the contract says a kernel makes it.
 */
export const address = (ref: string, name: string, key?: string): ChildAddress =>
  (key === undefined
    ? `${ref}/${name}`
    : `${ref}/${name}/${key.replaceAll('%', '%25').replaceAll('/', '%2F')}`) as ChildAddress

/** A store for a system given none: each handler that ran is a commit, and is durable as it returns. */
const kept = (unit: Unit): Store => {
  let commit = 0
  return {
    watermark: false,
    unit: (run) => {
      commit += 1
      return unit(run)
    },
    committed: () => commit,
    durable: () => commit,
    watch: () => () => {},
  }
}

/** Makes `system` for a kernel. */
export const runtime =
  (kernel: Kernel) =>
  <N extends Net = never>(options: Options): System<N> => {
    const peers = new Map<string, Peer>()
    /** Each port that is attached, with how many times: it is told once, and parted when each has been taken back. */
    const attached = new Map<Port, number>()
    const defect = (told: Defect): void => options.onDefect?.(told)
    const fault = (error: unknown, what: string): void => {
      try {
        options.onFault?.(error, what)
      } catch {
        // What reports a fault has thrown too, and there is nobody left to tell
      }
    }

    const h = host({
      kernel,
      store: options.store ?? kept(options.transact ?? ((run) => run())),
      clock: options.clock,
      ...(options.deliver === undefined ? {} : { deliver: options.deliver }),
      ...(options.frame === undefined ? {} : { frame: options.frame }),
      ...(options.name === undefined ? {} : { name: options.name }),
      ...(options.limits === undefined ? {} : { limits: options.limits }),
      outside: {
        peer: (name, event, tie) => {
          const peer = peers.get(name)
          if (typeof peer === 'function') return peer(event, tie)
          if (peer !== undefined) return peer.tell(name, event, { origin: tie })
          if (attached.size === 0)
            return defect({ message: `${name} was told ${event.type}, and nothing has that name` })
          for (const port of attached.keys()) port.tell(name, event, { origin: tie })
        },
        ask: (name, ask, args, done, tie, progress) => {
          // A peer that is told never answers, and what answers is a system this one is joined to: the first
          const [port] = attached.keys()
          if (peers.has(name) || port === undefined) {
            done({ ok: false, failure: { kind: 'unavailable', message: `${name} is a peer nothing asks` } })
            return () => {}
          }
          return port.ask(name, ask, args, progress ?? (() => {}), done, { origin: tie })
        },
        view: (feature, view, args, rows) => {
          if (options.views !== undefined) return options.views(feature, view, args, rows)
          const [port] = attached.keys()
          if (port !== undefined) return port.follow(feature, view, args, rows)
          defect({ message: `${feature} ${view} is followed, and nothing serves a view` })
          return () => {}
        },
        defect,
        ...(options.trace === undefined ? {} : { trace: options.trace }),
        ...(options.log === undefined ? {} : { log: options.log }),
        ...(options.onFault === undefined ? {} : { fault: options.onFault }),
      },
    })

    /** An ask, as a caller holds it: its outcome, a way to give it up, and itself to await. */
    const asking = (
      to: string,
      name: string,
      args: unknown,
      progress: ((updates: readonly unknown[]) => void) | undefined,
      how: Delivering | undefined,
    ): Asking<never> => {
      const made = h.ask(to, name, args, {
        ...(progress === undefined ? {} : { progress }),
        ...(how?.origin === undefined ? {} : { caused: how.origin }),
        ...(how?.delivery === undefined ? {} : { delivery: how.delivery }),
      })
      const outcome = made.outcome as Promise<never>
      return Object.assign(
        outcome.then((ended) => ended),
        { outcome, gone: made.gone },
      )
    }

    const begin = (ref: string, state: State<Shape, AnyEvent, Asks>, given: readonly unknown[], owner?: string): void =>
      h.start(ref, state, given[0] as Data | undefined, owner)

    const port: Port = {
      tell: (to, event, how) => h.send(to, event, how?.origin),
      ask: (to, name, args, progress, done, how) => {
        const made = asking(to, name, args, progress, how)
        // `done` is another system's or a transport's: one that throws is a fault, and ends nothing
        void made.outcome.then(done).catch((error: unknown) => fault(error, 'done'))
        return made.gone
      },
      follow: (feature, view, args, rows) => {
        if (options.views !== undefined) return options.views(feature, view, args, rows)
        defect({ message: `${feature} ${view} was asked of a system that serves no view` })
        return () => {}
      },
    }

    return {
      start: (ref, state, ...given) => {
        begin(ref, state as unknown as State<Shape, AnyEvent, Asks>, given)
        return { ref }
      },
      startFor: (owner, ref, state, ...given) => {
        begin(ref, state as unknown as State<Shape, AnyEvent, Asks>, given, owner)
        return { ref }
      },
      at: (ref: string) => ({ ref }) as never,
      stop: (of) => h.stop(of?.ref),
      drain: h.drain,
      send: (to, event) => h.send(to.ref, event),
      ask: (of, name, args, progress, how) =>
        asking(of.ref, name, args, progress as ((updates: readonly unknown[]) => void) | undefined, how),
      read: (of) => h.read(of.ref) as never,
      snapshot: h.snapshot,
      subscribe: h.subscribe,
      port,
      attach: (other) => {
        attached.set(other, (attached.get(other) ?? 0) + 1)
        let parted = false
        return () => {
          if (parted) return
          parted = true
          const left = (attached.get(other) ?? 1) - 1
          if (left > 0) attached.set(other, left)
          else attached.delete(other)
        }
      },
      peer: (name: string, peer: Peer) => {
        if (peers.has(name)) throw new Error(`${name} is a peer already, and a name is one peer's`)
        peers.set(name, peer)
        return () => {
          if (peers.get(name) === peer) peers.delete(name)
        }
      },
      idle: h.idle,
      settled: h.settled,
      close: (why) => h.close(why ?? 'the system was closed'),
      closed: h.closed,
      onClose: h.onClose,
    }
  }
