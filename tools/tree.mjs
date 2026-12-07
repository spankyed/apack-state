// The ledger and the tree it is read against, loaded once for each command that needs them.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { CLAIMS, FAMILIES, KINDS, STAGES } from './claims.mjs'
import { ledgerProblems, readMarks, render } from './ledger.mjs'

export const ROOT = path.resolve(import.meta.dirname, '..')
export const LEDGER = { claims: CLAIMS, kinds: KINDS, stages: STAGES, families: FAMILIES }
export const CLAIMS_DOC = path.join(ROOT, 'docs', 'claims.md')

/** The ledger's own problems, the marks' problems, and what each claim has. */
export async function readTree() {
  const own = ledgerProblems(LEDGER)
  // A ledger that is wrong cannot be read against anything
  if (own.length > 0) return { problems: own, held: new Map() }
  return readMarks(ROOT, LEDGER)
}

export const renderDoc = (held) => render(LEDGER, held)
export const writtenDoc = () => (fs.existsSync(CLAIMS_DOC) ? fs.readFileSync(CLAIMS_DOC, 'utf8') : undefined)
