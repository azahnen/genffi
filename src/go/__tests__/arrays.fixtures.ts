/**
 * Fixture for arrays of *basic* types, which nothing exercised end to end before —
 * neither the hand-made `ApiType` fixtures in `src/__tests__/fixtures.ts` nor any of
 * the `examples/` models contains one, which is why the snapshots look clean while the
 * marshaling is broken (#43/#20).
 *
 * It puts the three array shapes side by side in every position that crosses the
 * boundary — struct field, parameter, return value — so the disagreement between the
 * *type* mapper (correct: `string[]` → `**C.char`) and the *value* mapper (wrong: the
 * element type resolves against the scalar mapping first, so the whole slice is handed
 * to `C.CString`) is visible per shape:
 *
 *   `string[]`  — basic element, needs a per-element converter that does not exist
 *   `number[]`  — same, with not even a bespoke helper to fall back on
 *   `Source[]`  — custom element, the only one that works (`CMapSlice(…, CSource)`)
 *
 * `Registry` is a `@singleton` so the emitted functions have no handle or fold chain in
 * front of them; the array handling is then the only thing the assertions see.
 */
export namespace Ts2xApi {
  export type Source = {
    src: string;
  };

  /** Arrays as struct fields, one basic and one custom. */
  export type Catalog = {
    names: string[];
    sources: Source[];
  };

  /** @singleton */
  export interface Registry {
    /** Basic-element array as a return value. */
    names: () => string[];
    /** The same, with a non-string element. */
    scores: () => number[];
    /** Custom-element array as a return value — the shape that works. */
    sources: () => Source[];
    /** Basic-element array as a parameter. */
    select: (names: string[]) => void;
    /** Arrays reached indirectly, through a struct. */
    catalog: () => Catalog;
  }
}
