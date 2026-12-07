// docs/claims.md, written from the ledger and the tree or held to them.
//
//   npm run claims:update   writes it
//   npm run claims:check    fails where it is not what would be written
import * as fs from 'node:fs'
import { CLAIMS_DOC, readTree, renderDoc, writtenDoc } from './tree.mjs'

const mode = process.argv[2]
if (mode !== '--write' && mode !== '--check') {
  console.error('Expected --write or --check')
  process.exit(2)
}
const { problems, held } = await readTree()
if (problems.length > 0) {
  console.error(`The ledger cannot be rendered (tools/claims.mjs):\n${problems.join('\n')}`)
  process.exit(1)
}
const doc = renderDoc(held)
if (mode === '--write') {
  fs.writeFileSync(CLAIMS_DOC, doc)
  console.log('Wrote docs/claims.md')
} else if (writtenDoc() !== doc) {
  console.error('docs/claims.md is not what the ledger and the tree say: run `npm run claims:update`')
  process.exit(1)
} else {
  console.log('docs/claims.md is what the ledger and the tree say')
}
