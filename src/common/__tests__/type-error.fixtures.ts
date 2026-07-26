/**
 * Fixture for `TS001` — a definitions file that does not typecheck.
 *
 * `StoreCfg` is never declared here, which is what a forgotten `export` or a moved type
 * looks like. `tc.typeToString` prints the bare identifier and it sails straight through
 * the "capitalized, therefore a declared custom type" fall-through that every custom
 * type relies on, so the emitters write `C.StoreCfg`, `api.StoreCfg` and a Java class
 * that exists nowhere — plausible-looking output for a type nobody wrote. Reading the
 * compiler's own diagnostics before generating is what stops that, and this file is what
 * proves it still does.
 *
 * **Excluded from `tsconfig.json`** on purpose: it is meant not to compile, and
 * `tsc --noEmit` over `src/**` would otherwise fail on it. The extraction pass builds its
 * own `ts.Program` from the path, so the exclusion changes nothing about what is tested.
 */
export namespace GenApi {
  /** @singleton */
  export interface Store {
    config: () => StoreCfg;
  }
}
