// The component templates in type-tests/vue-templates, checked by vue-tsc: each line marked `@vue-expect-error` has
// to be an error, and every other line has to compile. vue-tsc reads a template through the TypeScript compiler's
// JavaScript API, which the compiler the layers are built with does not have, so it is run on the last compiler that
// has one, installed as `typescript-6`.
//
//   node tools/templates.mjs [tsconfig.json]   (without one, type-tests/vue-templates/tsconfig.json)
import { createRequire } from 'node:module'
import * as path from 'node:path'

const require = createRequire(import.meta.url)
const root = path.resolve(import.meta.dirname, '..')
const project = path.resolve(root, process.argv[2] ?? path.join('type-tests', 'vue-templates', 'tsconfig.json'))
// The compiler reads what it is to do from the command line it was started with
process.argv = [process.argv[0], 'vue-tsc', '--noEmit', '-p', project]
require('vue-tsc').run(require.resolve('typescript-6/lib/tsc'))
