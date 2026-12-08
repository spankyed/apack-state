// Every exemplar: something apack needs, written the way apack would write it, with a run that says what it must do.
import type { Kernel } from '../contract/index.ts'
import { run as listing } from './listing.ts'
import { run as openFiles } from './open-files.ts'
import { run as staging } from './staging.ts'
import { run as tabs } from './tabs.ts'
import { run as transaction } from './transaction.ts'

export interface Exemplar {
  readonly name: string
  readonly run: (kernel: Kernel) => Promise<void>
}

export const exemplars: readonly Exemplar[] = [
  // holds: held.declared
  { name: 'a watcher held for as long as its state runs, reporting what changes', run: openFiles },
  // holds: write.is-a-state
  { name: 'a write of a state’s own, with the next one postponed and none cancelled', run: transaction },
  { name: 'a read that a newer one replaces, with no handler cancelling it', run: listing },
  { name: 'a state for each open file, started and stopped by the list of them', run: tabs },
  { name: 'a call for each file, one at a time, and a call that a newer one replaces', run: staging },
]
