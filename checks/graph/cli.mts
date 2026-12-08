// `apack-state-graph` as its bin runs it, from source: what a check starts as a process of its own.
import './typescript.mjs'
import { runGraphCli } from '../../graph/index.ts'

process.exitCode = runGraphCli(process.argv.slice(2))
