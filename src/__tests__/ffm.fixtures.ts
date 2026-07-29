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
 * - a `@listener`, which runs the boundary the *other* way: the library posts invocations
 *   and the binding's drain thread collects them. Every argument shape above that behaves
 *   differently on the way out is repeated on the way in, because the cells the drain
 *   allocates are typed by `lang.carrier` and `invokeExact` matches on static types — so a
 *   carrier that is off by one compiles and throws only when it is actually called.
 *
 * Parameter names are unique down the whole fold chain (`prefix`, then `key`) because R2
 * requires it — see `docs/guide/api-contract.md`.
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

    /**
     * Drives the listener: one call, several invocations, so that ordering is observable
     * and not merely plausible. Returns how many it posted, which is what the caller
     * compares its own tally against.
     */
    emit: (of: Bundle, events: Events) => int;

    /**
     * The same thing through a `@scoped` listener, whose Java overload takes the interface
     * itself and manages the registration around the call. A single-method listener, so the
     * call site can be a lambda — which is the whole point of the tag and the one thing a
     * compile cannot prove is *usable*.
     * @scoped
     */
    count: (of: Bundle, ticks: Ticks) => int;

    /**
     * Async and `@scoped` together, which is the combination where the tag's two halves
     * come apart: the *call* is over as soon as `_Start` returns and the *operation* is not,
     * so the registration has to be released by the future rather than by the method. The
     * observable consequence — and the reason this is worth running rather than compiling —
     * is that the future the caller holds completes only after the release, and releasing
     * waits for the listener's backlog. So `join()` returning implies every callback has
     * already been delivered, with no sleep and no latch on the caller's side.
     * @scoped
     */
    countSlowly: (of: Bundle, ticks: Ticks) => Promise<int>;

    /**
     * Asks the listener a question and hands back what it said, so that a two-way callback's
     * answer is observable end to end rather than merely delivered. `@throws` on this side
     * too, because the listener's own failure is what the Go implementation receives and it
     * has to reach the caller from there.
     * @throws
     */
    ask: (label: string, events: Events) => int;
  }

  /**
   * One method, so it is a functional interface and a lambda binds to it.
   * @listener
   */
  export interface Ticks {
    onTick: (index: int) => void;
  }

  /**
   * Called by the library, implemented by the caller. One method per argument shape that
   * behaves differently at the boundary — a scalar of each width, a string, a byte payload
   * with an embedded NUL, a struct by value, an enum ordinal, and an array.
   * @listener
   */
  export interface Events {
    onScalars: (count: int, ratio: number, big: bigint, on: boolean) => void;
    onBlob: (name: string, payload: Uint8Array) => void;
    onItem: (item: Item, encoding: Encoding) => void;
    onNames: (names: string[]) => void;
    onDone: () => void;

    /**
     * Two-way: the library waits for this one. `@throws` is the opt-in and is also where a
     * failed round trip goes, which is why CB001 requires it of anything carrying a value.
     *
     * Its implementation in the test calls **back into the library**, which is the case the
     * `genffi-answer` pool exists for: run inline on the drain thread, the nested invocation
     * would be waiting for the very thread parked inside the downcall that posted it.
     * @throws
     */
    check: (label: string) => int;

    /**
     * `@optional` and `@throws` at once, so that absence and failure are distinguishable at
     * the far end: an empty `Optional` is an answer the caller chose, and an exception is the
     * round trip not producing one.
     * @optional
     * @throws
     */
    resolve: (key: string) => string;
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
