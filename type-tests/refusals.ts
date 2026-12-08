// What `isRefusal` tells of a value, each refusal under the `@ts-expect-error` that fails the build if it compiles.
// Nothing here runs.
import { isRefusal, type Refusal } from '../package/index.ts'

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

// What `isRefusal` takes is an `Error`, so it narrows what was caught to one, and leaves what it does not take as it was
declare const caughtAnything: unknown
declare const failed: Error
declare const errOrText: Error | string
declare const eitherError: TypeError | RangeError

// holds: answer.refusal-is-an-error
export const refusals = [
  () => {
    if (!isRefusal(caughtAnything)) return undefined
    const error: Error = caughtAnything
    const refusal: Refusal = caughtAnything
    return [error.message, refusal.kind, refusal.data]
  },
  () => {
    if (isRefusal(caughtAnything)) return undefined
    // @ts-expect-error what is not a refusal is still what it was before, which is not known to be an `Error`
    const error: Error = caughtAnything
    return error
  },
  () => {
    if (isRefusal(failed)) return undefined
    // @ts-expect-error an `Error` that is no refusal is still an `Error`, and not nothing
    const impossible: never = failed
    const message: string = failed.message
    return [impossible, message]
  },
  () => {
    if (isRefusal(errOrText)) return undefined
    // @ts-expect-error what is not a refusal may still be an `Error`, so the `Error` stays in the union
    const text: string = errOrText
    const kept: Error | string = errOrText
    return [text, kept]
  },
  () => {
    if (isRefusal(errOrText)) return undefined
    // @ts-expect-error and so does the text
    const error: Error = errOrText
    return error
  },
  () => {
    if (isRefusal(eitherError)) return undefined
    // @ts-expect-error a union of `Error`s is kept as it was, not narrowed to nothing
    const impossible: never = eitherError
    const kept: TypeError | RangeError = eitherError
    return [impossible, kept]
  },
]
