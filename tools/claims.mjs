// Everything the kernel says of itself that could be false, as data. A claim says one thing, where it comes from, and
// what kinds of evidence it needs by which stage's gate. What a claim has is never written here: it is found in the
// tree, as `// holds: <id>` lines (tools/ledger.mjs). docs/claims.md is this file and the tree, rendered.
//
// A claim that turns out false is not deleted. It is given `withdrawn` with why, so what was once believed stays on
// the record. A `proposed` claim is one nobody has decided to build yet: it needs nothing and gates nothing.

/** The stages the kernel is built in. A gate is every need of its stage and the stages before it. */
export const STAGES = [
  [1, 'The contract and the reference'],
  [2, 'Exemplars and the typed door'],
  [3, 'Models'],
  [4, 'The kernel and the simulated host'],
  [5, 'The runtime'],
  [6, 'apack moves'],
]

/**
 * Each kind of evidence: what it is, and the one directory a mark of that kind may sit in. A kind with a `suite` is run
 * from one module, `index`, which exports as `list` the cases that are run, each with a `name`: a mark of that kind
 * counts only over an entry written in that list or in an array it spreads. A kind with a `project` is compiled, and
 * `project` is its tsconfig.json: a mark of that kind counts only in a file that project names (tools/ledger.mjs).
 */
export const KINDS = {
  conformance: {
    is: 'A case of the suite every kernel is run against, the reference first',
    dir: 'conformance',
    suite: { index: 'conformance/index.ts', list: 'cases' },
  },
  types: { is: 'A program that must not compile, or must', dir: 'type-tests', project: 'type-tests/tsconfig.json' },
  exemplar: {
    is: 'Something apack needs, written the way apack would write it',
    dir: 'exemplars',
    suite: { index: 'exemplars/index.ts', list: 'exemplars' },
  },
  model: {
    is: 'A small system on a model host, run under every order its parts can land in',
    dir: 'models',
    suite: { index: 'models/index.ts', list: 'models' },
  },
  differential: {
    is: 'The host on simulated ports under every order, and the kernel held to the reference on programs drawn from a seed',
    dir: 'checks/differential',
  },
  real: { is: 'The runtime on a real store, clock or transport', dir: 'checks/real' },
}

/** A family is the part of an id before its first dot. */
export const FAMILIES = {
  step: 'A step',
  handler: 'Handlers',
  path: 'Moving',
  data: 'Data and definitions',
  publish: 'What is observed',
  work: 'Work',
  write: 'A write of a state’s own',
  answer: 'Asks and answers',
  postpone: 'Postponement',
  reconcile: 'What exists follows from data',
  held: 'What a state holds',
  timer: 'Timers',
  gate: 'The durability gate',
  drain: 'Drain and stop',
  handle: 'Handles',
  host: 'The host',
  log: 'The log',
  start: 'Starting from rows',
  pause: 'Pausing',
  schedule: 'Schedules',
  door: 'The door',
}

// What most claims need: a case on every kernel from stage 1, and the kernel held to the reference at stage 4.
const BEHAVIOUR = { conformance: 1, differential: 4 }
// A protocol: also a model, with every ordering visited, before there is code.
const PROTOCOL = { conformance: 1, model: 3, differential: 4 }
const TYPES = { types: 2 }
// What only a host can do: queue an input, call back, reach another system. A kernel is a function and has none of
// these, so no case of the suite could hold it: it is held on the simulated host and then on the real one.
const HOSTED = { differential: 4, real: 5 }

const PAPER = 'paper'
const RFC = 'settled-writes RFC'
const GUARANTEES = 'legacy guarantees'
const API = 'legacy docs/api.md'
const LEGACY_TYPES = 'legacy type-tests'

export const CLAIMS = [
  // ---- A step ----
  {
    id: 'step.input-frozen',
    says: 'What an input hands a handler, an event, an ask’s arguments, what a start gives, what work gave or reported and how an acquire or a release ended, and what a handler raises or tells, is frozen through before anything sees it, so no handler makes the input it was given another input. Freezing reaches plain objects and arrays through every own key, listed or not, text or symbol, and calls no getter. A plain value that reads a key through a getter, at any depth, is not one value and is taken nowhere: a definition holding one is not defined, a change holding one is refused, an event, an ask or a start holding one is a defect that runs no handler, the ask answered that it failed, and work that ended with one has failed, while an acquire or a release that does not say it failed is taken to have gone well, whatever else it says, so that what may be held is released. A value that says a key is a field and reads it through a getter is found once it is frozen, when it can no longer say so. What is not taken is left as it was, none of it frozen. An input’s own fields are each read once and through no getter, and an input that reads one through a getter is a defect and nothing else. Any other value is opaque: never frozen, never read, and its owner’s to keep unchanged.',
    from: 'review of pull request 192',
    needs: BEHAVIOUR,
  },
  {
    id: 'step.function',
    says: 'A step is a function of the configuration and one input: given the same two, it gives the same new configuration and the same list of outputs, and it never throws, whatever it is handed: what is no input, one that is not a plain object, is of no kind or does not say what its kind must, is a defect and gives back the configuration it was given, and work that ended without saying how has failed. That is for inputs and data that are plain values, and for values that are not plain as long as their owner keeps them unchanged.',
    from: `${RFC} §11 rule 1`,
    needs: BEHAVIOUR,
  },
  {
    id: 'step.nothing-outside',
    says: 'While a step is worked out nothing outside the kernel happens: no work is launched, nothing is sent or answered, no timer is set and nothing is acquired. Each of those is an output.',
    from: `${RFC} §11 rule 1`,
    needs: BEHAVIOUR,
  },
  {
    id: 'step.takes-only-its-input',
    says: 'A step reads no clock, makes no identifier from outside and draws no random number. The time is in its input, and every identifier it makes follows from the configuration.',
    from: `${RFC} §11.2 rule 1; docs/design.md, What a step takes from outside`,
    needs: BEHAVIOUR,
  },
  {
    id: 'step.keeps-what-is-live',
    says: 'What a configuration keeps is bounded by what is live. A state entered and left any number of times, with what it gave `onExit`, the timers it set, the work it launched, what it kept, held and started, and the asks it answered, all settled, keeps no more once it is left than after it was left once, and no more than before it was entered. Each kernel says how much a configuration keeps (`size`).',
    from: 'review of pull request 217',
    needs: { conformance: 1 },
  },
  {
    id: 'step.whole-or-none',
    says: 'A handler that throws, or returns a change that is refused, leaves nothing of itself: not its change to data, not the rows it wrote, not what it said. What other handlers of the same step did is kept. The store’s unit is not believed: a handler fails as one that threw where the unit throws by itself, where it keeps the handler’s throw to itself, where it returns without running the handler, and where it runs the handler twice, the second run refused. A call after the unit has returned runs nothing and throws to the store. A store that retries calls its unit afresh, from a new step.',
    from: `${GUARANTEES}, Atomicity and delivery; ${PAPER} §5.1`,
    needs: BEHAVIOUR,
  },
  {
    id: 'step.stale-takes-none',
    says: 'A delivery that belongs to something its state no longer holds takes no step: no handler runs, nothing is logged and no step number is used. It is judged when its turn comes, not when it arrives.',
    from: `${GUARANTEES}, Atomicity and delivery; ${PAPER} §5.1`,
    needs: PROTOCOL,
  },
  {
    id: 'step.runaway-halts',
    says: 'The budget is looked at before each handler a step begins, and a move’s exits run whole. A step that has a handler to begin once it has run its budget is reported as a defect, once, saying how many handlers it ran, and ends as halted: what it had accepted is committed, the rest of what it had to handle is dropped, and later inputs are still taken. What it begins handlers for is its own queue and each update of a batch of progress. The exits a move runs are handlers inside the one that moved: they count against the budget, but a move is not halted partway, so what a step runs past its budget is bounded by what the handler it began last leaves, the exit of each state it leaves and what each was given `onExit`.',
    from: `${GUARANTEES}, Atomicity and delivery; ${PAPER} §5.3`,
    needs: BEHAVIOUR,
  },
  {
    id: 'step.replays-on-conflict',
    says: 'A step whose commit is refused for a write conflict is run again from the same configuration and input, and nothing of the refused run is observed.',
    from: `${RFC} §11.1`,
    proposed: 'Follows from the three rules; nobody has decided it is in the first build.',
  },

  // ---- Handlers ----
  {
    id: 'handler.synchronous',
    says: 'A handler is synchronous and is one step. An `async` function where a handler goes does not compile.',
    from: `${RFC} §2.6 rule 1`,
    needs: TYPES,
  },
  {
    id: 'handler.called-unbound',
    says: 'Every function a definition gives is called unbound, with `this` undefined, by either kernel and by the host: a handler, an answer or its phases, what an answer awaits and the `then` and `failed` that answer of it, an `exit` and what a handler gives `onExit`, what is held, work and its `args`, `done` and `progress`, what is started, followed or loaded with its `args`, `updated`, `done`, `progress` and `each`, `initial`, `setup`, a timer’s `expired` and an invariant; and at the door a step on entry, an effect with what it gives, defers and undoes on exit, an edit of a draft, what work defers, and a load that asks with its `args`, `done` and `progress`. One that declares a `this` does not compile, wherever it goes, nor does the function a table of them is built in.',
    from: 'legacy types, `this: void` on every callback',
    needs: { types: 2, conformance: 1, differential: 4 },
  },
  {
    id: 'handler.innermost-first',
    says: 'Of the states on the active path that handle an event or an ask, the innermost handles it.',
    from: `${PAPER} §4.2`,
    needs: BEHAVIOUR,
  },
  {
    id: 'handler.later-failure-keeps-earlier',
    says: 'A handler that fails does not undo an earlier handler of the same step that told it something.',
    from: `${PAPER} §5.1`,
    needs: BEHAVIOUR,
  },

  {
    id: 'handler.said-in-order',
    says: 'What a handler raises, and what it tells states of its own system, is handled in the same step, after the handler returns and in the order it was said. What it says is an event, a plain object whose `type` is text, and whom it tells is a state by its address, which is text, or a peer as `{ peer }` whose name is text; a handler that says what is none, or tells what is neither, has failed, and nothing it did is kept. Whatever a handler’s scope refuses to do fails the handler, whether or not the handler catches what was thrown.',
    from: `${PAPER} §5.2; ${API}, Handler & work scopes`,
    needs: BEHAVIOUR,
  },
  {
    id: 'handler.internal-is-inside-only',
    says: 'An event a state declares as internal is handled when that state raises it, and ignored when it comes from outside.',
    from: `${API}, Def keys`,
    needs: BEHAVIOUR,
  },
  {
    id: 'handler.scope-ends-with-it',
    says: 'What a handler was given to raise, tell, set timers and refuse with throws once the handler has returned, and does nothing. It is dead before the change the handler returned is made, so nothing that change calls can use it.',
    from: 'docs/design.md, A step',
    needs: BEHAVIOUR,
  },
  {
    id: 'handler.returns-a-change',
    says: 'What a handler returns is a change, `{ at?, data? }`, or nothing. Anything else is refused and nothing the handler did is kept: another key, a path that is not text, data that is not a plain table of fields, a field no state on the path declares, and what could be awaited, an object or a function whose `then` is a function, as a change, an answer or what `prepare` gives. The fields of a change are the ones its data lists as its own.',
    from: 'docs/design.md, A step',
    needs: BEHAVIOUR,
  },
  {
    id: 'handler.scope-reads-under',
    says: 'A handler reads its own running state, or one running under its address, as the step has it at that moment: what the reader would be shown, or `undefined` where nothing runs there. What `child` gave is read as the value of the state the shape that started it says runs there, in a net or outside one: where it is, as a path that shape has, and the fields that shape gives each. Its `snapshot` is its own state as the handler was given it. Any other address is refused, which fails the handler. What it reads is in the configuration, so a step is still a function of that and its input.',
    from: 'core-kernel parity, item 4',
    needs: { ...BEHAVIOUR, ...TYPES },
  },
  {
    id: 'handler.exit-as-left',
    says: 'A state’s `exit`, and what its handlers gave `onExit`, the last given first after `exit`, run in the step that leaves it, as it is left: innermost first, after the states it started have been stopped and their exits run, and before its timers, work and holds are taken down; in a move, before what the move enters is entered; in a stop, the root’s last. Each sees its state as it was while it was there. Past the limit on steps none runs.',
    from: 'core-kernel parity, item 5',
    needs: BEHAVIOUR,
  },
  {
    id: 'handler.exit-changes-nothing',
    says: 'An exit is a handler of its own, logged as `exit`, in a unit inside the unit of whatever left its state. It may tell, raise, report, read and write rows; what it returns is not looked at, and it is refused setting or taking back a timer, reloading and `onExit`. One that fails is a defect and is taken back alone: the leaving goes on, and so do the exits after it. A leaving that is taken back, a move whose entering fails, has run its exits, and what they did is taken back with it: an exit does nothing outside the system.',
    from: 'core-kernel parity, item 5',
    needs: BEHAVIOUR,
  },
  {
    id: 'handler.on-exit',
    says: 'What a handler gives `onExit` belongs to the state the handler belongs to, entered as it is now, and is taken back with everything else when the handler fails. Leaving that state runs it once in what is kept and drops it: a move that is taken back has run it, and takes back what it did, with the registration. A `setup` that gives one has a cleanup of its state as long as the state is active. What it is given is a step and does nothing outside the system; what is given back outside is a hold’s `release`, or an effect’s cleanup. What is not a function is refused.',
    from: 'core-kernel parity, item 5',
    needs: { ...BEHAVIOUR, ...TYPES },
  },
  {
    id: 'handler.no-waiting',
    says: 'A step’s scope, a handler’s, a `setup`’s and an exit’s, has no `ask`, `sleep`, `outside`, `defer`, `signal` or `rootSignal`: a step does not wait, so nothing in it could use one before the step has left. What waits is work, whose own signal is aborted when what launched it is dropped and when its system closes.',
    from: 'core-kernel parity, item 15',
    needs: TYPES,
  },
  {
    id: 'handler.events-apart',
    says: 'A state takes under `on` only the events others may send it, and under `internal` only the ones it raises for itself. `raise` takes either and nothing else, wherever it is given, and so does what a hold reports to its state; and a system’s `send` takes none of what a state only raises. Any other does not compile.',
    from: `${LEGACY_TYPES}/internal.ts; ${LEGACY_TYPES}/setup-and-stop.ts`,
    needs: TYPES,
  },
  {
    id: 'handler.net-checked',
    says: 'Where a definition says what it can reach, what its handlers tell and what its work asks are held to that: a state of the system or a peer it does not name, an event the one told does not take or one without a field it carries, an ask not answered there or with arguments other than those declared, and any peer of a net that names none, do not compile. What it follows is a view the net names, with the arguments the view declares, and the rows the view declares. Work written for one net is not work of another.',
    from: `${LEGACY_TYPES}/peers.ts; ${LEGACY_TYPES}/answers.ts; ${LEGACY_TYPES}/follows.ts`,
    needs: TYPES,
  },

  // ---- Moving ----
  {
    id: 'path.leaves-then-enters',
    says: 'A move leaves the states its new path does not share, innermost first, then enters the rest, outermost first, on to the state each one with states starts in. Naming a state the path is in or under leaves and enters it again, and a move to no state, or to the root, is refused.',
    from: `${PAPER} §4.2; ${API}, Def keys`,
    needs: BEHAVIOUR,
  },
  {
    id: 'path.enters-in-order',
    says: 'Entering a state acquires what it holds, launches its write and then its standing work, and runs its setup, in that order. Leaving it takes back its timers, drops its work, releases what it holds and ends what was kept under it.',
    from: 'docs/design.md, A step',
    needs: BEHAVIOUR,
  },

  // ---- Data and definitions ----
  {
    id: 'data.goes-with-its-state',
    says: 'A field belongs to the state that declares it: it starts as declared each time the state is entered, is gone when the state is left, and is read only by handlers of that state and of the states inside it.',
    from: `${PAPER} §4.1`,
    needs: BEHAVIOUR,
  },
  {
    id: 'data.given-is-given',
    says: 'A state is not entered, nor started, while a field it marks as given has not been given: the change is refused.',
    from: `${API}, Defining states`,
    needs: BEHAVIOUR,
  },
  {
    id: 'data.definition-checked',
    says: 'A definition is not started, and that is a defect, where a state declares a field that a state above it declares or one named `__proto__`, has states and no state to start in, has a state whose name is empty or holds a dot, declares a write under a state that declares one, postpones what is not a list of names, declares work, a hold, an answer, a handler, a timer or an invariant without the functions it is called by, declares a table that is not one, a timer for what is not a time to wait, or is given what is not a table of fields. A start of one is a step that says it was refused, and nothing throws.',
    from: `${API}, Defining states`,
    needs: BEHAVIOUR,
  },
  {
    id: 'data.frozen',
    says: 'Every plain object and array in a state’s data is frozen through, from before anything sees it, whether or not its top was frozen already. What a handler returns as data is the kernel’s from then on: it is frozen whether or not the change is made, and a change that is refused is never made.',
    from: `${GUARANTEES}, Cycle and deadlock boundaries`,
    needs: BEHAVIOUR,
  },
  {
    id: 'data.follows-the-path',
    says: 'The fields a handler may read and write are those of the states on its active path, and a move that leaves a required field ungiven does not compile.',
    from: `${PAPER} §4.1`,
    needs: TYPES,
  },
  {
    id: 'data.read-only-through',
    says: 'What an author is handed of data cannot be written where a kernel freezes it: in a handler’s or any scope, an exit’s and what is given `onExit` included, an effect’s and a step on entry’s too, in a handler’s `snapshot`, in `initial`, in an `args`, a load that asks included, and so in what work is given from it, in an invariant, and in what a reader or a component is shown of a running state, a field is not assigned, a list or a table a field holds is not changed in place, and a field of a plain object is not assigned however far in it is. What a kernel leaves alone keeps its own type: a function, a map, a set, a weak map or set, a date, a pattern, a promise, an error, and an instance of a class with private members. What was read is handed on as it is wherever a value of its type goes: raised, from an effect as well, told, asked with, followed with, reported, given back as a change, answered, reported as progress, sent and started with.',
    from: 'legacy types, `Read`',
    needs: TYPES,
  },
  {
    id: 'data.invariant-typed',
    says: 'An invariant of a state reads the value of its run while that state is active: where it is, typed as a path at or inside that state, and the fields of the states on that path, narrowed by where it is. It reads no field of a state off that path, a compound state none of a child’s until it knows which child it is at, changes nothing it reads, takes no scope, and gives whether it holds or why not as text.',
    from: 'legacy type-tests, invariants.ts',
    needs: TYPES,
  },
  {
    id: 'data.field-one-owner',
    says: 'A state does not declare a field, with a value or as given, that a state around it declares, however far in it is and however the value written for it is typed, and the refusal names each such field. States beside each other may each declare a field of one name.',
    from: 'legacy types, `NoShadowed`',
    needs: TYPES,
  },
  {
    id: 'data.given-typed',
    says: 'A field a shape marks as given is given wherever its state is entered, by a move, by the state that starts it and by whoever starts it in a system, whether or not the shape writes it as one that may be left out, and is given a value of its type: `undefined` only where its type says it may be.',
    from: 'legacy type-tests, starts.ts',
    needs: TYPES,
  },
  {
    id: 'data.not-assigned',
    says: 'A field of the data a handler or `initial` is given, and of what a reader is shown of a state, cannot be assigned: the program does not compile.',
    from: `${LEGACY_TYPES}/data.ts; ${LEGACY_TYPES}/starts.ts`,
    needs: TYPES,
  },
  {
    id: 'data.read-handed-on',
    says: 'What is read of a state, by a handler, a reader or a component, is handed on as the type its shape declares: to a helper typed for that shape, raised, told, sent, answered, handed to work and reported as its progress, or given back as a change, and a value whose type marks it as a kind of text is still marked. Handed on where another type is wanted, it does not compile.',
    from: `${LEGACY_TYPES}/data.ts; ${LEGACY_TYPES}/vue.ts`,
    needs: TYPES,
  },
  {
    id: 'data.change-typed',
    says: 'A change a step gives, from a handler, a timer’s `expired` or beside an answer, is held to the types of the fields it names, and one of another type does not compile. States beside each other may each have a field of one name and a type of its own.',
    from: `${LEGACY_TYPES}/starts.ts; ${LEGACY_TYPES}/arms.ts; ${LEGACY_TYPES}/answers.ts`,
    needs: TYPES,
  },
  {
    id: 'data.values-typed',
    says: 'A field’s value in a definition is of the type its shape declares, and a value typed `any` is taken as any other is.',
    from: `${LEGACY_TYPES}/starts.ts`,
    needs: TYPES,
  },
  {
    id: 'data.initial-names-a-state',
    says: 'A state’s `initial` names one of its states, written as a name or given by a function, at the top or inside: a function gives one of those names and no other text, and is given the fields of its own state and of the states above it, and no other.',
    from: `${LEGACY_TYPES}/starts.ts`,
    needs: TYPES,
  },
  {
    id: 'data.invariants-observe',
    says: 'An invariant is given the value a step committed and nothing to act with, and gives `true`, `false` or why it does not hold, as text. One that takes more or gives anything else does not compile.',
    from: `${LEGACY_TYPES}/invariants.ts`,
    needs: TYPES,
  },
  {
    id: 'data.definition-frozen',
    says: 'A definition is frozen through as it is built, and a write to it afterwards throws. A table that freezing does not settle is not defined: one that is not a plain object, and one that reads a field through a getter, in its tables or anywhere in its data, and one `define` throws for is left as it was. A kernel starts only what `define` built.',
    from: `${GUARANTEES}, Cycle and deadlock boundaries`,
    needs: BEHAVIOUR,
  },
  {
    id: 'data.own-keys-only',
    says: 'Only a definition’s own enumerable keys are declarations, and every map keyed by a name from outside has no prototype.',
    from: `${GUARANTEES}, Cycle and deadlock boundaries`,
    needs: BEHAVIOUR,
  },

  // ---- What is observed ----
  {
    id: 'publish.coherent',
    says: 'Whoever reads the system sees the configuration before a step or after it, never a mixture, and every read made while one notification is handled is of one revision.',
    from: `${PAPER} §5.2, §6`,
    needs: PROTOCOL,
  },
  {
    id: 'publish.reentry-waits',
    says: 'An input sent while a step’s outputs are leaving is queued and taken as a later step.',
    from: `${GUARANTEES}, Atomicity and delivery`,
    needs: { model: 3, ...HOSTED },
  },
  {
    id: 'publish.reads-are-stable',
    says: 'A state whose place and data no step changed reads as the same value, from a read and from a snapshot alike, and one that changed reads as another. A snapshot lists its states by name, whatever order they were started in: the names that are array indices, whole numbers below 4294967295 written with no leading zero, first and in their order, and the rest in code-unit order. That is the order an object keeps its keys in once they are entered in code-unit order. Both are so whichever kernel runs them.',
    from: 'review of pull request 211',
    needs: HOSTED,
  },
  {
    id: 'publish.rows-before-messages',
    says: 'A window is not sent a step’s message before it has been sent the rows of the views that step changed.',
    from: `${GUARANTEES}, Atomicity and delivery`,
    needs: { ...PROTOCOL, real: 5 },
  },

  // ---- Work ----
  {
    id: 'work.declared',
    says: 'Whatever awaits is declared work. The kernel launches it after the step that asks for it commits, and what it gives is applied in a step of its own.',
    from: `${RFC} §2.6 rule 2`,
    needs: BEHAVIOUR,
  },
  {
    id: 'work.value-in-value-out',
    says: 'Work is given a value, a signal, a way to report progress and a way to ask another system, and gives a value back. Reading or changing its state from work does not compile.',
    from: `${RFC} §2.4, §2.6 rule 4, §11 rule 3`,
    needs: TYPES,
  },
  {
    id: 'work.progress-typed',
    says: 'What work reports is of the type its state or its ask declares, or that its own scope or the handler of what it reports is written with, and the handler of what a write or a run reports takes what its state declares. Work that has none of these reports nothing, and has no value to hand on in its place. The handler of what a load for each key reports is given that key, and one with no key is given none.',
    from: `${LEGACY_TYPES}/own-work.ts; ${LEGACY_TYPES}/answers.ts`,
    needs: TYPES,
  },
  {
    id: 'work.dropped-is-awaited',
    says: 'Work that is dropped has its signal aborted and what it gives ignored, and is not counted as ended before its promise settles.',
    from: `${RFC} §2.6`,
    needs: PROTOCOL,
  },
  {
    id: 'work.standing-or-settled',
    says: 'Standing work, a state’s reads and its `run`, is dropped when its state is left. Settled work, an answer and a write, has its `done` run for as long as its state is active.',
    from: `${RFC} §2.6 rule 3`,
    needs: PROTOCOL,
  },
  {
    id: 'work.ask-ends-with-it',
    says: 'An ask made by work is given up when the work ends or is dropped: its work is aborted, it is taken from what is kept, and it is answered as abandoned, since work that was dropped may be running yet and awaiting it. An ask by work that has already ended is answered the same way.',
    from: `${RFC} §2.4`,
    needs: BEHAVIOUR,
  },
  {
    id: 'work.reports-a-defect',
    says: 'Work may report what went wrong that no outcome of it can carry, through the `defect` its scope is given, and the host makes it a defect of the state the work is of, with what was thrown: while the work runs, and once it is dropped, when nothing hears how it ends.',
    from: 'review of pull request 216',
    needs: HOSTED,
  },
  {
    id: 'work.asks-a-peer',
    says: 'What work asks of a peer is asked of what is outside, with the step that launched the work, and of the first system this one is joined to. It ends once: with the first answer it is told, or, where none came, given up once when the work ends, is dropped or its system closes. A peer nothing asks is unavailable.',
    from: 'apack: a window state asks a backend system',
    needs: HOSTED,
  },
  {
    id: 'work.unhandled-failure-is-a-defect',
    says: 'A failure nothing was declared to handle is a defect: standing work that fails with no `done`, an acquire that fails with no `failed`, and a release that fails. It is one past the limit on steps too, where no handler runs.',
    from: 'docs/design.md, A step',
    needs: BEHAVIOUR,
  },
  {
    id: 'work.progress-in-order',
    says: 'Progress from work is handed over in the order it was reported and before the work’s `done`, and progress reported after the work settled or was dropped is ignored.',
    from: `${GUARANTEES}, Atomicity and delivery`,
    needs: BEHAVIOUR,
  },
  {
    id: 'work.signal-aborts-on-close',
    says: 'The signal every piece of work is given, its state’s own, a read’s, an answer’s and what an answer awaits, is aborted when its system closes as well as when what launched it is dropped, so no signal of the system’s is needed beside it.',
    from: 'core-kernel parity, item 15',
    needs: { real: 5 },
  },
  {
    id: 'work.no-progress-unneeded',
    says: 'Work that declares no progress is handed none: it is called with its signal and its way to ask alone, and what stands for progress in its scope is `undefined`, which cannot be called or used as a value. Work that declares progress is handed somewhere to report it.',
    from: 'legacy type-tests, own-work.ts',
    needs: TYPES,
  },

  // ---- A write of a state's own ----
  {
    id: 'write.is-a-state',
    says: 'A write a state makes of its own is work declared on a state: it is launched when that state is entered, and until it has settled no move leaves the state but the one its `done` makes. A `done` that fails is reported, and the write is then over: the state is left as any other is. A stop gives the write up, and says so when it has finished.',
    from: `${RFC} §11.2, what is left 2`,
    needs: { ...PROTOCOL, exemplar: 2 },
  },
  {
    id: 'write.not-cancelled-for-another',
    says: 'Nothing a state can write cancels a write in flight to start another.',
    from: `${RFC} §11.2, what is left 2`,
    needs: TYPES,
  },

  // ---- Asks and answers ----
  {
    id: 'answer.ends-once',
    says: 'Every ask ends exactly once: answered, refused, failed, abandoned because the work that made it ended, given up with nothing sent because its asker left, or unavailable because nothing takes it.',
    from: `${RFC} §2.7; ${GUARANTEES}, Handle semantics`,
    needs: PROTOCOL,
  },
  {
    id: 'answer.prepare-is-a-step',
    says: 'An answer’s `prepare` runs in the step its ask arrives in, with all a step may do. What it writes and says is committed with that step, and one that throws or refuses launches no work. One that launches work may not leave the state that answers; one that answers at once may move as any answerer may.',
    from: `${RFC} §2.3`,
    needs: BEHAVIOUR,
  },
  {
    id: 'answer.done-while-active',
    says: 'Once `prepare` has committed, `done` runs exactly once for as long as the answering state is active, whether or not the asker is still there. An asker that leaves aborts the work’s signal and loses only the answer.',
    from: `${RFC} §2.1`,
    needs: PROTOCOL,
  },
  {
    id: 'answer.unsettled-exit-is-a-defect',
    says: 'An answering state left after `prepare` committed and before `done` ran is reported as a defect that names the write, and `done` does not run.',
    from: `${RFC} §2.1`,
    needs: BEHAVIOUR,
  },
  {
    id: 'answer.kept-refusal',
    says: 'A refusal that is thrown takes back the step’s rows and what it said. One returned as `answered(refuse(...))` keeps them and answers no. A bare `return refuse(...)` is a thrown one.',
    from: `${RFC} §2.2`,
    needs: BEHAVIOUR,
  },
  {
    id: 'answer.kept-refusal-with-refused-change',
    says: 'A kept refusal returned beside a change that is itself refused keeps nothing: the step is taken back whole and the ask ends as failed.',
    from: `${GUARANTEES}, Four lifetimes`,
    needs: BEHAVIOUR,
  },
  {
    id: 'answer.typed',
    says: 'What an answer gives is checked against what its ask declares, given at once or by the `done` of its work, alone or through `answered`. `answered` is given an answer, and what it gives says the answer and the change beside it; an answer of another type, an error that is no refusal, a refusal of a kind the ask does not declare and a change of the wrong type do not compile. A refusal is kept through `answered` from a handler, `prepare` or `done`, with a change beside it or without. An answer by work is answered under its own name, and a handler of the ask and the `done` of its work are given the ask’s arguments as declared.',
    from: `${LEGACY_TYPES}/answers.ts`,
    needs: TYPES,
  },
  {
    id: 'answer.refusals-typed',
    says: 'A refusal is of a kind its ask declares and carries what that kind declares, and whoever asked reads a failure’s fields only once its kind is known. `isRefusal` narrows a value only to a refusal, and leaves what is not one with every type it had.',
    from: `${LEGACY_TYPES}/refusals.ts`,
    needs: TYPES,
  },
  {
    id: 'answer.lost-commit-says-so',
    says: 'An ask whose step’s commit is lost ends with a failure of its own kind, `lost`, whose words do not say nothing changed, and its work is never launched.',
    from: `${GUARANTEES}, Atomicity and delivery; ${RFC} §4`,
    needs: PROTOCOL,
  },
  {
    id: 'answer.depth-bounded',
    says: 'A chain of asks inside one system that reaches its depth limit ends the next ask as failed and is reported as a defect that names the cycle where there is one.',
    from: `${GUARANTEES}, Cycle and deadlock boundaries`,
    needs: BEHAVIOUR,
  },
  {
    id: 'answer.awaits',
    says: 'An answerer, a `prepare`, a `done` or what an answer awaits may return `awaits(work, then?, failed?)`: the work is launched after the step as the ask’s, and once it settles `then` is given its value, or `failed` its failure, in a step of its own while the answering state is active, and returns what an answerer returns, another `awaits` included, so that an answer is a chain of phases. Without `then` the answer is the value; without `failed`, a work that failed ends the ask `failed`. Beside a change in `answered`, a change that leaves the answering state is refused. Until it is answered the ask is owed as a two-phase answer’s is: its progress goes to the asker, and leaving the state ends it `abandoned`.',
    from: 'core-kernel parity, item 6',
    needs: { ...BEHAVIOUR, ...TYPES },
  },
  {
    id: 'answer.forward',
    says: '`forward(to)` asks a state of this system or a peer the same ask, by name and arguments, and answers with its outcome: its value, or its refusal, with the kind it was refused as and what that carries. What is neither an address nor a peer is refused.',
    from: 'core-kernel parity, item 6',
    needs: { ...BEHAVIOUR, ...TYPES },
  },
  {
    id: 'answer.forward-progress',
    says: 'What is reported to an ask while it is forwarded is reported to whoever asked it, each update in the order it was reported, until the ask has ended, from a state of this system or a peer alike: `forward(to)` loses nothing that asking `to` from work with a `progress` would have given. Work’s `ask` takes that `progress`, typed by the ask it makes. Where the target’s asks are known, a state or a peer of the net, or a state this one started that the shape that started it says, in a net or outside one, `forward(to)` compiles only to an ask the target declares under this name whose progress is within this ask’s; one this one started that its shape says nothing of may be forwarded to whatever it answers.',
    from: 'core-kernel parity, item 6',
    needs: { ...BEHAVIOUR, ...TYPES, real: 5 },
  },
  {
    id: 'answer.two-phase-is-its-states',
    says: 'A two-phase answer the builder made is the answer of the state it was made for: it is no answer of a state of another shape, one it extends included, nor of another state of the same root, nor of a state that takes or raises other events, and a table of answers written as it is, not through the builder, takes steps and no two-phase answer.',
    from: 'legacy type-tests, answers.ts',
    needs: TYPES,
  },
  {
    id: 'answer.refusal-is-an-error',
    says: '`isRefusal` takes only an `Error` that carries a refusal’s mark, so what it takes is narrowed to a refusal and so to an `Error`, and what it does not take is left as it was. A value that carries the mark and is no `Error` is no refusal: an answerer that returns one answers it as a value, and one that throws it has failed.',
    from: 'legacy type-tests, refusals.ts',
    needs: { types: 2, conformance: 1 },
  },

  // ---- Postponement ----
  {
    id: 'postpone.keeps',
    says: 'While a state that postpones a name is active, an ask or an event of that name is kept and no handler runs. A postponement on an inner state wins over a handler on an outer one.',
    from: `${RFC} §2.7`,
    needs: PROTOCOL,
  },
  {
    id: 'postpone.handled-in-order',
    says: 'When a step commits that changes the active path, what was kept is handled in the order it arrived and before anything that arrived after it. A change to data alone handles nothing again.',
    from: `${RFC} §2.7`,
    needs: PROTOCOL,
  },
  {
    id: 'postpone.ends-with-the-parent',
    says: 'What a state keeps is handled when the path moves to another state under the same parent, and ends when that parent is left: an ask as unavailable, an event dropped and traced.',
    from: `${RFC} §2.7`,
    needs: PROTOCOL,
  },
  {
    id: 'postpone.is-not-a-step',
    says: 'Postponing writes nothing and takes no step, and a system that only keeps something is idle.',
    from: `${RFC} §2.7`,
    needs: BEHAVIOUR,
  },
  {
    id: 'postpone.bounded',
    says: 'How many a state keeps is bounded. Past the bound an ask ends as unavailable and an event is dropped, and either is a defect.',
    from: `${RFC} §2.7`,
    needs: BEHAVIOUR,
  },
  {
    id: 'postpone.names-checked',
    says: 'A postponed name that is not one of the state’s events or asks does not compile.',
    from: `${RFC} §2.7`,
    needs: TYPES,
  },

  // ---- What exists follows from data ----
  {
    id: 'reconcile.follows-data',
    says: 'Which children run, which views are followed, which reads are under way and what is held follow from the configuration: after a step the kernel starts what the new configuration asks for and stops what it no longer does.',
    from: `${PAPER} §4.2; ${RFC} §11 rule 2`,
    needs: PROTOCOL,
  },
  {
    id: 'reconcile.kept-identity',
    says: 'Something declared under a key that is removed and restored within one step is not stopped and started again.',
    from: `${PAPER} §5.1`,
    needs: BEHAVIOUR,
  },
  {
    id: 'reconcile.args-that-throw',
    says: 'Where the `args` of a declaration throws, one defect is reported, what that declaration had live goes on as it was, and `args` is not called again for the same values.',
    from: `${GUARANTEES}, Atomicity and delivery`,
    needs: BEHAVIOUR,
  },
  {
    id: 'reconcile.circle-refused',
    says: 'A declaration whose own delivery changes the field it is asked from is refused as a circle and asks nothing.',
    from: `${GUARANTEES}, Cycle and deadlock boundaries`,
    needs: BEHAVIOUR,
  },
  {
    id: 'reconcile.from-narrows-args',
    says: 'What is followed or loaded, by a load that asks as by any, is asked from the fields its `from` names, which are fields its state has, and its `args` is given those fields and no other: an empty table for `from: []`. A state that is started is given what it starts with once, so its `args` reads its starter’s data, all of it, and its `from` names only what starts it again. One declared for each key of a field names that field, a list of text or a table, as `each`, is given its key first and then the fields named or its starter’s data, or its key alone where a view or a read names none, and is not also asked from that field. A `from` of `undefined` is none, one that may be `undefined` may give no fields, and one typed `any` gives none. Whether there is one or one for each key cannot go by a value, a misspelt option is refused, and the fields may be given outright as type arguments.',
    from: 'legacy type-tests, follows.ts, loads.ts and starts.ts',
    needs: TYPES,
  },
  {
    id: 'reconcile.entries-typed',
    says: 'What a state starts, follows and loads is declared against its data. What it is asked from are fields the state has, however the list of them is written. One for each key has an `each` that names a field holding a list of text or a table, and is given its key as text, first; an `each` names a field or is not there, never a value that may be either, and is no function. An `args` gives what is asked for, or `null`, `undefined` or `false` to ask for nothing. An option no entry has does not compile.',
    from: `${LEGACY_TYPES}/follows.ts; ${LEGACY_TYPES}/loads.ts; ${LEGACY_TYPES}/starts.ts; ${LEGACY_TYPES}/own-work.ts`,
    needs: TYPES,
  },
  {
    id: 'reconcile.reload-in-every-step',
    says: '`reload` is given to every step: `setup`, the handlers of events, of what a state raised, of asks and of timers, `prepare` and `done`, and the handlers of what a write, a run, a view or a read gave. Work is no step and has none. The key it is given is text.',
    from: `${LEGACY_TYPES}/loads.ts`,
    needs: TYPES,
  },

  // ---- What a state holds ----
  {
    id: 'held.declared',
    says: 'What a state holds outside the kernel is declared on it as an acquire and a release. It is acquired after the step that enters the state commits, and released when the state is left.',
    from: `${RFC} §11.2, what is left 1`,
    needs: { ...PROTOCOL, exemplar: 2 },
  },
  {
    id: 'held.released-in-order',
    says: 'Leaving a state first aborts what it was still acquiring, in the order declared, then releases what it holds, in the order each came to be held.',
    from: 'review of pull request 195',
    needs: BEHAVIOUR,
  },
  {
    id: 'held.release-is-awaited',
    says: 'A release is awaited, and whatever waits for its state to be gone waits for it.',
    from: `${RFC} §2.6, §11.1`,
    needs: PROTOCOL,
  },
  {
    id: 'held.reports-while-held',
    says: 'What a state holds reports events to it from when its acquire begins until the state is left. Each is handled as an event the state raised, and is judged when its turn comes: one reported after the state was left takes no step, and one that was kept is dropped if the state has been left by the time it is handled.',
    from: 'docs/design.md, What the contract has so far',
    needs: BEHAVIOUR,
  },

  // ---- Timers ----
  {
    id: 'timer.belongs-to-its-state',
    says: 'A timer belongs to the state that declares it, whichever handler on or under that state set it. It is gone when that state is left or entered again, and an expiry for one that was taken back or set again is never handled.',
    from: `${GUARANTEES}, Cancellation`,
    needs: PROTOCOL,
  },
  {
    id: 'timer.taken-back-with-its-handler',
    says: 'Setting and taking back a timer happen in the order the handler wrote them, and are undone with the handler if it throws.',
    from: `${GUARANTEES}, Cancellation`,
    needs: BEHAVIOUR,
  },
  {
    id: 'timer.declared',
    says: 'A handler sets only a timer its state or a state above it declares, for the time it gives or else the time declared: a number of milliseconds, not negative and not infinite. Anything else fails the handler.',
    from: `${API}, Def keys`,
    needs: BEHAVIOUR,
  },

  // ---- The durability gate ----
  {
    id: 'gate.nothing-leaves-above-the-watermark',
    says: 'With a store that says how far it is durable, nothing of a step leaves before the store is durable past that step’s commit: no work is launched, nothing is sent or answered, and no reader is shown it.',
    from: `${RFC} §4`,
    needs: { ...PROTOCOL, real: 5 },
  },
  {
    id: 'gate.in-commit-order',
    says: 'Steps are let go in the order they committed, and a step that is refused does not answer ahead of the step before it.',
    from: `${RFC} §4`,
    needs: PROTOCOL,
  },
  {
    id: 'gate.read-only-step-waits-for-what-it-read',
    says: 'A step that wrote nothing waits for the commit its snapshot was read at.',
    from: `${RFC} §4`,
    needs: PROTOCOL,
  },
  {
    id: 'gate.loss-is-reported',
    says: 'A commit the store says was lost has none of its outputs leave, has its asks end as failed with the reason, is reported as a defect, and stops the system.',
    from: `${RFC} §4`,
    needs: PROTOCOL,
  },
  {
    id: 'gate.stop-keeps-what-is-durable',
    says: 'A stop lets go every held step that is already durable, as it was, and drops the rest, each with why.',
    from: `${RFC} §4`,
    needs: PROTOCOL,
  },
  {
    id: 'gate.readers-see-what-left',
    says: 'A reader is given the configuration of the last step the gate let go, and never that of a step still held or dropped.',
    from: 'review of pull request 194',
    needs: { conformance: 1, differential: 4, real: 5 },
  },
  {
    id: 'gate.closed-gives-back',
    says: 'When the gate halts or is stopped, the runtime gives back what it has outside with no step: every signal is aborted, everything acquired that no release that left has given back is released once its acquire has ended, and every timer is taken back, whether or not a step that was dropped had asked for it.',
    from: 'review of pull request 194',
    needs: { differential: 4, real: 5 },
  },
  {
    id: 'gate.closed-ends-asks',
    says: 'When the gate halts or is stopped, the runtime ends every ask it delivered that nothing has ended: as `lost` after a halt, and as `unconfirmed` after a stop. An ask has ended when an answer to it left, when a step that would have answered it was dropped, or when the runtime told the kernel its asker had gone, which ends it with nothing sent. So an ask ends once whether or not the kernel was stepped to a stop first, and whether its work was in flight or it was kept.',
    from: 'review of pull request 194',
    needs: { differential: 4, real: 5 },
  },
  {
    id: 'gate.loss-after-close',
    says: 'A store that says it kept less than a step that left on its word needed has lost what left, and that is a defect that says so whenever it is said: by a loss, by a stop, and after the gate has closed, where it halts a gate that had only stopped. How far that reaches is the last step that left, not what the store said after the gate closed: a step that was dropped never left, and losing it loses nothing.',
    from: 'review of pull request 194',
    needs: { conformance: 1 },
  },
  {
    id: 'gate.absent-without-a-watermark',
    says: 'With a store that only commits, a step’s outputs leave when its commit returns.',
    from: `${RFC} §4`,
    needs: BEHAVIOUR,
  },

  // ---- Drain and stop ----
  {
    id: 'drain.waits-for-everything',
    says: 'A drain of an owner ends only when every piece of work and every release under that owner has settled.',
    from: `${RFC} §5.1, §11.1`,
    needs: PROTOCOL,
  },
  {
    id: 'drain.launches-nothing',
    says: 'Nothing under an owner that is draining is launched.',
    from: `${RFC} §5.1`,
    needs: PROTOCOL,
  },
  {
    id: 'drain.stop-is-never-refused',
    says: 'A system that has taken every step its limit allows still takes a stop.',
    from: `${GUARANTEES}, Handle semantics`,
    needs: BEHAVIOUR,
  },

  // ---- Handles ----
  {
    id: 'handle.is-an-address',
    says: 'A handle names a place, not one run of it: read while nothing runs there it gives nothing, an ask to it ends as unavailable, and it reaches whatever is started there next.',
    from: `${GUARANTEES}, Handle semantics`,
    needs: BEHAVIOUR,
  },
  {
    id: 'handle.stop-is-its-own',
    says: 'Stopping a top-level state stops it and everything it started, and nothing else.',
    from: `${GUARANTEES}, Handle semantics`,
    needs: BEHAVIOUR,
  },
  {
    id: 'handle.stop-leaves-in-order',
    says: 'A stop leaves every state on a path, innermost first, as a move out of them would, and a stop of everything stops what was started last first. It says once that it has finished, when nothing it left is still owed, naming what it gave up.',
    from: 'docs/design.md, A step',
    needs: BEHAVIOUR,
  },
  {
    id: 'handle.typed',
    says: 'A handle carries what its state is written against. A system starts it with the fields its shape marks as given, every one and of its type, and with nothing where it marks none; sends it only the events it takes; asks it only what it answers, with the arguments declared, and is told the declared answer and the declared progress; and reads it as its shape says, so that a field of one state is read once the reader knows, by `at` or `within`, that it is in that state or one inside it.',
    from: `${LEGACY_TYPES}/starts.ts; ${LEGACY_TYPES}/internal.ts; ${LEGACY_TYPES}/within.ts`,
    needs: TYPES,
  },
  {
    id: 'handle.component-reads-and-sends',
    says: 'A component reads a state the window runs by its name, and sends it the events it takes: a name the window does not run, an event the state does not take and a field of a state it may not be in do not compile, a state another started may not be running, and a component has no way to ask.',
    from: `${LEGACY_TYPES}/vue.ts`,
    needs: TYPES,
  },

  // ---- The host ----
  {
    id: 'host.callbacks-contained',
    says: 'A callback the host gave that throws, its trace, defect report, log, subscriber, peer or view host, never ends a step early and never keeps the outputs behind it from leaving.',
    from: `${GUARANTEES}, Trusted-host boundary`,
    needs: HOSTED,
  },
  {
    id: 'host.time-never-goes-back',
    says: 'The time a step is given is never earlier than the time the step before it was given. An input whose time is no finite number is given the time of the step before it.',
    from: `${GUARANTEES}, Trusted-host boundary`,
    needs: BEHAVIOUR,
  },
  {
    id: 'host.limits-are-counts',
    says: 'Each limit is a whole number or no limit at all: a budget and a depth of asks of at least 1, a number kept and a number of steps of at least 0. A configuration is not made with one that is not, so a step that is halted has run a handler and is logged.',
    from: 'docs/design.md, What a step takes from outside',
    needs: BEHAVIOUR,
  },
  {
    id: 'host.step-limit',
    says: 'Past the limit on steps no handler runs and nothing but a stop is a step. A start, an event and an ask are refused with no log, the first of them as a defect, and an ask ends as unavailable. What was launched before still settles, with no handler and no step, and the asker of an answer it belonged to is told unavailable.',
    from: 'docs/design.md, What a step takes from outside',
    needs: BEHAVIOUR,
  },
  {
    id: 'host.invariants-only-observe',
    says: 'A state’s invariants are read from what a step committed and change nothing: one that fails or throws is a defect naming the state and the step.',
    from: `${GUARANTEES}, Atomicity and delivery`,
    needs: BEHAVIOUR,
  },

  // ---- The log ----
  {
    id: 'log.one-for-each-step',
    says: 'Every step taken is logged once, with what began it, what changed, what left and how it ended.',
    from: `${GUARANTEES}, Atomicity and delivery`,
    needs: BEHAVIOUR,
  },
  {
    id: 'log.carries-no-payload',
    says: 'What one system sends another to tie their logs together carries no event, no ask’s arguments and no answer.',
    from: `${GUARANTEES}, Cycle and deadlock boundaries`,
    needs: HOSTED,
  },
  {
    id: 'log.cause',
    says: 'Where an event a handler raised, told or reported is handled in the step that handler ran in, its entry in the log names that handler’s entry by its place, and an entry names no other.',
    from: 'core-kernel parity, item 7',
    needs: BEHAVIOUR,
  },
  {
    id: 'log.origin',
    says: 'An event or an ask may be given an `origin`, and the entry of the handler that takes it carries it, kept or not; the runtime gives one where it has one, for what arrives from another system its tie. An origin is a value as an input is: a plain object or an array is frozen through with the input, and any other value is opaque, carried as it was given and never read.',
    from: 'core-kernel parity, item 7',
    needs: BEHAVIOUR,
  },
  {
    id: 'log.since',
    says: 'The entry of a handler of what work gave or reported, own work, a read or an answer’s, says the step the work was launched in, and that of a timer’s expiry the step it was set in.',
    from: 'core-kernel parity, item 7',
    needs: BEHAVIOUR,
  },
  {
    id: 'log.sent',
    says: 'A step’s log lists what the step sends out of the system, in the order of its outputs: each tell of a peer with the peer and its event’s type, and each answer with its asker and `ok` or the kind it failed as, never a payload. Progress handed to an asker leaves the system too, but in no step, so no step’s log lists it.',
    from: 'core-kernel parity, item 7',
    needs: BEHAVIOUR,
  },

  // ---- The door ----
  {
    id: 'door.load-asks',
    says: 'A load may say what it asks and of whom, `load(to, ASK, { from?, each?, args?, progress?, done })`, and the door makes it the work that asks. What `args` makes is the ask’s arguments, and is required unless the ask takes nothing; `progress` is handed what the answer reports while it is worked out; `done` is handed how the ask ended, its answer or its refusal, typed by the ask. A name, or an ask, the net does not have is refused at compile time.',
    from: 'legacy docs/api.md, loads; apack’s 23 loads, each of which asks another state',
    needs: { ...TYPES, exemplar: 2 },
  },
  {
    id: 'door.draft-edits',
    says: 'Wherever a handler gives a change it may give an edit of a draft instead, `{ data: (draft) => { … } }`, alone or with a move into a state that needs nothing given. The door copies the plain parts of the data, runs the edit and gives the kernel the fields it changed, each sharing every part the edit did not touch with the value it had, at any depth and without the stack; what is not plain is held as it is. An edit that gives something back or removes a field fails its handler. A draft’s fields are typed writable, so a list that was read, which is not, is not assigned into one, though it may be given as a field’s value beside it: a change takes what was read. An object that was read may be assigned, as a read-only object goes wherever a writable one does; it is frozen, so changing it in that edit fails the handler, and a later edit is handed a copy.',
    from: `${API}, data`,
    needs: { ...TYPES, exemplar: 2 },
  },
  {
    id: 'door.effect-held',
    says: 'An `effect` is a hold the door declares on its state. It runs after the step that enters the state, with the data the state was entered with, a way to raise an event of the state’s own, a signal, and `onExit` and `defer` for what to undo. Leaving the state aborts the signal, then undoes what it set up, last first, the cleanup it gave first of all. One that throws is undone at once and is a defect, and one that gives what is no function is a defect. A step has no signal and defers nothing.',
    from: `${API}, setup`,
    needs: { ...TYPES, exemplar: 2 },
  },
  {
    id: 'door.work-defers',
    says: 'Work is given `defer(fn)`: what it defers runs last first, and once, when the work ends or is dropped, whichever is first, and `defer` gives a way to take it back. A cleanup that throws fails the work, once every other has run; one that throws as the work is dropped, when nothing hears how it ends, is reported as a defect of its state.',
    from: `${API}, work`,
    needs: { ...TYPES, exemplar: 2 },
  },
  {
    id: 'door.entered-steps',
    says: '`entered` is a step of its state’s own, run once the step that entered the state has handled what it had. It may change the state’s fields and move. It runs on every entry, and not for a state left before its turn came. `setup` moves nowhere.',
    from: `${API}, setup`,
    needs: { ...TYPES, exemplar: 2 },
  },
  {
    id: 'door.children-typed',
    says: 'A shape may say what a state starts, `starts: { name: State | Each<State> }`, and a definition of that shape defines each of them and no other, as the state the shape says and one for each key where it says `Each`. Once any state of a shape says what it starts, one whose own shape says nothing starts nothing; only where no state of it says may any start any. A builder whose result is typed as the table the shape says, and holds another name besides, is not seen by the compiler, and starts that name too. `child(name, key)` then takes only a name started on this state or one above it, a key where it is one of many and none where it is one, and gives an address typed as that state, by the shape alone: in a net a `Started`, held apart from a name, and outside one the address as text, which carries the same types. What is told it, what work asks of it, with what and for what answer, and what `forward` hands it are held to what that state takes and answers, and what reading it gives to its value. What `child` gave beside text or a peer is refused, in a net or outside one, even where that state would take it. A system’s `sys.child(handle, name, key)` and a window’s `child(name, key)` are typed the same way, and so is what each reads.',
    from: `${API}, starts`,
    needs: TYPES,
  },
  {
    id: 'door.names-one-way',
    says: 'In a net a peer is told and asked by its name, as a state of the system is, and the name is resolved the same way; `{ peer }` is taken as well. What a definition says it can reach names every peer of its net and nothing else, so in a net with no peers it names none, and a name that is both a state of the system and a peer of it is refused. The compiler holds what it sees of the record, a state of the net in it included; a value wider than it sees is held at run time, where a name is a peer only if it is listed as `true`. A system runs no name as both, the states that states start included. Where a caller starts a state it is refused, and the start throws: a definition naming a state of the system or its own address as a peer, a state under the name of a peer or of one a running state’s definition says is a peer, and a peer under the name of a running state. A state another started is held to the same in the step that started it, and in each that changed it, since a state may be started again at the address another ran at: as the host takes that step it tells the runtime what the step changed that runs, and the runtime finds its definition through the `starts` of the states on its starter’s path. Its start was the step’s, so it is a defect, and the state a caller started that it runs under is stopped, with everything under it, before the host takes anything else; where one step makes several such stops, they are taken in the order the step changed what was refused under each. A tell or an ask a state makes of a peer under the name of a running state, one made in that same step included, reaches neither: a tell is a defect and an ask is `unavailable`. A state told by its address in the very step that started it is told before the system knows of it.',
    from: 'apack’s 44 `tell({ peer }, …)` and 10 `broadcast` sites',
    needs: TYPES,
  },
  {
    id: 'door.matches',
    says: '`Matches<T, C>` holds a state to a contract both ways: every event the contract names and no other but those it allows, with the same fields; every ask with the same arguments, answer, refusals and progress, and no other; and, where the contract says, what it reports and what it must be given. What does not match is said in a sentence naming each thing that differs. What is no state, a state that takes any event or answers any ask, and a contract of `any` or `never` are each said to be so, and never match. What the states a state starts report is no event of its contract.',
    from: 'legacy type-tests/matches.ts',
    needs: TYPES,
  },
  {
    id: 'door.package-types',
    says: 'The package gives the types a program reads a state by: `ShapeOf`, `EventsOf` and `AsksOf`, each exactly what the state declares, `AnyState`, `StateContract`, `Read`, `HandleOf`, `ChildOf` and `BoundTo`.',
    from: 'apack’s imports from the root entry',
    needs: TYPES,
  },

  // ---- Decided as the direction, and not yet as part of the first build ----
  {
    id: 'start.from-rows',
    says: 'A system started from the rows a crash left launches again what was in flight, by the same path a drain is recovered by.',
    from: `${RFC} §11.1`,
    proposed: 'Follows from the three rules; nobody has decided it is in the first build.',
  },
  {
    id: 'pause.holds-launches',
    says: 'While a state that pauses is active nothing under its parent is launched; what is in flight settles, and what the configuration has come to ask for is started when the state is left.',
    from: `${RFC} §11.3`,
    proposed: 'Decided as a rule and not scheduled.',
  },
  {
    id: 'schedule.owes-one-run',
    says: 'A schedule that is paused owes at most one run for each trigger when it resumes.',
    from: `${RFC} §11.4`,
    proposed: 'Decided as a rule and not scheduled.',
  },
]
