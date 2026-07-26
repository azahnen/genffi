/**
 * Fixture for the `int` marker alias (#8) in every position that crosses the boundary,
 * so the mapping is pinned by a compiler rather than by a string comparison:
 *
 *   struct field · array element · parameter · return value · optional return
 *
 * TypeScript has one numeric type, so a 32-bit integer needs a name genffi recognizes.
 * The brand is load-bearing, not decoration: `tc.typeToString` resolves a plain
 * `type int = number` back to `number`, and the alias would vanish before the extractor
 * ever saw it. An intersection carries an `aliasSymbol`, so it prints as `int`
 * everywhere — which is why no JSDoc tag is needed for the parameter position, the one
 * place a doc tag could not have reached.
 *
 * `Counters` is a `@singleton` so nothing but the integer handling shows up in the
 * emitted signatures.
 */
export namespace Ts2xApi {
  export type int = number & { readonly __int: unique symbol };

  /** `int` beside the two numeric types it has to stay distinct from. */
  export type Reading = {
    count: int;
    ratio: number;
    total: bigint;
  };

  /** @singleton */
  export interface Counters {
    /** Parameter and return. */
    bump: (by: int) => int;
    /** Array of `int` in both directions — needs the `ElemInt32` converters. */
    window: (samples: int[]) => int[];
    /** Reached indirectly, through a struct. */
    read: () => Reading;
    /** With an out-parameter in front of it. @optional */
    peek: () => int;
  }
}
