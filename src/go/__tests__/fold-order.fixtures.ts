/**
 * The same shape as `fold.fixtures.ts`, but with the `@fold` interface declared *above*
 * the interface that produces it.
 *
 * A fold's chain is recorded in `special.folded` when the producing method is visited and
 * read back when the folded interface emits its own methods, so a walk in declaration
 * order used to read nothing here: `Peek_Value` came out with no chain parameters and a
 * body referencing an unassigned `folded`, and the emitted package did not compile (#50).
 * `foldOrder` (`src/common/lang.ts`) now orders the walk rather than the source, so this
 * file has to produce exactly what `fold.fixtures.ts` does.
 *
 * Kept as a fixture — rather than folded into the correctly-ordered one — because it is
 * the only place declaration order and walk order disagree, which is the whole point.
 */
export namespace GenApi {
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
