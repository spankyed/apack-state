// A field belongs to the one state that declares it: it is there while that state is active and gone once it is left.
// A state inside it that declared the same name again would have one name for two fields, so the door refuses it,
// naming the field.

declare const REFUSED: unique symbol
/**
 * What cannot be written in a place, with why. No value has its key, so whatever is written there does not compile,
 * a value typed `any` included, and the compiler says the reason as the type it wanted.
 */
export interface Refused<Why extends string> {
  readonly [REFUSED]: Why
}

/** The names of the fields a shape declares: those it starts with a value for, and those it must be given. */
type Declares<S> =
  | (S extends { readonly data: infer D } ? keyof D & string : never)
  | (S extends { readonly given: infer G } ? keyof G & string : never)

/**
 * Refuses, on each state under `S`, a `data` that declares a field a state around it declares: directly inside, or
 * however far in. Sibling states may share a name, since only one of them is ever active.
 */
export type Unshadowed<S, Above extends string = never> = S extends { readonly states: infer T }
  ? {
      readonly states: {
        readonly [K in keyof T]: ([Extract<Declares<T[K]>, Above | Declares<S>>] extends [never]
          ? unknown
          : {
              readonly data: Refused<`the field '${Extract<Declares<T[K]>, Above | Declares<S>>}' is declared by a state around this one`>
            }) &
          Unshadowed<T[K], Above | Declares<S>>
      }
    }
  : unknown
