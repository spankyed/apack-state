# Step replay on a database write conflict

Status: deferred, 2026-12-04. Not designed. This records why `apack-state` stops a system as `lost` on a database write
conflict (`WRITE_CONFLICT`) rather than replaying the step, what step replay would take, the trigger that brings it
back, and the 2026-12-04 writer census (`monorepo@513d7cc621`, `apack-state@c826230`) that supports the decision (linked
from `elmdb` v3 `docs/v3/api-decisions.md` §2). It is left out of [the plan](../plan.md) on purpose — deferred until
evidence asks for it, not declined on principle.

## Background

In `elmdb` v3 (on the `hardwood` storage kernel), `transact()` acquires the writer lazily: a step that writes nothing
never takes the writer lock. Reads before the unit's first write come from a tracked snapshot recording the key ranges
read (including point reads of absent keys and range scans). When the unit makes its first write (or at commit, under a
buffered-write design), `elmdb` refuses the unit with `EarsError('WRITE_CONFLICT')` if another OS process committed a
change to any key range the unit read since that snapshot. Once refused, the unit is poisoned: every later write in it
and its commit also refuse.

`apack-state`'s kernel knows a database only as `Transact` (`src/kernel.ts`): run once, keep the writes on return, undo
them on a throw. A write conflict arrives as a thrown `transact` — including when caught inside a nested `transact`,
inside a `run` declaring `failed`, inside `setup` or `run` on `start`, or inside cleanup work on `stop`, because unit
poisoning makes the outer step's `transact` refuse at commit. The kernel treats it as rows that could not be kept
(`status: 'lost'`): the system stops, every ask is answered (`failed`, `abandoned`, or `unavailable`), nothing the step
would have sent leaves, and it does not retry or replay (`checks/write-conflict-check.mts`).

## Why replay is deferred

Stopping on `WRITE_CONFLICT` with no retry is right under the premise that **a system's rows are written only by the
running app's process**. Under that premise, a write conflict from another OS process is a broken invariant, not a
routine race to retry.

The census below found **no** non-CLI runtime process writing `ears-db` alongside the running app, and identified
**three live CLI row writers** (`apack db exec`, `apack db repl --write`, `apack db script`) plus one dormant
unguarded dev script (`packages/server/scripts/db/database.ts`) as the only external writers that can violate that
premise. Restoring the single-writer-process invariant in `monorepo` (routing live CLI writes through the running app
instead of writing directly to `ears-db`, and deleting or gating the dormant script — owed in `monorepo`) keeps
stopping on `WRITE_CONFLICT` safe without adding replay machinery to `apack-state`.

## What step replay would take

Not designed. Replaying a step after a `WRITE_CONFLICT` would require rolling back every in-memory mutation the step
made before its outer `transact` threw, then running its handlers again against fresh rows:

- **In-memory state rollback:** snapshot or undo every state's `at`, `data`, drafts, and restarted/changed sets touched
  during the step before the conflict poisoned the unit.
- **Timers and imperative/standing bookkeeping:** undo `arms` armed or disarmed, `calls` started or cancelled,
  concurrency slot reservations, and standing `starts`/`follows`/`loads` matched during the step (without firing
  `onExit`/`defer` cleanups for states whose entry is being replayed, or cleanly running and re-running them).
- **Held output and logs:** discard every queued answer, progress update, tell, peer tell, broadcast, and `StepLog`
  entry accumulated during the conflicted attempt so nothing leaks or duplicates on retry.
- **Retry policy and non-idempotent boundaries:** bound replay attempts (stopping as `lost` once exhausted), and define
  behaviour for `setup` or synchronous `run` bodies that performed non-transactional side effects (registering external
  listeners, mutating closures, acquiring host resources) before hitting the conflict.

## Trigger that brings it back

**A process other than the running app writing rows a system's steps read while the app runs.**

If `apack` ever introduces a legitimate concurrent writer process that commits live rows read by running systems (or
decides that live direct CLI writes must remain supported without going through the running app), stopping the system
as `lost` would stop the app on routine work and step replay must be revisited.

---

## Writer census (2026-12-04)

Audited at `monorepo@513d7cc621` (all `packages/*`, `scripts/*`, `drive/*`), `apack-state@c826230`, and sibling
workspaces (`apack-community`, `apack-git`, `apack-link`, `apack-terminal`, `default-setup`).

Per profile (`packages/apack-sdk/src/utils/paths.ts:17-45`), `apack` has two `elmdb` databases:

1. **`ears-db/`** (`paths.lmdb`): primary app database holding host rows (`AppState-app`, `Settings-app`,
   `AppliedContent-<packId>`), SDK/pack entities (`Flow`, `Node`, `Action`, `Prompt`, `Document`, `Collection`, `Note`,
   `Thread`, `Message`, `Block`, `BlockText`, `MessageText`, `ToolEntry`, `Artifact`, `Terminal`, `BrowserTab`,
   `BrowserBookmark`), relations, roles, indexes, schema, and `projection:*` cursors.
2. **`run-history/`** (`paths.runHistory`): separate `elmdb` database holding `RunNode` rows (`_RUN_HISTORY_SCHEMA`,
   `packages/apack-sdk/src/services/run-history.ts:147-156`), never covered by the app engine's `transact`.

`secrets.json`, `installed-packs.json`, `media/`, `terminal-recordings/`, and `pack-data/` are non-`elmdb` files.

### Cross-process writers

| Writer / Process | Process model & gate | Call site (`file:line`) | Rows / DB written | Read by a step? | Classification |
|---|---|---|---|---|---|
| **API server process** (`packages/server`) | Single Electron `UtilityProcess` per `userDataDir`, gated by `SingleInstanceApp` (`packages/main/src/modules/SingleInstanceApp.ts:14-25`) + `app.lock` (`packages/apack-host/src/database/running.ts:101`) + awaited exit on restart (`packages/main/src/modules/api-server/process-manager.ts:237-263`) | Open: `packages/server/src/runtime/index.ts:123,131` -> `packages/apack-host/src/database/open.ts:26,65,103`. Boot checks `assertNoDatabaseWriter` (`runtime/index.ts:191`). | `ears-db/` and `run-history/` | Yes (owns all backend systems) | **The running app's process** (intended sole writer) |
| **`apack db exec <code>`** | **Separate OS process.** Opens with `changes: 'rows'` (`target.ts:76-81`): checks `assertNoDatabaseWriter` (`target.ts:97`), takes **no** `db-write.lock`, **allows running app** (`target.ts:101-107`) | Open: `packages/apack-cli/src/commands/db/code.ts:36` -> `target.ts:109` -> `open.ts:170`. Write: `code.ts:38` -> `packages/apack-sdk/src/database-console/index.ts:230` (`transact`). Settings guard: `open.ts:176` -> `settings-rule.ts:35-55`. | `ears-db/`: arbitrary entities, relations, roles, `Settings-app`, `AppState-app`, `AppliedContent-*` | **Yes** — any system reading those rows | **Live external writer — owed fix in `monorepo`** |
| **`apack db repl --write`** | **Separate OS process.** Same `changes: 'rows'` live access; auto-reopens on schema change / `DATA_REPLACED` (`repl.ts:50-56`) | Open: `packages/apack-cli/src/commands/db/repl.ts:30-31,54` -> `target.ts:109` -> `open.ts:170`. Write: `repl.ts:33,46,56` -> `runTransactionCode` (`database-console/index.ts:230`). | `ears-db/`: arbitrary rows | **Yes** — any system reading those rows | **Live external writer — owed fix in `monorepo`** |
| **`apack db script <file>`** (default mode, no `--read-only`/`--admin`) | **Separate OS process.** Same `changes: 'rows'` live access; strips `admin`/`database` via `withoutAdmin` (`target.ts:142-152`) | Open: `packages/apack-cli/src/commands/db/script.ts:124-125` -> `target.ts:109` -> `open.ts:170`. Write: `script.ts:132,136` invokes script with writable `db.ears`. | `ears-db/`: arbitrary rows | **Yes** — any system reading those rows | **Live external writer — owed fix in `monorepo`** |
| **Dormant dev helper** (`packages/server/scripts/db/database.ts`) | **Separate OS process** if manually imported (0 callers today). **No** `assertNoDatabaseWriter`, `findRunningApp`, or `db-write.lock`. | `packages/server/scripts/db/database.ts:13` -> `packages/server/src/runtime/index.ts:106,123,131` (`engine.admin.declare`, `history.stopActive`, `history.prune` on import) | `ears-db/` (schema + script writes) & `run-history/` (`RunNode`) | **Yes** if run against live `userDataDir` | **Unguarded dormant writer — owed delete or gate in `monorepo`** |
| **`apack db reset --force`** | **Separate OS process.** `changes: 'all-rows'`: holds `db-write.lock` (`target.ts:99`) so no new app boots, allows already-running app (`target.ts:78-79,102`) | `packages/apack-cli/src/commands/db/destructive.ts:79,99,102` -> `open.ts:125-126` (`database.reset()`) and `db.admin.clear()` | `run-history/` (all rows) & `ears-db/` (all rows) | Yes — all systems | **Replace fence (`DATA_REPLACED`)** — kept apart from `WRITE_CONFLICT`; adopted by `apack-host` |
| **Offline-gated CLI writers**: `apack db import --force`, `clear-settings --force`, `script --admin` | **Separate OS process.** `changes: 'everything'`: holds `db-write.lock` (`target.ts:99`) and **refuses if `findRunningApp()` is non-null** (`target.ts:101-107`) | `destructive.ts:148,163` (`clear-settings`); `destructive.ts:191,224-226` -> `backup/index.ts:182,196` (`import` `replaceWith`); `script.ts:124-125,136` (`--admin`) | `ears-db/` & `run-history/` | No (cannot run concurrently with the app) | Offline-only (safe) |
| **In-app backup / restore / reset** (`services.appData`) | Same OS process (`packages/server`), serialized by `exclusive()` + `settings.whileReplacingData()` | `packages/apack-host/src/services/app-data.ts:50-61` (`reset`), `:84-100` (`importBackup` -> `backup/index.ts:182,196`), `:82-83` (read-only export backup) | `ears-db/` & `run-history/` (full clear/replace) | Yes — emits `DATA_REPLACED` on `HOST.bus` (`services/index.ts:80`) | Same process + replace fence (not a cross-process conflict) |
| **Read-only CLI & backups**: `apack db query`, `repl` (default), `script --read-only`, `inspect`, `export`, `runs`, `backup`, `backup verify`; `apack pack` read-only settings | Separate OS process, `readOnly: true` (and `apack db backup` also holds `db-write.lock` and refuses running app at `backup.ts:32-34`) | `code.ts:36`, `repl.ts:30`, `script.ts:124`, `inspect.ts:112`, `export.ts:36`, `runs.ts:51`, `backup.ts:32-56`, `backup-verify.ts:22-35`, `apack-host/src/database/settings.ts:13-22` | None (read-only) | N/A | Read-only (cannot conflict) |
| **Settings adopted from another process** (`onFoundElsewhere` / `changedElsewhere`) | Same OS process (`packages/server`): debounced 250 ms timer (`ELSEWHERE_REFRESH_MS`, `services/index.ts:31,84-146`) reacting to external commits | `packages/apack-host/src/services/index.ts:91-121,138-146` (`onFoundElsewhere`, `adoptStored`, `engine.admin.changedElsewhere`, `runHistory.engine.admin.changedElsewhere`, `projections.catchUp`, `DATA_CHANGED_ELSEWHERE`); `app-data.ts:67-81` (`replacedElsewhere`, `adoptReplacement`, `secretsStore.changedElsewhere` for `secrets.json`) | Not a separate writer process: adopts `Settings-app` written by the live CLI writers above (or adopts a `reset --force` replacement). Note `SettingsStore.get()` (`settings/be/store.ts:51-55`) reads `Settings-app` live from `ears-db` on every call, even before the 250 ms debounce fires. | Yes — `Settings-app` is read by `settingsSystem`, `codeSystem`, `commitSystem`, `terminalSystem`, `brainSystem`, `actionsSystem`, `threadsSystem`, `logsSystem`, `databaseSystem` | Consumer/adopter of the CLI writers above (and of `reset --force`'s replace fence); removing live direct CLI writes removes live external `Settings-app` mutations |
| **Electron `main`/`preload`/`renderer`, terminal broker, agent subprocesses, sidecars, sibling repos** | Separate OS processes (`main`, renderer windows, Rust `apack-terminal` broker, `claude`, `codex app-server`, MCP servers, `@apackdev/git`, `rg`, `ssh`, `SpeechHelperProcess`, `apack-community`, `apack-link`) | Audited across `packages/{main,preload,renderer}`, `apack-host/src/broker/`, `default-setup/src/features/code/be/services/{claude-code,codex}/`, and sibling workspaces | None — zero `elmdb` imports or database opens | N/A | Confirmed non-writers |

### `WRITE_CONFLICT` vs. `DATA_REPLACED` (host-level distinction)

Two `elmdb` failure codes can arrive at `apack-state` as a thrown `transact`:

- **`WRITE_CONFLICT`**: a unit's tracked reads changed in another OS process before its first write. Under the
  single-writer-process premise, this is a broken invariant.
- **`DATA_REPLACED`**: the database was cleared or replaced (`apack db reset --force` or a restore). `apack-host`
  adopts the replacement in `replacedElsewhere()` (`packages/apack-host/src/services/app-data.ts:67-81`) and broadcasts
  `DATA_REPLACED` on `HOST.bus` (`services/index.ts:80`); it is not a stale read.

Every existing doc and check in `apack-state` treats every failed commit uniformly as *"rows could not be kept"*
(`status: 'lost'`):

- Docs: `docs/design.md` (lines 367, 458-468), `docs/guarantees.md` (lines 12, 27, 271), `docs/api.md` (line 267).
- Kernel and checks: `src/kernel.ts` (`lost()`, lines 3457-3491, 3682-3695), `checks/rows-check.mts` (lines 476-555),
  `checks/log-check.mts` (lines 387-435), `checks/peers-check.mts` (lines 550-595), `checks/unsaid-check.mts` (lines
  818-865), `checks/inspect-edges-check.mts` (lines 740-776).

Keeping the kernel agnostic of database error codes is deliberate: both codes stop the system cleanly as `lost` with
nothing leaving, and what differs is how `apack-host` responds after the stop (adopting a replacement on `DATA_REPLACED`
vs. treating `WRITE_CONFLICT` as an unexpected external writer).

---

## Separate finding: in-process writers outside steps

Inside the single `packages/server` process, `apack-state`'s `transact(fn)` is synchronous on Node's single JavaScript
thread. Therefore **no in-process writer can interleave between a step's first read and its first write, and none of
the writers below can cause `WRITE_CONFLICT`.**

However, the census found five groups of in-process writers in `monorepo` that commit rows to `ears-db` (or
`run-history`) **outside** any synchronous `apack-state` step (after `await`, in detached promise chains, in
`setTimeout`/socket callbacks, in background catch-up loops, or over off-bus Control RPC), mutating rows that running
systems read between steps or across `await`s. *(Baseline note: `createBus` at `packages/apack-host/src/bus/bus.ts:336,428`
accepts `transact?: Transact`, but `createAppBus` at `packages/apack-host/src/bus/app.ts:17-45` does not yet pass it.)*

### 1. Projections' catch-up loop

- **Writers:** `packages/apack-sdk/src/runtime/projections.ts:162-184` (`pass()` yields with `setTimeout(0)` at `:181`
  and runs `engine.admin.transactWithoutHook(() => chunk(...))` at `:168`, calling `setCheckpoint` at `:54` and
  `projection.apply(ids)` at `:109,131`; triggered asynchronously from `beforeCommit` via `queueMicrotask` at `:209`,
  from `refreshAfterBurst` at `packages/apack-host/src/services/index.ts:120`, and from boot/`appData`). The active
  projection is `noteProjections.references` (`packages/default-setup/src/features/notes/be/projections.ts:11-22` ->
  `notes/be/repository/link-utils.ts:29-60`).
- **Rows written:** `Note.linkTargets`, `Note --REFERENCES--> Note` relations, and `projection:default-setup/notes:references`
  checkpoint.
- **Systems and views reading those rows:**
  - `notesSystem` (`packages/default-setup/src/features/notes/be/system.ts`: `answers.DELETE_NOTE` `:150` reads incoming
    `REFERENCES`; `PERMANENTLY_DELETE_NOTE` `:219`, `EMPTY_TRASH` `:223`, and `run` `:36` read `REFERENCES` via
    `noteCommands.delete` at `notes/be/repository/commands.ts:293`; `CREATE_NOTE` `:63,71`, `UPDATE_NOTE` `:77,109,113`,
    `DELETE_NOTE` `:129,134,159,175`, and `on.VIEW_NOTE` `:45` read full `Note` rows including `linkTargets`).
  - `noteViews.note` (`packages/default-setup/src/features/notes/be/views.ts:12`), `databaseViews.schema`
    (`database/be/views.ts:8`), `applicationSystem` (`answers.ENTITY_EXISTS`, `apack-host/src/features/application/be/system.ts:107`).

### 2. `host/packs` async chains (and off-bus Control RPC `dev.reload` / `dev.install`)

- **Writers:**
  - Detached async chains spawned from `packsSystem` `on` handlers (`packages/apack-host/src/features/packs/be/system.ts`:
    `handleInstall` `void (async () => {})()` `:202` for `INSTALL_PACK`/`REPLACE_PACK`, `on.RESTORE_PACK` `:449`,
    `on.UNINSTALL_PACK` `:506`, `on.UPDATE_APP_PACK` `:541`, `on.UPDATE_PACK` `:607`, and `on.TOGGLE_PACK_ENABLED`
    disable `afterStop` callback `:714-730` -> `packs/runtime/lifecycle.ts:22-64,117-186`).
  - Off-bus Control RPC handlers `dev.reload` and `dev.install` (`packages/server/src/transport/control-rpc.ts:501-526`
    -> `packages/server/src/transport/tool-server.ts:145-155` -> `packs/runtime/reload.ts:82-164` and `dev-install.ts:20-51`).
  - Both invoke `engine.admin.declare` (`apack-host/src/database/open.ts:78`), `onInit` (`default-setup/src/features/hooks.ts:26`
    `foldStrandedMessageText`), `runPackMigrations` (`apack-host/src/migrations/index.ts:30,98`), `applyPacks`
    (`apack-host/src/packs/runtime/apply.ts:125-204` -> `app-state/index.ts:104`, `app-state/applied-content.ts:109`,
    `apack-sdk/src/content/*-applier.ts`), and on teardown `runShutdownHooksForKey` (`hooks.ts:36` -> `runHistory.stopActive()`).
- **Rows written:** schema metadata, `AppState-app` (`packVersions`, `failedAgainst`), `AppliedContent-<packId>`,
  `Message`/`MessageText`/`HAS_MESSAGE_TEXT`, pack content entities (`Flow`, `Node`, `Action`, `Prompt`, `Document`,
  `Collection`, `Note` + relations/roles), and `RunNode` in `run-history/`.
- **Systems and views reading those rows:**
  - `packsSystem` (`apack-host/src/features/packs/be/system.ts:62,284,288,394,408` reads `AppliedContent`).
  - `applicationSystem` (`apack-host/src/features/application/be/system.ts:18,47,62,78,91,95,102,107` reads `AppState`,
    `Document`, and arbitrary entity IDs; `bus/app.ts:35` reads `AppState`).
  - `flowsSystem` (`flows/be/system.ts:78-145`) and `flowViews` (`flows/be/views.ts:10,12`), `brainSystem`
    (`brain/be/system.ts:23,27-28,218-219,242,283-296,335-351`), `flowState` (`brain/be/flow-system.ts:72,133-168,406-407,567,693`),
    `stepState` (`brain/be/step-system.ts:41,49`).
  - `actionsSystem` (`actions/be/system.ts:45,113`, `actionViews`), `promptsSystem` (`prompts/be/system.ts:42,111`,
    `promptViews`), `codeSystem` children (`code/be/features/actions.ts:12,18`, `code/be/features/prompts.ts:12,18`).
  - `librarySystem`/`libraryViews`, `notesSystem`/`noteViews`, `threadsSystem`/`threadViews`, `databaseSystem`
    (`database/be/system.ts:43-44,48,60-61,71,153`) and `databaseViews.schema`.

### 3. `code` async chains and terminal broker callbacks

- **Writers:**
  - `Settings-app`: detached `void testCli(...).then(...)` in `runTestCliProvider` (`packages/default-setup/src/features/code/be/system.ts:97-113`,
    write at `:109`) and async `answers['commit.TRUST_REPOSITORY']` after `await repo.readTrust()` (`code/be/features/commit.ts:1053-1063`,
    write at `code/be/services/app-git-repository.ts:50`), both via `featureSettings.forFeature('code').set` ->
    `apack-host/src/features/settings/be/store.ts:115`.
  - `Terminal`: broker socket `onExit` / `onEvent` callbacks (`code/be/services/terminal.ts:322,358-395,901`;
    `code/be/features/terminal.ts:136`) and async `answers`/`run` after `await` (`code/be/features/terminal.ts:276-314,375-388`
    -> `code/be/services/terminal.ts:339,490,936,951,1157,1162` -> `code/be/repository/index.ts:78-154`).
- **Rows written:** `Settings-app` (`data.features['default-setup/code'].cliPaths` and `.trustedRepositories`) and
  `Terminal` rows (`title`, `shell`, `cwd`, `cols`, `rows`, `session`, `target`, trash state).
- **Systems and views reading those rows:**
  - For `Settings-app`: `settingsSystem` (`apack-host/src/features/settings/be/system.ts:145-274`), `codeSystem`
    (`code/be/system.ts:107,351-352,471,560`), `commitSystem` (`code/be/features/commit.ts:29,1014`), `terminalSystem`
    (`code/be/features/terminal.ts:144,377`; `services/terminal.ts:298,439,510,516,994,1036,1089`), `brainSystem`
    (`brain/be/system.ts:43,184,226,243`), `actionsSystem` (`actions/be/system.ts:43`), `threadsSystem`
    (`threads/be/system.ts:71`), `logsSystem` (`logs/be/system.ts:40,55,71`), `databaseSystem`
    (`database/be/system.ts:96`), and `databaseViews.schema`.
  - For `Terminal`: `terminalSystem` (`code/be/features/terminal.ts:381` -> `services/terminal.ts:1087` `terminalQueries.all()`),
    `databaseViews.schema`, `applicationSystem` (`answers.ENTITY_EXISTS`).

### 4. `library` async chains

- **Writers:** `librarySystem` async `answers` writing after `await` (`packages/default-setup/src/features/library/be/system.ts`:
  `UPDATE_SYMLINK_PATH` `:164-176` writing at `:174` after `await fs.stat` at `:169`; `DELETE_ITEMS` `:152-155` ->
  `library/be/services/library.ts:238-243`; `MOVE_ITEMS` `:156-159` -> `library/be/services/library.ts:257-264`, calling
  `library/be/repository/commands.ts:243-280,318-339` and `apack-sdk/src/repositories/document-repository.ts:241-253`).
  *(A dormant vector embedding writer also exists at `packages/apack-sdk/src/services/embeddings.ts:20-35`, writing
  after `await inference.embedMany`, referenced by `library/be/search-index/repository.ts:74-76`.)*
- **Rows written:** `Document`, `Collection` (`symlinkPath`, `name`, `displayOrder`), and `CONTAINS` / `PARENT_OF`
  relations (plus dormant `IndexedDoc` embeddings).
- **Systems and views reading those rows:**
  - `librarySystem` (`library/be/system.ts:99,115,119,123,128,140-141,145,158,177,180`) and `libraryViews`
    (`library/be/views.ts:12-20`).
  - `applicationSystem` (`apack-host/src/features/application/be/system.ts:47,62,91,102,107` via `commandsFromDocuments()`
    and `ENTITY_EXISTS`).
  - `databaseViews.schema`.

### 5. `brain` async flow steps, actions, streaming timers, and ad-hoc listeners

- **Writers:**
  - Async `action` and `transform` steps executed from `stepState` `states.executing.run: async`
    (`packages/default-setup/src/features/brain/be/step-system.ts:73-179` -> `execute-step.ts:62-74` ->
    `extensions/steps/{action,transform}/runtime.ts` -> `sandbox.ts:22-27`), invoking `services.chat.*`,
    `services.artifact.*`, `services.threads.updateChatState`, `services.repository.{threadCommands,chatCommands}.*`,
    `services.onboarding.complete()` (`onboarding-helpers.ts:86` -> `apack-host/src/services/onboarding.ts:10`),
    `services.settings.set(...)` (`onboarding/steps/handle-projects-step.ts:37,40`, `onboarding-helpers.ts:126`,
    `codex/handle-directory-select.ts:32`, `claude-code/_helpers/thread-context.ts:177`), and `services.library.*` after
    `await`ing CLI streams, inference, git, or filesystem work.
  - `setTimeout`-driven streaming writers spawned by Claude Code / Codex actions: `createStreamWriter`
    (`content/actions/claude-code/_helpers/stream-writer.ts:122-135`), `createThinkingWriter`
    (`thinking-writer.ts:97-130`), and stream-event callbacks in `createToolActivityWriter`
    (`tool-activity-writer.ts:133-260`).
  - Fire-and-forget ad-hoc listeners in `services.brain.listen` (`brain/be/services/brain.ts:118-140`, called from
    `brain/be/system.ts:165`).
- **Rows written:** `Thread`, `Message`, `Block`, `BlockText`, `MessageText`, `ToolEntry`, `Artifact` (and relations
  `CONTAINS`, `HAS`, `HAS_BLOCK`, `HAS_TEXT`, `HAS_MESSAGE_TEXT`, `HAS_ENTRY`, `COMPACTS`, `FORKED_FROM`),
  `Settings-app`, `AppState-app` (`hasOnboarded`), and any target rows written by user/pack actions.
- **Systems and views reading those rows:**
  - `threadsSystem` (`packages/default-setup/src/features/threads/be/system.ts:89,122,130,147,197,238,304,306,310,454,461,477`)
    and `threadViews` (`threads/be/views.ts:10-37`, followed by `threads/fe/state.ts:960-1060,2082-2100`).
  - All `Settings-app` readers listed in §3 above (`settingsSystem`, `codeSystem`, `commitSystem`, `terminalSystem`,
    `brainSystem`, `actionsSystem`, `threadsSystem`, `logsSystem`, `databaseSystem`).
  - All `AppState-app` readers listed in §2 above (`applicationSystem`, `createAppBus` `CLIENT_CONNECTED`).
  - `databaseViews.schema`, `applicationSystem` (`answers.ENTITY_EXISTS`).

*(Note: `databaseSystem` `answers.EXECUTE_TRANSACTION` at `packages/default-setup/src/features/database/be/system.ts:44`
-> `apack-sdk/src/database-console/index.ts:230` executes its `transact(() => body())` synchronously before returning,
though wrapped in an `async` helper; and boot/shutdown/`services.appData` replacement run outside the bus or under the
replace fence.)*

These in-process non-step writers do not threaten `WRITE_CONFLICT` safety, so they do not alter `apack-state`'s
decision to defer step replay. Whether and how they should be reconciled with step boundaries is a question for
`apack`'s design, not `apack-state`'s.
