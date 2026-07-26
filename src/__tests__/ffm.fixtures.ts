/**
 * The fixture for the end-to-end FFM run (`ffm-build.test.ts`) — the only thing in the
 * repository that loads the built shared library and calls it.
 *
 * Every shape here earns its place by being one a *compile* cannot check:
 *
 * - all four numeric widths, so a `double` read as a `long` shows up as a wrong number
 *   rather than a type error
 * - `Uint8Array` carrying an embedded NUL, which is the entire reason the length
 *   companion exists and the one thing `strlen` would silently truncate
 * - an enum, whose ordinal mapping is the ABI and has no compile-time link to Java's
 * - `Item`, deliberately laid out so the C compiler pads it **twice** (after `count` and
 *   after `on`) — Java's `MemoryLayout.structLayout` inserts none of it on its own
 * - `Bundle`, holding a struct by value *and* an array of structs *and* a byte payload,
 *   so nesting, striding and length companions are all exercised through one value
 * - arrays returned and arrays passed, of a basic and of a custom element type
 * - `@optional` and `@throws`, each reached on both of its branches
 * - a `@handle` with a closer, and a two-level `@fold` chain hanging off it
 *
 * Parameter names are unique down the whole fold chain (`prefix`, then `key`) because R2
 * requires it — see `docs/api-contract.md`.
 */
export namespace GenApi {
  export type int = number & { readonly __int: unique symbol };

  // String-valued, so the Go side is a `string` type whose constants are the member names
  // — a valueless member would make it an `int` type of ordinals instead (#63), which is
  // what `src/go/__tests__/enum-int.fixtures.ts` compiles. The C side is the ordinal
  // either way, and the ordinal is the declaration index.
  export enum Encoding {
    RAW = "RAW",
    GZIP = "GZIP",
  }

  /** Padded after `count` and again after `on`: 40 bytes for 34 of payload. */
  export type Item = {
    name: string;
    count: int;
    ratio: number;
    big: bigint;
    on: boolean;
    encoding: Encoding;
  };

  export type Bundle = {
    label: string;
    head: Item;
    items: Item[];
    payload: Uint8Array;
  };

  /**
   * @singleton
   */
  export interface Factory {
    open: (bundle: Bundle) => Session;
    close: (session: Session) => void;
    echo: (value: string) => string;
    scale: (value: number) => number;
    widen: (value: int) => bigint;
    flip: (value: boolean) => boolean;
    encode: (value: Encoding) => Encoding;
    roundTrip: (blob: Uint8Array) => Uint8Array;
    names: (of: Bundle) => string[];
    pick: (of: Bundle) => Item[];
    total: (values: int[]) => bigint;

    /**
     * Async, and deliberately slow: the implementation sleeps, so that two calls
     * overlapping is observable in wall-clock time rather than merely plausible.
     */
    slowEcho: (value: string) => Promise<string>;

    /** Async carrying a byte payload, so `clen` is exercised on the `_Await` half. */
    slowRoundTrip: (blob: Uint8Array) => Promise<Uint8Array>;

    /** An async factory: the handle is registered on the awaiting thread. */
    openSlowly: (bundle: Bundle) => Promise<Session>;
  }

  /**
   * @handle
   */
  export interface Session {
    bundle: () => Bundle;
    head: () => Item;
    reader: (prefix: string) => Reader;
  }

  /**
   * @fold
   */
  export interface Reader {
    /** @optional */
    lookup: (key: string) => string;
    /** @throws */
    require: (key: string) => string;
    entry: (key: string) => Entry;
  }

  /**
   * @fold
   */
  export interface Entry {
    /** @optional */
    size: () => bigint;
    /** @throws */
    load: () => Uint8Array;

    /**
     * Async two levels down a `@fold` chain, with both out-parameters — so the chain is
     * replayed by `_Start` while `cok` and `cerr` are written by `_Await`.
     * @optional
     * @throws
     */
    slowLoad: () => Promise<Uint8Array>;
  }
}
