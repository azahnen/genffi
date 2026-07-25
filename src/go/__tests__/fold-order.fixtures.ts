/**
 * The same shape as `fold.fixtures.ts`, but with the `@fold` interface declared *above*
 * the interface that produces it — i.e. R1 violated.
 *
 * `bridgeToLang` writes `special.folded[<returnType>]` when it visits the producing
 * method and reads `special.folded[<own name>]` when it emits the folded interface's own
 * methods. `api.interfaces` is walked in declaration order, so declaring the fold first
 * means the read happens before the write and the chain is simply missing: the emitted
 * function takes no chain parameters and its body references a `folded` that is never
 * assigned. Go will not compile it.
 *
 * Pinned rather than left unspecified, so that the day the ordering dependency is
 * removed, the test says so instead of quietly passing.
 */
export namespace Ts2xApi {
  /** @fold */
  export interface Peek {
    value: () => string;
  }

  /** @handle */
  export interface Store {
    peek: (basePath: string) => Peek;
  }

  /** @singleton */
  export interface Stores {
    open: () => Store;
  }
}
