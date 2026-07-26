/**
 * A deliberately small `GenApi` for the Java binding's snapshot, covering one of each
 * shape and nothing twice: an enum, a struct the C compiler has to pad, a `@singleton`
 * with a factory and a closer, a `@handle`, and a `@fold` carrying `@optional` and
 * `@throws`.
 *
 * The exhaustive fixture is `src/__tests__/ffm.fixtures.ts`, which is compiled and *run*
 * rather than snapshotted. This one exists so that a change to the emitters shows up as a
 * readable diff.
 */
export namespace GenApi {
  export type int = number & { readonly __int: unique symbol };

  export enum Kind {
    LOCAL = "LOCAL",
    REMOTE = "REMOTE",
  }

  /** `short`, then `char*` — four bytes of padding between them, and two at the end. */
  export type Point = {
    on: boolean;
    label: string;
    count: int;
    kind: Kind;
  };

  /**
   * @singleton
   */
  export interface Registry {
    open: (at: Point) => Session;
    close: (session: Session) => void;
    names: () => string[];
  }

  /**
   * @handle
   */
  export interface Session {
    at: () => Point;
    view: (scope: string) => View;
  }

  /**
   * @fold
   */
  export interface View {
    /** @optional */
    find: (key: string) => bigint;
    /** @throws */
    read: (key: string) => Uint8Array;
  }
}
