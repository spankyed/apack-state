#!/usr/bin/env node
import { runGraphCli } from '../dist/graph/index.js'

process.exitCode = runGraphCli(process.argv.slice(2))
