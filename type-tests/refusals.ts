// What `isRefusal` tells of a value, each refusal under the `@ts-expect-error` that fails the build if it compiles.
// Nothing here runs.
import { isRefusal } from '../package/index.ts'

declare const caught: Error
declare const either: Error | string
declare const one: TypeError | RangeError
declare const thrown: unknown

// What is a refusal is one, with a kind to read, whatever it was typed as before
// holds: answer.refusals-typed
export const narrowed = (): string => {
  if (isRefusal(caught)) return caught.kind
  if (isRefusal(thrown)) return `${thrown.kind}: ${thrown.message}`
  return ''
}

// What is not a refusal is left as it was: an error stays one, and a union keeps every part
// holds: answer.refusals-typed
export const leftAsItWas = (): void => {
  if (isRefusal(caught)) throw caught
  const message: string = caught.message
  // @ts-expect-error an error that is no refusal is still an error, and not nothing
  const impossible: never = caught
  if (isRefusal(either)) throw either
  const still: Error | string = either
  // @ts-expect-error `Error` is not taken out of `Error | string`
  const text: string = either
  // @ts-expect-error nor is text taken out of it
  const error: Error = either
  if (isRefusal(one)) throw one
  const kept: TypeError | RangeError = one
  // @ts-expect-error and `TypeError | RangeError` is kept, not made nothing
  const none: never = one
  void [message, impossible, still, text, error, kept, none]
}
