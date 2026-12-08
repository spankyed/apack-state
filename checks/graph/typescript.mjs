// The analyser reads programs with the compiler API, which the TypeScript this repository builds with does not have.
// A check reads them with the one it keeps for that, `typescript-6`: wherever `typescript` resolves to the
// repository's own, it resolves to that one instead, and a `typescript` a check puts beside a source is left as it is.
// Imported first by every graph check, so that it is in place before any reading.
import { createRequire, registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const own = pathToFileURL(require.resolve('typescript')).href
const withApi = require.resolve('typescript-6')

registerHooks({
  resolve: (specifier, context, next) => {
    const resolved = next(specifier, context)
    return specifier === 'typescript' && resolved.url === own ? next(withApi, context) : resolved
  },
})
