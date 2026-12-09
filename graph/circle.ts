// What a follow's `updated` and a load's `done` and `progress` set of the fields the declaration is asked from, for
// `@apackdev/state/graph`. The kernel reports as a circle a step that asks again a declaration whose delivery it
// heard, while the state that declares it stays active, keeps what the step changed, and asks it nothing again until
// a later step asks it for something else: the declaration would otherwise be asked again by what it delivered,
// without end. The door refuses it where its types prove it; this reads it where it is written, which says more than
// the types where a cast, `any`, an optional field, a draft edit the types do not follow or a declaration for each key
// stands between. It reads the handler of the delivery alone: an event that handler raises, handled in the same step,
// and a second declaration whose delivery asks this one again are the kernel's to report.
//
// A circle read as written is a defect: a field the declaration is surely asked from, set by what a handler surely
// returns or surely writes of its draft, where it surely stays, and an `args` that asks for something whatever it is
// given. One that may be is uncertain, and says what could not be read: a `from` that may name a field or not, a
// change of a type that says no more than that a field may be set (`any`, an optional field, an index signature, a
// draft handed on), a move that may stay, and an `args` whose type does not say. A declaration with no `args` asks for
// the same whatever its fields hold, and one whose `args` may ask for nothing asks nothing again for a value it gives
// nothing for, so neither is read for a circle; nor is the field `each` names, which says which keys are asked for and
// asks none of them for anything else. A declaration for each key whose change sets a field it is asked from is a
// circle only where the change surely leaves the field `each` names alone: one that may set it may drop the key it was
// delivered for, which asks that key nothing again, so it is uncertain.
import type * as TS from 'typescript'
import { endsOf, isUnreached, neverReturns } from './flow.ts'
import { flattenObjectLiteral, isWritten, literalOf, typesAsHeld, type SpreadCache } from './literal.ts'
import { members, shown, symbolOfExpr, unwrapAssertions, writtenKey, type GraphEnv } from './types.ts'

/** Every field, where what is read may name any. */
const ANY = 'any'
type Fields = ReadonlySet<string> | typeof ANY

/** The fields a declaration is asked from: those it surely is, and those it may be, which hold the sure ones. */
export interface Asked {
  readonly sure: ReadonlySet<string>
  readonly maybe: Fields
  /** What made a field one it may be asked from rather than one it surely is. */
  readonly why?: string
}

const NONE: Asked = { sure: new Set(), maybe: new Set() }

const union = (a: Fields, b: Fields): Fields => (a === ANY || b === ANY ? ANY : new Set([...a, ...b]))
const has = (fields: Fields, field: string): boolean => fields === ANY || fields.has(field)

/** Both: what either may be asked from, and only what both surely are. */
const either = (a: Asked, b: Asked): Asked => {
  const why = a.why ?? b.why
  return {
    sure: new Set([...a.sure].filter((field) => b.sure.has(field))),
    maybe: union(a.maybe, b.maybe),
    ...(why === undefined ? {} : { why }),
  }
}
/** All of them: what each is asked from. */
const all = (a: Asked, b: Asked): Asked => {
  const why = a.why ?? b.why
  return {
    sure: new Set([...a.sure, ...b.sure]),
    maybe: union(a.maybe, b.maybe),
    ...(why === undefined ? {} : { why }),
  }
}
const maybeAny = (why: string): Asked => ({ sure: new Set(), maybe: ANY, why })

/** The fields a type of a list of fields names: surely those every list it may be names in a place of its own. */
const listOfType = (env: GraphEnv, type: TS.Type, node: TS.Node): Asked => {
  const { ts, checker } = env
  const why = `${shown(node)} is of type ${checker.typeToString(type)}, which may name other fields than it does`
  let read: Asked | undefined
  for (const m of members(type)) {
    let one: Asked
    if (m.flags & env.flags.empty) one = { sure: new Set(), maybe: new Set(), why }
    else if (m.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return maybeAny(`${shown(node)} is typed any`)
    else if (checker.isTupleType(m)) {
      const target = (m as TS.TypeReference).target as TS.TupleType
      const fixed = !(target.combinedFlags & (ts.ElementFlags.Variable | ts.ElementFlags.Optional))
      one = { sure: new Set(), maybe: new Set() }
      for (const element of checker.getTypeArguments(m as TS.TypeReference)) {
        const names = members(element)
        if (!names.every((name) => name.isStringLiteral())) return maybeAny(why)
        const fields = names.map((name) => (name as TS.StringLiteralType).value)
        one = all(one, {
          sure: new Set(fixed && fields.length === 1 ? fields : []),
          maybe: new Set(fields),
          ...(fixed && fields.length === 1 ? {} : { why }),
        })
      }
    } else if (checker.isArrayLikeType(m)) {
      const element = checker.getIndexTypeOfType(m, ts.IndexKind.Number)
      const names = element ? members(element) : []
      if (!names.length || !names.every((name) => name.isStringLiteral())) return maybeAny(why)
      one = { sure: new Set(), maybe: new Set(names.map((name) => (name as TS.StringLiteralType).value)), why }
    } else return maybeAny(why)
    read = read ? either(read, one) : one
  }
  return read ?? NONE
}

/** What each list written out names, once it has been read. */
const listsRead = new WeakMap<TS.Node, Asked>()

/** The fields a `from` names: written out, a list or `?:` of them, or as its type says. */
const fromOf = (env: GraphEnv, cache: SpreadCache, node: TS.Node): Asked => {
  const { ts } = env
  const cur = unwrapAssertions(ts, node)
  if (!cur) return NONE
  if (ts.isConditionalExpression(cur)) {
    const read = either(fromOf(env, cache, cur.whenTrue), fromOf(env, cache, cur.whenFalse))
    return { why: `${shown(cur)} may name one list of fields or another`, ...read }
  }
  const written = literalOf(env, cur, cache)
  if (written && ts.isArrayLiteralExpression(written)) {
    const known = listsRead.get(written)
    if (known) return known
    // A list spread into itself is not known, and one spread in more than once is read once
    listsRead.set(written, maybeAny(`${shown(written)} is spread into itself`))
    let read: Asked = NONE
    for (const element of written.elements) {
      if (ts.isOmittedExpression(element)) continue
      if (ts.isSpreadElement(element)) {
        const spread = fromOf(env, cache, element.expression)
        read = all(read, spread)
        continue
      }
      const key = writtenKey(env, element)
      read = all(
        read,
        key === undefined ? fieldOf(env, cache, element) : { sure: new Set([key]), maybe: new Set([key]) },
      )
    }
    listsRead.set(written, read)
    return read
  }
  const types = typesAsHeld(env, cur, cache)
  const type = types?.length === 1 ? types[0]! : env.checker.getTypeAtLocation(cur)
  return listOfType(env, type, cur)
}

/** The field a name says: written out, or of a type of one field's name. */
const fieldOf = (env: GraphEnv, cache: SpreadCache, node: TS.Node): Asked => {
  const key = writtenKey(env, node as TS.Expression)
  if (key !== undefined) return { sure: new Set([key]), maybe: new Set([key]) }
  const type = env.checker.getTypeAtLocation(node)
  const names = (typesAsHeld(env, node, cache) ?? members(type)).filter((m) => !(m.flags & env.flags.empty))
  if (names.length && names.every((name) => name.isStringLiteral())) {
    const fields = names.map((name) => (name as TS.StringLiteralType).value).sort()
    if (fields.length === 1) return { sure: new Set(fields), maybe: new Set(fields) }
    return {
      sure: new Set(),
      maybe: new Set(fields),
      why: `${shown(node)} may name any of ${fields.map((field) => `'${field}'`).join(', ')}`,
    }
  }
  return maybeAny(`${shown(node)} may name any field`)
}

/**
 * The fields a declaration is asked from, by what its `from` is written as: `'?'` where an entry beside it could not
 * be read and may be it.
 */
export const askedFrom = (env: GraphEnv, cache: SpreadCache, from: TS.Node | '?' | undefined): Asked =>
  from === '?'
    ? maybeAny('what it is asked from could not be read')
    : from === undefined
      ? NONE
      : fromOf(env, cache, from)

/**
 * What a declaration's `args` asks for, by what it returns: nothing written (`none`), which asks for the same whatever
 * the fields hold; one that may give `null`, `undefined` or `false` (`maybe-nothing`); one that gives something
 * whatever it is given (`always`); or one whose type does not say, and why.
 */
export type Asking =
  | { readonly asks: 'none' | 'maybe-nothing' | 'always' }
  | { readonly asks: 'unread'; readonly why: string }

/** What an `args` written as `args` asks for: `'?'` where an entry beside it could not be read and may be it. */
export const askingOf = (env: GraphEnv, args: TS.Node | '?' | undefined): Asking => {
  const { ts, checker } = env
  if (args === undefined) return { asks: 'none' }
  if (args === '?') return { asks: 'unread', why: 'its args could not be read' }
  const type = checker.getTypeAtLocation(args)
  const signatures = type.getCallSignatures()
  if (!signatures.length) {
    // `args: undefined` is no args
    if (members(type).every((m) => m.flags & env.flags.empty)) return { asks: 'none' }
    return { asks: 'unread', why: `${shown(args)} is of type ${checker.typeToString(type)}, which is no function` }
  }
  const nothing = (type: TS.Type): boolean =>
    members(type).some(
      (m) =>
        !!(m.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void)) ||
        (!!(m.flags & ts.TypeFlags.BooleanLiteral) && checker.typeToString(m) === 'false'),
    )
  let asks: 'maybe-nothing' | 'always' = 'always'
  for (const signature of signatures) {
    const returned = signature.getReturnType()
    for (const m of members(returned))
      if (m.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))
        return { asks: 'unread', why: `${shown(args)} gives what is typed ${checker.typeToString(m)}` }
    if (nothing(returned)) asks = 'maybe-nothing'
  }
  // A return type is reduced, so `{}` swallows the `false` beside it: an args written here is read by what it returns
  if (asks === 'always' && returnedOf(ts, args).some((value) => nothing(checker.getTypeAtLocation(value))))
    asks = 'maybe-nothing'
  return { asks }
}

/**
 * What a function written here may return, each value as written, through conditionals and the operators that give
 * one of their sides. A `return` with no value is not among them: its `undefined` is in the return type, which no
 * other return can swallow. A function not written here returns nothing read.
 */
const returnedOf = (ts: GraphEnv['ts'], node: TS.Node): readonly TS.Expression[] => {
  const fn = unwrapAssertions(ts, node)
  if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) return []
  const values: TS.Expression[] = []
  const given = (value: TS.Expression): void => {
    const cur = unwrapAssertions(ts, value) as TS.Expression
    if (ts.isConditionalExpression(cur)) {
      given(cur.whenTrue)
      given(cur.whenFalse)
    } else if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      // The left side is given where it is falsy, so what it may be of `false`, `null` and `undefined` is given
      given(cur.left)
      given(cur.right)
    } else if (
      ts.isBinaryExpression(cur) &&
      (cur.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        cur.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    )
      // The left side is given only where it is something
      given(cur.right)
    else if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.CommaToken) given(cur.right)
    else values.push(cur)
  }
  const visit = (each: TS.Node): void => {
    if (ts.isFunctionLike(each) || ts.isClassLike(each)) return
    if (ts.isReturnStatement(each)) {
      if (each.expression) given(each.expression)
      return
    }
    ts.forEachChild(each, visit)
  }
  if (ts.isBlock(fn.body)) ts.forEachChild(fn.body, visit)
  else given(fn.body)
  return values
}

/** Whether a change stays in the state that declares what delivered it: `'maybe'` where its `at` may say either. */
type Stays = 'yes' | 'no' | 'maybe'

/** What a handler sets of the data where it ends: each field surely or maybe, or any field. */
interface Change {
  readonly stays: Stays
  readonly sure: ReadonlySet<string>
  readonly maybe: Fields
  /** What made a field one it may set rather than one it surely does. */
  readonly why?: string
  readonly node: TS.Node
}

/** What a draft edit or an object of fields sets: surely, maybe, and why only maybe. */
interface Sets {
  readonly sure: Set<string>
  maybe: Fields
  why?: string
}

const MUTATORS: ReadonlySet<string> = new Set([
  'push',
  'pop',
  'shift',
  'unshift',
  'splice',
  'sort',
  'reverse',
  'fill',
  'copyWithin',
  'set',
  'delete',
  'clear',
  'add',
])
const READERS: ReadonlySet<string> = new Set([
  'at',
  'concat',
  'entries',
  'every',
  'filter',
  'find',
  'findIndex',
  'findLast',
  'findLastIndex',
  'flat',
  'flatMap',
  'forEach',
  'get',
  'has',
  'includes',
  'indexOf',
  'join',
  'keys',
  'lastIndexOf',
  'map',
  'reduce',
  'reduceRight',
  'slice',
  'some',
  'toLocaleString',
  'toReversed',
  'toSorted',
  'toSpliced',
  'toString',
  'values',
  'with',
])

/**
 * Whether a value is only read where it is: compared, counted, spread, iterated, tested or written into a text. One
 * handed to anything else, or held in a name, may be written through.
 */
const onlyRead = (env: GraphEnv, top: TS.Node): boolean => {
  const { ts, checker } = env
  if (checker.getTypeAtLocation(top).flags & env.flags.primitive) return true
  const p = top.parent
  if (!p) return true
  if (ts.isSpreadElement(p) || ts.isSpreadAssignment(p) || ts.isTemplateSpan(p) || ts.isExpressionStatement(p))
    return true
  if ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.expression === top) return true
  if (ts.isBinaryExpression(p))
    return !(
      p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    )
  if (ts.isPrefixUnaryExpression(p) || ts.isTypeOfExpression(p) || ts.isVoidExpression(p)) return true
  if (ts.isConditionalExpression(p) && p.condition === top) return true
  if ((ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p)) && p.expression === top) return true
  return false
}

/** Up from a name through what is written around it and changes nothing: brackets, casts and `!`. */
const around = (env: GraphEnv, node: TS.Node): TS.Node => {
  const { ts } = env
  let top = node
  while (
    top.parent &&
    (ts.isParenthesizedExpression(top.parent) ||
      ts.isAsExpression(top.parent) ||
      ts.isTypeAssertionExpression(top.parent) ||
      ts.isSatisfiesExpression(top.parent) ||
      ts.isNonNullExpression(top.parent))
  )
    top = top.parent
  return top
}

/**
 * What an edit of a draft writes of it: through each name its first parameter binds, wherever a run of it reads it. A
 * statement no run reaches writes nothing (`graph/flow.ts`), and nor does an edit no run of which returns: the change
 * it is fails with it, and so does the handler that gave it.
 */
const draftSets = (env: GraphEnv, fn: TS.FunctionLikeDeclaration): Sets => {
  const { ts } = env
  const sets: Sets = { sure: new Set(), maybe: new Set() }
  const maybe = (field: string | typeof ANY, why: string): void => {
    sets.maybe = field === ANY ? ANY : union(sets.maybe, new Set([field]))
    sets.why ??= why
  }
  const surely = (field: string): void => {
    sets.sure.add(field)
    sets.maybe = union(sets.maybe, new Set([field]))
  }
  const param = fn.parameters.find((each) => !(ts.isIdentifier(each.name) && each.name.text === 'this'))
  if (!param || !fn.body || neverReturns(env, fn)) return sets
  if (!ts.isIdentifier(param.name)) {
    maybe(ANY, `the draft is taken apart by ${shown(param.name)}, and what it binds may be written through`)
    return sets
  }
  const draft = symbolOfExpr(env, param.name)
  const visit = (node: TS.Node): void => {
    // The handler that gives the edit is scanned first, which reads each function in it for where its runs go.
    if (isUnreached(env, node)) return
    if (ts.isIdentifier(node) && node !== param.name && draft && symbolOfExpr(env, node) === draft) read(node)
    ts.forEachChild(node, visit)
  }
  const read = (name: TS.Identifier): void => {
    const top = around(env, name)
    const p = top.parent
    const named =
      p && ts.isPropertyAccessExpression(p) && p.expression === top
        ? p.name.text
        : p && ts.isElementAccessExpression(p) && p.expression === top
          ? writtenKey(env, p.argumentExpression)
          : undefined
    if (named === undefined) {
      if (p && ts.isElementAccessExpression(p) && p.expression === top)
        maybe(ANY, `${shown(p)} writes a field worked out where it runs`)
      else if (!onlyRead(env, top)) maybe(ANY, `the draft is handed on by ${shown(top.parent ?? top)}`)
      return
    }
    // From the field down through what is read of it, to what is done with the whole
    let chain: TS.Node = around(env, p!)
    let depth = 1
    while (
      chain.parent &&
      ((ts.isPropertyAccessExpression(chain.parent) && chain.parent.expression === chain) ||
        (ts.isElementAccessExpression(chain.parent) && chain.parent.expression === chain))
    ) {
      chain = around(env, chain.parent)
      depth++
    }
    const q = chain.parent
    if (isWritten(ts, chain) || (q && ts.isDeleteExpression(q))) {
      surely(named)
      return
    }
    if (q && ts.isCallExpression(q) && q.expression === chain && depth > 1) {
      const callee = unwrapAssertions(ts, chain)!
      const method = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isElementAccessExpression(callee)
          ? writtenKey(env, callee.argumentExpression)
          : undefined
      if (method !== undefined && MUTATORS.has(method)) surely(named)
      else if (method === undefined || !READERS.has(method))
        maybe(named, `${shown(q)} calls what may write '${named}' in place`)
      return
    }
    if (!onlyRead(env, chain)) maybe(named, `${shown(chain)} is handed on by ${shown(q ?? chain)}, which may write it`)
  }
  visit(fn.body)
  return sets
}

/** What a value of a type sets of the data, as its type says: a field it declares, surely where it is required. */
const setsOfType = (env: GraphEnv, type: TS.Type, node: TS.Node): Sets => {
  const { ts, checker } = env
  const sets: Sets = { sure: new Set(), maybe: new Set() }
  const said = `${shown(node)} is of type ${checker.typeToString(type)}`
  const parts = members(type).filter((m) => !(m.flags & env.flags.empty))
  for (const m of parts) {
    if (m.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown) || m.getCallSignatures().length) {
      sets.maybe = ANY
      sets.why ??= m.getCallSignatures().length ? `${said}, an edit whose writes are not read` : said
      continue
    }
    if (checker.getIndexInfosOfType(m).length) {
      sets.maybe = ANY
      sets.why ??= `${said}, which may hold any field`
    }
    for (const prop of checker.getPropertiesOfType(m)) {
      sets.maybe = union(sets.maybe, new Set([prop.name]))
      if (prop.flags & ts.SymbolFlags.Optional) sets.why ??= `${said}, which may hold '${prop.name}' or not`
      else if (parts.length === 1) sets.sure.add(prop.name)
    }
  }
  return sets
}

/** What a value given as `data` sets: an object written out, an edit of a draft, or as its type says. */
const dataSets = (env: GraphEnv, cache: SpreadCache, node: TS.Node): Sets => {
  const { ts } = env
  const cur = unwrapAssertions(ts, node)!
  if (ts.isObjectLiteralExpression(cur)) {
    const sets: Sets = { sure: new Set(), maybe: new Set() }
    for (const entry of flattenObjectLiteral(env, cur, cache)) {
      if (entry.kind === 'unread') {
        // A spread not read as written writes what its type says
        const spread = ts.isSpreadAssignment(entry.node)
          ? setsOfType(env, env.checker.getTypeAtLocation(entry.node.expression), entry.node.expression)
          : undefined
        for (const field of spread?.sure ?? []) sets.sure.add(field)
        sets.maybe = union(sets.maybe, spread?.maybe ?? ANY)
        const why = spread ? spread.why : `${shown(entry.node)} may write any field`
        if (why !== undefined) sets.why ??= why
      } else {
        sets.sure.add(entry.name)
        sets.maybe = union(sets.maybe, new Set([entry.name]))
      }
    }
    return sets
  }
  if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) return draftSets(env, cur)
  return setsOfType(env, env.checker.getTypeAtLocation(cur), cur)
}

/** Whether a move to `target` stays in the state at `declaring`: one inside it does, and any move of the root. */
const staysFor = (declaring: string, target: string): boolean => !declaring || target.startsWith(`${declaring}.`)

/** Whether an `at` stays, by the names it may be. */
const staysAt = (env: GraphEnv, cache: SpreadCache, declaring: string, at: TS.Node): Stays => {
  const key = writtenKey(env, at as TS.Expression)
  if (key !== undefined) return staysFor(declaring, key) ? 'yes' : 'no'
  const names = typesAsHeld(env, at, cache) ?? members(env.checker.getTypeAtLocation(at))
  let answer: Stays | undefined
  for (const name of names) {
    const one: Stays =
      name.flags & env.flags.empty
        ? 'yes'
        : name.isStringLiteral()
          ? staysFor(declaring, name.value)
            ? 'yes'
            : 'no'
          : 'maybe'
    answer = answer === undefined || answer === one ? one : 'maybe'
  }
  return answer ?? 'maybe'
}

/** Each change a value a handler returns may be, read as written and, where it is not, as its type says. */
const changesOf = (env: GraphEnv, cache: SpreadCache, declaring: string, node: TS.Node): Change[] => {
  const { ts, checker } = env
  const cur = unwrapAssertions(ts, node)!
  if (ts.isConditionalExpression(cur))
    return [...changesOf(env, cache, declaring, cur.whenTrue), ...changesOf(env, cache, declaring, cur.whenFalse)]
  if (ts.isBinaryExpression(cur)) {
    const op = cur.operatorToken.kind
    if (op === ts.SyntaxKind.CommaToken) return changesOf(env, cache, declaring, cur.right)
    if (
      op === ts.SyntaxKind.AmpersandAmpersandToken ||
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.QuestionQuestionToken
    )
      return [...changesOf(env, cache, declaring, cur.left), ...changesOf(env, cache, declaring, cur.right)]
  }
  if (ts.isVoidExpression(cur)) return []
  if (ts.isObjectLiteralExpression(cur)) {
    const entries = flattenObjectLiteral(env, cur, cache)
    // What a spread not read as written holds its type says, as of anything else not written here
    if (entries.some((entry) => entry.kind === 'unread'))
      return changesOfType(env, declaring, checker.getTypeAtLocation(cur), cur)
    const at = entries.find((entry) => entry.kind !== 'unread' && entry.name === 'at')
    const data = entries.find((entry) => entry.kind !== 'unread' && entry.name === 'data')
    const value = (entry: typeof at): TS.Node | undefined =>
      entry && ts.isPropertyAssignment(entry.node)
        ? entry.node.initializer
        : entry && ts.isShorthandPropertyAssignment(entry.node)
          ? entry.node.name
          : undefined
    const atValue = value(at)
    const dataValue = value(data)
    const stays: Stays = atValue ? staysAt(env, cache, declaring, atValue) : at ? 'maybe' : 'yes'
    const sets: Sets = dataValue
      ? dataSets(env, cache, dataValue)
      : data
        ? { sure: new Set(), maybe: ANY, why: `${shown(data.node)} is not read` }
        : { sure: new Set(), maybe: new Set() }
    return [{ stays, ...sets, node: dataValue ?? cur }]
  }
  // Anything else as its type says
  return changesOfType(env, declaring, checker.getTypeAtLocation(cur), cur)
}

/** A finding of a circle: what it is, what it says, and where. */
export interface CircleFinding {
  readonly kind: 'defect' | 'uncertain'
  readonly message: string
  readonly node: TS.Node
}

const FIX = 'set the field in the done of a call instead, which a later step takes'

/**
 * Each circle a handler of a declaration may make: `declaration` names it (`follow docs in a`), `heard` the handler
 * (`updated`, `done` or `progress`), `declaring` the state that declares it, and `written` what the handler is
 * written as among its options.
 */
export const circlesOf = (
  env: GraphEnv,
  cache: SpreadCache,
  args: {
    readonly declaration: string
    readonly heard: string
    readonly declaring: string
    readonly asked: Asked
    readonly asking: Asking
    /**
     * The field it is declared for each key of, where it is: `'?'` where that could not be read. A change that sets
     * a field it is asked from may drop the key whose delivery it handles too, which asks that key nothing again.
     */
    readonly each: string | undefined
    readonly written: TS.Node
  },
): CircleFinding[] => {
  const { ts, checker } = env
  const { declaration, heard, declaring, asked, asking, each, written } = args
  if (asked.maybe !== ANY && asked.maybe.size === 0) return []
  if (asking.asks !== 'always' && asking.asks !== 'unread') return []
  const value = ts.isPropertyAssignment(written)
    ? written.initializer
    : ts.isShorthandPropertyAssignment(written)
      ? written.name
      : ts.isMethodDeclaration(written)
        ? written
        : undefined
  const fn = value && unwrapAssertions(ts, value)
  const found: CircleFinding[] = []
  const unsure = (field: string | undefined, why: string, node: TS.Node): void => {
    const what = field === undefined ? 'a field it is asked from' : `'${field}', which it may be asked from`
    found.push({
      kind: 'uncertain',
      message: `could not statically read whether the ${heard} of ${declaration} sets ${what} while its state stays active, which the kernel reports as a circle: ${why}; ${FIX}`,
      node,
    })
  }
  let changes: Change[]
  if (fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) || ts.isMethodDeclaration(fn))) {
    const ends = endsOf(env, fn)
    if (!ends) {
      unsure(undefined, `${shown(fn)} ends in a way not settled as written`, fn)
      return found
    }
    changes = ends.values.flatMap((returned) => changesOf(env, cache, declaring, returned))
  } else if (value) {
    // A handler not written out is read by what its type says it returns.
    changes = checker
      .getTypeAtLocation(value)
      .getCallSignatures()
      .flatMap((signature) => {
        const returned = signature.getReturnType()
        return changesOfType(env, declaring, returned, value)
      })
  } else changes = []
  const said = new Set<string>()
  for (const change of changes) {
    if (change.stays === 'no') continue
    /** Whether it surely keeps the key whose delivery it handles: it is for no key, or does not set the field `each` names. */
    const keeps = each === undefined || (each !== '?' && change.maybe !== ANY && !change.maybe.has(each))
    const fields = change.maybe === ANY ? (asked.maybe === ANY ? [undefined] : [...asked.maybe]) : [...change.maybe]
    for (const field of fields) {
      if (field !== undefined && !has(asked.maybe, field)) continue
      const set = field !== undefined && change.stays === 'yes' && change.sure.has(field) && asked.sure.has(field)
      const sure = set && asking.asks === 'always' && keeps
      const key = `${sure} ${field}`
      if (said.has(key)) continue
      said.add(key)
      if (sure)
        found.push({
          kind: 'defect',
          message: `${declaration} is asked from the field '${field}', so its ${heard} may not set '${field}' while its state stays active, which the kernel reports as a circle and does not ask it again for: set '${field}' in the done of a call instead, which a later step takes`,
          node: change.node,
        })
      else
        unsure(
          field,
          set && asking.asks === 'unread'
            ? `${asking.why}, so it may ask for nothing`
            : set && !keeps
              ? `it is declared for each key of ${each === '?' ? 'a field that could not be read' : `'${each}'`}, which ${shown(change.node)} may set, and so drop the key it was delivered for`
              : change.stays === 'maybe'
                ? `${shown(change.node)} may stay in it or leave`
                : field !== undefined && change.sure.has(field)
                  ? (asked.why ?? `${shown(change.node)} may set it`)
                  : (change.why ?? asked.why ?? `${shown(change.node)} may set it`),
          change.node,
        )
    }
  }
  return found
}

/** What a value of a handler's return type may change, as the type says. */
const changesOfType = (env: GraphEnv, declaring: string, type: TS.Type, node: TS.Node): Change[] => {
  const { ts, checker } = env
  const changes: Change[] = []
  for (const m of members(type)) {
    if (m.flags & env.flags.empty) continue
    if (m.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) {
      changes.push({ stays: 'maybe', sure: new Set(), maybe: ANY, why: `${shown(node)} is typed any`, node })
      continue
    }
    const atProp = m.getProperty('at')
    const dataProp = m.getProperty('data')
    if (!dataProp) continue
    const atType = atProp && checker.getTypeOfSymbol(atProp)
    const stays: Stays = !atType
      ? 'yes'
      : members(atType).every((name) => name.flags & env.flags.empty)
        ? 'yes'
        : members(atType).every((name) => name.isStringLiteral() && !staysFor(declaring, name.value))
          ? 'no'
          : 'maybe'
    const sets = setsOfType(env, checker.getTypeOfSymbol(dataProp), node)
    if (dataProp.flags & ts.SymbolFlags.Optional) sets.sure.clear()
    changes.push({ stays, ...sets, node })
  }
  return changes
}
