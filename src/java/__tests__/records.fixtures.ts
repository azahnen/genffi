/**
 * Fixture for the Java target, which had no tests of its own at all (0% of
 * `src/java/**`) — `examples/model.ts` reached it only end to end, and covers neither
 * the discriminated union nor most of the type mappings.
 *
 * Packed deliberately so one generated package exercises every branch of
 * `generateJava` / `generateDataRecord` / `generateInterface` /
 * `generateIdentifiersClass`:
 *
 *   `Consts` / `Enums`   — the two reserved namespaces, which are pulled out of the
 *                          per-namespace loop and rendered into `Identifiers` instead
 *   `Command`            — `@interface` + `@discriminator kind`, so the namespace emits
 *                          a Jackson-annotated interface plus records that implement it
 *                          and re-declare `kind` as a const accessor
 *   `Config`             — every scalar mapping (`String`, `Double`, `Integer`, `Long`,
 *                          `Boolean`), `@default`, `@optional`, arrays of a basic and of
 *                          a referenced type, a bare object, and a `$ref` to another
 *                          model type
 *
 * `Config` is also the namespace the test passes as a `classSuffixes` entry, so `Store`
 * here becomes `StoreConfig` in Java — the downstream naming convention, and the only
 * thing that exercises `getName`.
 */
namespace Ts2xModel {
  export namespace Enums {
    export enum LogLevel {
      DEBUG = "DEBUG",
      ERROR = "ERROR",
    }
  }

  export namespace Consts {
    /** The schema version every payload carries. */
    export type Version = "1";
  }

  export namespace Command {
    /**
     * The base of the command union.
     * @interface
     * @discriminator kind
     */
    export type Base = {
      kind: string;
    };

    /** Open a store. */
    export type OpenStore = {
      kind: "OpenStore";
      src: string;
    };

    /** Close a store by id. */
    export type CloseStore = {
      kind: "CloseStore";
      id: number;
    };

    /**
     * The discriminator declared *last* rather than first. Nothing else in the
     * repository does, and the record emitter counts skipped const properties when it
     * decides where the parameter list ends — see the trailing-comma test.
     */
    export type Ping = {
      at: string;
      kind: "Ping";
    };
  }

  export namespace Config {
    /** A single store. */
    export type Store = {
      src: string;
      /** @default true */
      enabled?: boolean;
      /** @optional */
      label?: string;
      /** An `@optional` whose type is a `$ref` rather than a scalar. */
      /** @optional */
      fallback?: Enums.LogLevel;
      /** A reference into the reserved `Consts` namespace. */
      version: Consts.Version;
      /** @hide */
      secret?: string;
      level: Enums.LogLevel;
    };

    /** Every remaining shape the type mapper can produce. */
    export type Daemon = {
      host: string;
      /** @default 8080 */
      port?: number;
      /** @TJS-type integer */
      workers: number;
      capacity: bigint;
      debug: boolean;
      tags: string[];
      labels: { [key: string]: string };
      primary: Store;
      stores: Store[];
    };
  }
}
