/**
 * Fixture for a struct field whose type is another *struct* — not an enum and not an
 * array, which is the one shape `structMapper` used to route through
 * `propFromGoPointer` and emit `&C<Type>(…)` for (#12). `&f(x)` is never valid Go, and
 * the C field holds the struct by value, so this compiles only with the address-of
 * gone.
 *
 * Nothing else covers it: `examples/model.ts` reaches a nested struct only through a
 * slice (`StoreSource[]`), which takes the array branch, and its scalar custom field is
 * an enum. The hand-made fixture that *did* show the broken output
 * (`src/__tests__/fixtures.ts`) never sees a compiler.
 */
export namespace Ts2xApi {
  export type Source = {
    src: string;
  };

  /** The shape under test: a struct carrying another struct by value. */
  export type Store = {
    label: string;
    primary: Source;
  };

  /** @singleton */
  export interface Stores {
    /** `Store` in both directions, so both mappers are generated *and* called. */
    open: (store: Store) => Store;
  }
}
