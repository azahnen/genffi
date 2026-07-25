/**
 * genffi example — a small "blob store" domain.
 *
 * Two namespaces are recognized by the generators:
 *
 *   - `Ts2xApi`   — behavioral interfaces + the value types (structs/enums) that
 *                   cross the FFI boundary. Drives: Go api, CGo wrapper, Go stubs.
 *   - `Ts2xModel` — the data model. Drives: JSON Schema, Java, Go model, TS validators.
 *
 * Run `npm run example` to generate code from this file into ./examples/gen.
 */

// ---------------------------------------------------------------------------
// API surface (Ts2xApi) — becomes the FFI-exported functions
// ---------------------------------------------------------------------------

namespace Ts2xApi {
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
  }
}

// ---------------------------------------------------------------------------
// Data model (Ts2xModel) — becomes DTOs / schema / validators
// ---------------------------------------------------------------------------

namespace Ts2xModel {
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
