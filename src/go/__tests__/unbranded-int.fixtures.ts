/**
 * The trap the `int` marker has to report (#8): a plain alias rather than a branded
 * one. `tc.typeToString` resolves it straight back to `number`, so `count` below is
 * extracted as `number` and emitted as `float64` / `C.double` — correct-looking output
 * for a declaration that says something else. Nothing downstream can detect it, which
 * is why the *declaration* is checked (API012).
 */
export namespace Ts2xApi {
  export type int = number;

  /** @singleton */
  export interface Counters {
    count: () => int;
  }
}
