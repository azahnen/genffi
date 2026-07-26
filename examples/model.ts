/**
 * genffi example — the **typed service** pattern (P2), over a small "blob store" domain.
 *
 * Two namespaces are recognized by the generators:
 *
 *   - `GenApi`   — behavioral interfaces + the value types (structs/enums) that
 *                   cross the FFI boundary. Drives: Go api, CGo wrapper, Go stubs.
 *   - `GenModel` — the data model. Drives: JSON Schema, Java, Go model, TS validators.
 *
 * This is the only example that drives *every* target, and the one to read for what a
 * value looks like as it crosses: structs, enums, arrays of both, the `int` marker, byte
 * payloads, `@optional` / `@throws`, and an async method.
 *
 * What it deliberately does **not** show, so that each example owns one story:
 *
 *   - the single byte-in / byte-out surface — that is the whole of
 *     [`command-model.ts`](./command-model.ts), and a `CommandHandler` here would make
 *     this file demonstrate both of two mutually exclusive patterns at once
 *   - `@fold` navigation chains and `extends` — [`fold-model.ts`](./fold-model.ts) owns
 *     those, at two levels and with the safe/unsafe forms side by side
 *   - a model with no API at all — [`data-model.ts`](./data-model.ts)
 *
 * Run `npm run example` to generate code from this file into ./examples/gen.
 */

// ---------------------------------------------------------------------------
// API surface (GenApi) — becomes the FFI-exported functions
// ---------------------------------------------------------------------------

namespace GenApi {
  /**
   * A 32-bit integer. TypeScript has only `number`, so genffi recognizes this alias by
   * name — but only when it is *branded* like this: a plain `type int = number`
   * resolves straight back to `number` and every use of it would silently become a
   * `float64`. Declare it once per API file; generation reports **API012** if the brand
   * is missing.
   */
  export type int = number & { readonly __int: unique symbol };

  export enum SourceType {
    FS = "FS",
    GIT = "GIT",
    S3 = "S3",
    HTTP = "HTTP",
  }

  export enum ContentType {
    BLOBS = "BLOBS",
    CONFIGS = "CONFIGS",
  }

  export type StoreSource = {
    src: string;
    typ: SourceType;
    content: ContentType;
  };

  export type StoreCfg = {
    sources: StoreSource[];
  };

  export type StoreStatus = {
    ready: boolean;
    progress: number;
    /** `int` rather than `number`, so this crosses as a C `int` and not a `double`. */
    pending: int;
  };

  /**
   * Global entry point that opens/closes stores.
   * @singleton
   */
  export interface Stores {
    open: (cfg: StoreCfg) => Store;
    close: (store: Store) => void;
  }

  /**
   * A stateful, opened store. Passed across the boundary by handle.
   * @handle
   */
  export interface Store {
    config: () => StoreCfg;
    status: () => StoreStatus;

    /**
     * An array of a *custom* element type coming back. Each element is marshaled in
     * turn and the array carries one length companion — which is why an array of
     * `Uint8Array` is refused (API011): those elements would each need their own.
     */
    sources: () => StoreSource[];

    /** `int` in both directions: parameter and return. */
    retry: (attempts: int) => int;

    /**
     * `@optional` adds a `cok *C.short` out-parameter; Go returns `(T, bool)`.
     * @optional
     */
    size: () => bigint;

    /**
     * `@throws` adds a `cerr **C.char`; Go returns `(T, error)`.
     * @throws
     */
    syncToFs: (path: string) => string;

    /**
     * Async: `Promise<T>` and nothing else. This becomes a non-blocking
     * `Store_Prefetch_Start` returning a future id, plus a `Store_Prefetch_Await` that
     * produces the bytes — and a `CompletableFuture<byte[]>` in Java. The Go
     * implementation stays an ordinary blocking method; the wrapper supplies the
     * goroutine.
     *
     * The payload is bytes rather than a string on purpose: a `Uint8Array` crosses with
     * its own length, so an embedded NUL survives. A `string` is NUL-terminated and
     * would be truncated at the first one.
     *
     * @throws
     */
    prefetch: (path: string) => Promise<Uint8Array>;
  }
}

// ---------------------------------------------------------------------------
// Data model (GenModel) — becomes DTOs / schema / validators
// ---------------------------------------------------------------------------

namespace GenModel {
  export namespace Enums {
    export enum LogLevel {
      DEBUG = "DEBUG",
      INFO = "INFO",
      WARN = "WARN",
      ERROR = "ERROR",
    }
  }

  export namespace Config {
    /** Configuration for a single blob store. */
    export type StoreConfig = {
      src: string;
      /** @default true */
      enabled?: boolean;
      level: Enums.LogLevel;
    };

    /** Top-level daemon configuration. */
    export type DaemonConfig = {
      host: string;
      /** @default 8080 */
      port?: number;
      level: Enums.LogLevel;
      /** Referencing another model type, both directly and through an array. */
      primary: StoreConfig;
      stores: StoreConfig[];
    };
  }
}
