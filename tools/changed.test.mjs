import { deepEqual } from 'node:assert/strict'
import { test } from 'node:test'
import { onlyDocuments } from './changed.mjs'

test('a change is only documents when every path is one, and there is at least one', () => {
  deepEqual(onlyDocuments(['docs/rfcs/a.md', 'CLAUDE.md']), true)
  deepEqual(onlyDocuments(['docs/rfcs/a.md', 'core/index.ts']), false)
  deepEqual(onlyDocuments(['docs/picture.svg']), false)
  deepEqual(onlyDocuments(['tools/claims.mjs']), false)
  deepEqual(onlyDocuments([]), false, 'nothing seen to change is not a reason to skip')
})
