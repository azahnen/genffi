/**
 * Fixture for `NODE001` — `GenApi` names the generated Node binding already uses itself, so
 * only that binding breaks and only when `ts.api` is configured.
 *
 * One per kind of declaration `validateNodeNames` walks — struct, enum, interface — so a kind
 * dropped from the walk fails here rather than as a `tsc` error in a consumer's build.
 *
 * Deliberately clean under every *other* rule: the only diagnostics this file produces are
 * NODE001s, which is what lets the test assert the whole list.
 */
export namespace GenApi {
  export enum Symbol {
    PENDING = "PENDING",
  }

  export type Registration = {
    state: Symbol;
  };

  /** @singleton */
  export interface FfiError {
    register: (name: string) => Registration;
  }
}
