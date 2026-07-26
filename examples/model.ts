/**
 * genffi example — a small "blob store" domain.
 *
 * Two namespaces are recognized by the generators:
 *
 *   - `GenApi`   — behavioral interfaces + the value types (structs/enums) that
 *                   cross the FFI boundary. Drives: Go api, CGo wrapper, Go stubs.
 *   - `GenModel` — the data model. Drives: JSON Schema, Java, Go model, TS validators.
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
   * A byte-in / byte-out command bus — the canonical FFI shape.
   * @singleton
   */
  export interface CommandHandler {
    execute: (command: Uint8Array) => Uint8Array;
  }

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
    blobReader: (basePath: string) => BlobReader;
    /** `int` in both directions: parameter and return. */
    retry: (attempts: int) => int;
  }

  /**
   * A cheap accessor object whose methods fold into the parent call chain.
   * @fold
   */
  export interface BlobReader {
    path: () => string;
    /** @optional */
    size: () => bigint;
    /** @throws */
    syncBlobsToFs: (path: string) => string;

    /**
     * Async: `Promise<T>` and nothing else. This becomes a non-blocking
     * `BlobReader_Prefetch_Start` returning a future id, plus a
     * `BlobReader_Prefetch_Await` that produces the bytes — and a
     * `CompletableFuture<byte[]>` in Java. The Go implementation stays an ordinary
     * blocking method; the wrapper supplies the goroutine.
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
