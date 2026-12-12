// The ledger of forms: every form the door accepts, its cell in the grid of RFC §6.6 (when it exists, what it owes),
// how it differs from any other form in the same cell, whether `graph/` reads it, and the exemplar that declares it.
// The check derives the door's forms from `door/index.ts` and counts declarations in wired `exemplars/*.ts` by syntax
// tree (never by word search), so a form added to the door without a row, a stale row, two undifferentiated forms in
// one cell, or a form no exemplar declares all fail `npm run check`.
import * as fs from 'node:fs'
import * as path from 'node:path'
import ts from 'typescript-6'

/** The rows and columns of the RFC §6.6 grid (what a state declares outside itself). */
export const GRID = {
  exists: ['while active', 'while a field asks, per key', 'when called', 'when asked'],
  owes: ['read: may drop', 'write: owed', 'hold: acquire and release', 'state'],
}

// Structural state keys on `Typed` that describe state shape rather than a behavioural form
const STRUCTURAL_KEYS = new Set(['data', 'initial', 'states'])
// AnswerScope helpers that construct an outcome rather than declaring an answer form
const ANSWER_SCOPE_HELPERS = new Set(['refuse'])

/**
 * Every form the door accepts.
 * - `kind`: `'key'` on `Typed` in `door/index.ts`, or `'call'` on `AnswerScope`.
 * - `exemplar`: an exemplar file wired in `exemplars/index.ts` that declares the form.
 * - `cell`: `null` for an in-system form (not declared outside the state), or one or more `{ exists, owes }` grid
 *   cells from `GRID`.
 * - `differs`: required for every pair of forms sharing a cell, naming how this form differs from each cell-mate.
 * - `graph`: whether `graph/` has to read this form and what it reads (what a new form costs the frozen analyser).
 */
export const FORMS = {
  on: {
    kind: 'key',
    is: 'Handles events sent to the state from outside or from peers and siblings',
    exemplar: 'listing.ts',
    cell: null,
    graph: { reads: true, note: 'walks handler bodies for moves, tells, raises, arms, calls and reports' },
  },
  internal: {
    kind: 'key',
    is: 'Handles events the state raised itself or received from its holds and children',
    exemplar: 'open-files.ts',
    cell: null,
    graph: { reads: true, note: 'walks internal handler bodies as step handlers' },
  },
  answers: {
    kind: 'key',
    is: 'Answers asks sent to the state, as a synchronous step or two-phase prepare/work/done',
    exemplar: 'library.ts',
    cell: { exists: 'when asked', owes: 'write: owed' },
    graph: { reads: true, note: 'walks synchronous answer steps and two-phase prepare/done steps' },
  },
  entered: {
    kind: 'key',
    is: 'Runs as a step when the state is entered, inside the entering move',
    exemplar: 'flow-runs.ts',
    cell: null,
    graph: { reads: true, note: 'walks entry step for moves, raises, tells, arms and calls' },
  },
  exit: {
    kind: 'key',
    is: 'Runs as a step when the state is left, inside the leaving move',
    exemplar: 'entity-opening.ts',
    cell: null,
    graph: { reads: true, note: 'walks exit step for tells, raises, reports and cancels' },
  },
  holds: {
    kind: 'key',
    is: 'Acquires an external resource while the state is active and releases it when left',
    exemplar: 'open-files.ts',
    cell: { exists: 'while active', owes: 'hold: acquire and release' },
    graph: { reads: true, note: 'walks acquired/failed steps and report calls from acquire' },
  },
  loads: {
    kind: 'key',
    is: 'Reconciled read work launched from data fields (or once without from), re-run on input change, reload or interval',
    exemplar: 'surface-data.ts',
    cell: [
      { exists: 'while a field asks, per key', owes: 'read: may drop' },
      { exists: 'while active', owes: 'read: may drop' },
    ],
    differs: {
      run: 'a load is launched again when what it is given changes, when a handler reloads it, and on its interval where it has one; a run is launched once on entry and may omit done',
      follows:
        'a load runs one-shot/reloaded/polled read work that settles once per launch; follows subscribes to a store/peer view that pushes ongoing row updates',
    },
    graph: { reads: true, note: 'walks args/each, work asks, and done/progress steps' },
  },
  follows: {
    kind: 'key',
    is: 'Subscribes to a named store or peer view while active and delivers each pushed update',
    exemplar: 'actions.ts',
    cell: { exists: 'while a field asks, per key', owes: 'read: may drop' },
    differs: {
      loads:
        'follows subscribes to a live view stream that pushes updates until unfollowed; loads launches request/response read work',
    },
    graph: { reads: true, note: 'reads feature/view/from and walks updated steps' },
  },
  run: {
    kind: 'key',
    is: 'Standing read work launched once when the state is entered and aborted when left',
    exemplar: 'listing.ts',
    cell: { exists: 'while active', owes: 'read: may drop' },
    differs: {
      loads:
        'a run is launched once when its state is entered and may leave out its done; a load is launched again on input change, reload or interval',
    },
    graph: { reads: true, note: 'walks work asks and optional done/progress steps' },
  },
  write: {
    kind: 'key',
    is: 'Owed work owned by a state that cannot be left until its work settles and done runs',
    exemplar: 'transaction.ts',
    cell: { exists: 'while active', owes: 'write: owed' },
    graph: { reads: true, note: 'walks args, work asks, and done/progress steps' },
  },
  calls: {
    kind: 'key',
    is: 'Named external work launched imperatively by handlers via call and cancelled via cancel',
    exemplar: 'staging.ts',
    cell: { exists: 'when called', owes: 'read: may drop' },
    differs: {
      arms: 'calls launches external async work or asks; arms schedules a clock timer owned by the state',
    },
    graph: { reads: true, note: 'walks work asks and done/progress steps, matching call/cancel sites' },
  },
  arms: {
    kind: 'key',
    is: 'Named clock timers armed and disarmed by handlers, firing expired when due',
    exemplar: 'staging.ts',
    cell: { exists: 'when called', owes: 'read: may drop' },
    differs: {
      calls: 'arms waits on the host clock with no external work; calls launches external async work',
    },
    graph: { reads: true, note: 'walks expired steps, matching arm/disarm sites' },
  },
  postpones: {
    kind: 'key',
    is: 'Holds named events or asks queued unhandled while the state is active',
    exemplar: 'transaction.ts',
    cell: null,
    graph: { reads: true, note: 'reads postponed event/ask names to track deferred handling' },
  },
  starts: {
    kind: 'key',
    is: 'Reconciles owned child states (single or per-key) from state data fields',
    exemplar: 'tabs.ts',
    cell: { exists: 'while a field asks, per key', owes: 'state' },
    graph: { reads: true, note: 'reads started child state definitions and connects child reports/tells' },
  },
  forward: {
    kind: 'call',
    is: 'Answers an ask by forwarding it as plain data to a peer or child state',
    exemplar: 'forwarding.ts',
    cell: null,
    graph: { reads: true, note: 'tracks forwarded ask targets and dynamic target uncertainty in graph/analyse.ts' },
  },
}

const isRefusedType = (node) =>
  ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && node.typeName.text === 'Refused'

const isUndefinedType = (node) => node.kind === ts.SyntaxKind.UndefinedKeyword

const isNonFormPropType = (node) => {
  if (node === undefined) return false
  if (ts.isParenthesizedTypeNode(node)) return isNonFormPropType(node.type)
  if (ts.isUnionTypeNode(node)) return node.types.every(isNonFormPropType)
  return isUndefinedType(node) || isRefusedType(node)
}

/**
 * Derives the door's accepted forms directly from `door/index.ts` via the TypeScript 6 parser:
 * - every non-structural, non-`Refused<...>` property key declared on `Typed` (recursing into local intersected
 *   helper type aliases such as `StartsKey`, `CallsKey`, `ArmsKey`, `LoadsKey` and any new helper added to `Typed`);
 * - every non-helper member declared on `AnswerScope` (currently `forward`).
 */
export function doorForms(root) {
  const file = path.join(root, 'door', 'index.ts')
  if (!fs.existsSync(file)) return { error: 'door/index.ts not found', keys: new Set(), calls: new Set() }
  const src = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  const localTypes = new Map()
  let typedNode
  let answerScopeNode
  for (const stmt of src.statements) {
    if (ts.isTypeAliasDeclaration(stmt)) {
      localTypes.set(stmt.name.text, stmt.type)
      if (stmt.name.text === 'Typed') typedNode = stmt.type
    } else if (ts.isInterfaceDeclaration(stmt)) {
      localTypes.set(stmt.name.text, stmt)
      if (stmt.name.text === 'AnswerScope') answerScopeNode = stmt
    }
  }
  if (typedNode === undefined) {
    return { error: 'door/index.ts declares no Typed type', keys: new Set(), calls: new Set() }
  }
  if (answerScopeNode === undefined) {
    return { error: 'door/index.ts declares no AnswerScope interface', keys: new Set(), calls: new Set() }
  }

  const keys = new Set()
  const visited = new Set()
  const collect = (node) => {
    if (node === undefined) return
    if (ts.isParenthesizedTypeNode(node)) {
      collect(node.type)
      return
    }
    if (ts.isIntersectionTypeNode(node) || ts.isUnionTypeNode(node)) {
      for (const member of node.types) collect(member)
      return
    }
    if (ts.isConditionalTypeNode(node)) {
      collect(node.trueType)
      collect(node.falseType)
      return
    }
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
      const name = node.typeName.text
      if (!visited.has(name) && localTypes.has(name)) {
        visited.add(name)
        collect(localTypes.get(name))
      }
      return
    }
    if (ts.isTypeLiteralNode(node) || ts.isInterfaceDeclaration(node)) {
      for (const member of node.members) {
        if ((ts.isPropertySignature(member) || ts.isMethodSignature(member)) && ts.isIdentifier(member.name)) {
          const name = member.name.text
          if (STRUCTURAL_KEYS.has(name)) continue
          if (ts.isPropertySignature(member) && isNonFormPropType(member.type)) continue
          keys.add(name)
        }
      }
    }
  }
  collect(typedNode)

  const calls = new Set()
  for (const member of answerScopeNode.members) {
    if ((ts.isPropertySignature(member) || ts.isMethodSignature(member)) && ts.isIdentifier(member.name)) {
      const name = member.name.text
      if (ANSWER_SCOPE_HELPERS.has(name)) continue
      if (ts.isPropertySignature(member) && isNonFormPropType(member.type)) continue
      calls.add(name)
    }
  }

  return { keys, calls }
}

/** Reads `STATE_KEYS` property names from `graph/tables.ts` by syntax tree. */
export function graphTableKeys(root) {
  const file = path.join(root, 'graph', 'tables.ts')
  if (!fs.existsSync(file)) return undefined
  const src = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  const keys = new Set()
  const unwrap = (expr) => {
    while (
      expr !== undefined &&
      (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr))
    ) {
      expr = expr.expression
    }
    return expr
  }
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'STATE_KEYS') {
      const init = unwrap(node.initializer)
      if (init !== undefined && ts.isObjectLiteralExpression(init)) {
        for (const prop of init.properties) {
          if ((ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) && ts.isIdentifier(prop.name)) {
            keys.add(prop.name.text)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(src)
  return keys
}

/** Reads the exemplar `.ts` filenames wired into `exemplars/index.ts` via relative imports. */
export function wiredExemplars(root) {
  const indexFile = path.join(root, 'exemplars', 'index.ts')
  if (!fs.existsSync(indexFile)) return { error: 'exemplars/index.ts not found', files: [] }
  const src = ts.createSourceFile(indexFile, fs.readFileSync(indexFile, 'utf8'), ts.ScriptTarget.Latest, true)
  const files = []
  for (const stmt of src.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const spec = stmt.moduleSpecifier.text
      if (spec.startsWith('./') && spec.endsWith('.ts')) {
        const base = spec.slice(2)
        if (!base.includes('/') && base !== 'host.ts' && base !== 'index.ts') files.push(base)
      }
    }
  }
  return { files }
}

const unwrapExpr = (expr) => {
  while (
    expr !== undefined &&
    (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr))
  ) {
    expr = expr.expression
  }
  return expr
}

const isStateBuilderExpr = (expr) => {
  const unwrapped = unwrapExpr(expr)
  if (unwrapped === undefined || !ts.isCallExpression(unwrapped)) return false
  const callee = unwrapExpr(unwrapped.expression)
  if (callee === undefined) return false
  if (ts.isIdentifier(callee) && callee.text === 'state') return true
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'state') return true
  // net.define('name')<Shape>()
  if (
    ts.isCallExpression(callee) &&
    ts.isPropertyAccessExpression(unwrapExpr(callee.expression)) &&
    unwrapExpr(callee.expression).name.text === 'define'
  ) {
    return true
  }
  return false
}

const isPropKey = (node) =>
  (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) || ts.isMethodDeclaration(node)) &&
  ts.isIdentifier(node.name)

/**
 * Counts declarations of each form across all wired exemplar files by syntax tree:
 * - key forms are counted only as keys of a state definition object literal passed to a state builder (`state()({...})`,
 *   `net.state()({...})`, `net.define(...)()({...})`, or a local const holding such a builder) or nested inside its
 *   `states: { ... }` table;
 * - call forms (such as `forward`) are counted only as call expressions inside an `answers` declaration of a state
 *   definition.
 */
export function exemplarDeclarations(root, forms = FORMS) {
  const wired = wiredExemplars(root)
  if (wired.error !== undefined) return { error: wired.error, hits: {} }
  const keyForms = new Set(
    Object.entries(forms)
      .filter(([, v]) => v.kind === 'key')
      .map(([k]) => k),
  )
  const callForms = new Set(
    Object.entries(forms)
      .filter(([, v]) => v.kind === 'call')
      .map(([k]) => k),
  )
  const hits = Object.fromEntries(Object.keys(forms).map((name) => [name, []]))

  for (const file of wired.files) {
    const full = path.join(root, 'exemplars', file)
    if (!fs.existsSync(full)) continue
    const src = ts.createSourceFile(file, fs.readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true)
    const at = (node) => `${file}:${src.getLineAndCharacterOfPosition(node.getStart(src)).line + 1}`

    // Collect local const bindings initialized to a state builder (e.g. `const define = state<Shape>()`)
    const localBuilders = new Set()
    const findBuilders = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isStateBuilderExpr(node.initializer)) {
        localBuilders.add(node.name.text)
      }
      ts.forEachChild(node, findBuilders)
    }
    findBuilders(src)

    const scanCallsInAnswers = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = unwrapExpr(node.expression)
        const name =
          callee !== undefined && ts.isIdentifier(callee)
            ? callee.text
            : callee !== undefined && ts.isPropertyAccessExpression(callee)
              ? callee.name.text
              : undefined
        if (name !== undefined && callForms.has(name)) {
          hits[name].push(`${at(node)} (call)`)
        }
      }
      ts.forEachChild(node, scanCallsInAnswers)
    }

    const scanStateLiteral = (lit) => {
      for (const prop of lit.properties) {
        if (!isPropKey(prop)) continue
        const name = prop.name.text
        if (keyForms.has(name)) hits[name].push(at(prop))
        if (name === 'states' && ts.isPropertyAssignment(prop)) {
          const table = unwrapExpr(prop.initializer)
          if (table !== undefined && ts.isObjectLiteralExpression(table)) {
            for (const sub of table.properties) {
              if (ts.isPropertyAssignment(sub)) {
                const subLit = unwrapExpr(sub.initializer)
                if (subLit !== undefined && ts.isObjectLiteralExpression(subLit)) scanStateLiteral(subLit)
              }
            }
          }
        }
        if (name === 'answers') scanCallsInAnswers(prop)
      }
    }

    const visit = (node) => {
      if (ts.isCallExpression(node) && node.arguments.length >= 1) {
        const callee = unwrapExpr(node.expression)
        const isBuilderCall =
          isStateBuilderExpr(callee) ||
          (callee !== undefined && ts.isIdentifier(callee) && localBuilders.has(callee.text))
        if (isBuilderCall) {
          const arg = unwrapExpr(node.arguments[0])
          if (arg !== undefined && ts.isObjectLiteralExpression(arg)) scanStateLiteral(arg)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(src)
  }

  return { files: wired.files, hits }
}

const cellsOf = (cell) => (cell === null ? [] : Array.isArray(cell) ? cell : [cell])

/** Every discrepancy between the ledger (`FORMS`), `door/index.ts`, `graph/tables.ts`, and `exemplars/`. */
export function formsProblems(root, forms = FORMS) {
  const problems = []

  // 1. Derive forms from door/index.ts and match against FORMS
  const door = doorForms(root)
  if (door.error !== undefined) {
    problems.push(door.error)
    return problems
  }
  const declaredNames = new Set(Object.keys(forms))
  for (const key of door.keys) {
    if (!declaredNames.has(key)) {
      problems.push(`door form '${key}' (on Typed in door/index.ts) has no row in tools/forms.mjs`)
    } else if (forms[key].kind !== 'key') {
      problems.push(`form '${key}' is on Typed in door/index.ts, so its ledger kind must be 'key'`)
    }
  }
  for (const call of door.calls) {
    if (!declaredNames.has(call)) {
      problems.push(`door form '${call}' (on AnswerScope in door/index.ts) has no row in tools/forms.mjs`)
    } else if (forms[call].kind !== 'call') {
      problems.push(`form '${call}' is on AnswerScope in door/index.ts, so its ledger kind must be 'call'`)
    }
  }
  for (const [name, row] of Object.entries(forms)) {
    if (row.kind === 'key' && !door.keys.has(name)) {
      problems.push(`ledger row '${name}' is not declared on Typed in door/index.ts`)
    } else if (row.kind === 'call' && !door.calls.has(name)) {
      problems.push(`ledger row '${name}' is not declared on AnswerScope in door/index.ts`)
    } else if (row.kind !== 'key' && row.kind !== 'call') {
      problems.push(`ledger row '${name}' has unknown kind '${String(row.kind)}'`)
    }
  }

  // 2. Validate row meanings, RFC §6.6 grid cells, cell-mate differentiation, and graph/ cost
  const seenMeanings = new Map()
  const byCell = new Map()
  const graphKeys = graphTableKeys(root)
  for (const [name, row] of Object.entries(forms)) {
    if (typeof row.is !== 'string' || row.is.trim() === '') {
      problems.push(`form '${name}': missing meaning ('is')`)
    } else {
      const normalized = row.is.trim().toLowerCase()
      const prior = seenMeanings.get(normalized)
      if (prior !== undefined) {
        problems.push(`form '${name}' has the same meaning as '${prior}'`)
      } else {
        seenMeanings.set(normalized, name)
      }
    }

    if (
      row.graph === undefined ||
      typeof row.graph.reads !== 'boolean' ||
      typeof row.graph.note !== 'string' ||
      row.graph.note.trim() === ''
    ) {
      problems.push(`form '${name}': must declare graph: { reads: boolean, note: string }`)
    } else if (graphKeys !== undefined && row.kind === 'key') {
      const inGraph = graphKeys.has(name)
      if (row.graph.reads && !inGraph) {
        problems.push(
          `form '${name}': ledger says graph/ reads it, but graph/tables.ts STATE_KEYS does not list '${name}'`,
        )
      } else if (!row.graph.reads && inGraph) {
        problems.push(
          `form '${name}': ledger says graph/ does not read it, but graph/tables.ts STATE_KEYS lists '${name}'`,
        )
      }
    }

    if (row.cell !== null) {
      const cells = cellsOf(row.cell)
      if (cells.length === 0) {
        problems.push(`form '${name}': cell must be null or one or more { exists, owes } grid entries`)
      }
      for (const cell of cells) {
        if (!GRID.exists.includes(cell.exists)) {
          problems.push(`form '${name}': unknown grid row '${String(cell.exists)}'`)
        }
        if (!GRID.owes.includes(cell.owes)) {
          problems.push(`form '${name}': unknown grid column '${String(cell.owes)}'`)
        }
        const key = `${cell.exists} | ${cell.owes}`
        if (!byCell.has(key)) byCell.set(key, [])
        byCell.get(key).push(name)
      }
    }
  }

  for (const [cellKey, members] of byCell) {
    if (members.length < 2) continue
    for (const member of members) {
      const differs = forms[member].differs
      for (const other of members) {
        if (other === member) continue
        if (typeof differs?.[other] !== 'string' || differs[other].trim() === '') {
          problems.push(
            `forms '${member}' and '${other}' share grid cell (${cellKey}) without '${member}' stating how it differs from '${other}'`,
          )
        }
      }
    }
  }

  // 3. AST-count declarations in wired exemplars
  const decls = exemplarDeclarations(root, forms)
  if (decls.error !== undefined) {
    problems.push(decls.error)
    return problems
  }
  const wiredSet = new Set(decls.files)
  for (const [name, row] of Object.entries(forms)) {
    const hits = decls.hits[name] ?? []
    if (typeof row.exemplar !== 'string' || !wiredSet.has(row.exemplar)) {
      problems.push(`form '${name}': named exemplar '${String(row.exemplar)}' is not wired in exemplars/index.ts`)
      continue
    }
    if (hits.length === 0) {
      problems.push(`form '${name}': no wired exemplar declares it`)
    } else if (!hits.some((hit) => hit.startsWith(`${row.exemplar}:`))) {
      problems.push(
        `form '${name}': named exemplar '${row.exemplar}' does not declare it (declared in: ${hits.join(', ')})`,
      )
    }
  }

  return problems
}
