/**
 * genffi example — a `GenModel` with **no `GenApi` at all**: genffi as a plain DTO
 * generator, with no FFI boundary anywhere in the output.
 *
 * This is use case A6 in [docs/use-cases.md](../docs/use-cases.md), and the mirror image
 * of [`fold-model.ts`](./fold-model.ts), which is API-only. One JSON Schema, one set of
 * Java records, one Go package of structs, one Ajv validator module — and nothing to
 * link, load or `dlopen`.
 *
 * It is also where the three `java` knobs that shape the *naming* of the model are shown,
 * because a DTO generator is where they matter:
 *
 *   - `classSuffixes` — `Config.Store` becomes `StoreConfig` in Java rather than `Store`
 *   - `hooks`         — a callback per namespace and per class, as they are emitted
 *   - `additionalClasses` — extra files appended to the same output
 *
 * See [`scripts/example-data.ts`](../scripts/example-data.ts) for all three.
 *
 * Run `npm run example:data` to generate into ./examples/gen-data.
 */

namespace GenModel {
  /**
   * A reserved namespace: its members are rendered into Java's `Identifiers` interface
   * and Go's `enums.go`, never into a record or struct of their own.
   */
  export namespace Enums {
    export enum LogLevel {
      DEBUG = "DEBUG",
      INFO = "INFO",
      WARN = "WARN",
      ERROR = "ERROR",
    }
  }

  /** The other reserved namespace — constants, referenced by type. */
  export namespace Consts {
    /** The schema version every payload carries. */
    export type Version = "1";
  }

  export namespace Config {
    /** Configuration for a single blob store. */
    export type Store = {
      src: string;

      /** Absent means `true`, rather than meaning `false`. */
      /** @default true */
      enabled?: boolean;

      /** `@optional` is the other absence: no default, just possibly not there. */
      /** @optional */
      label?: string;

      /** A reference into `Consts`: a fixed accessor, not a constructor parameter. */
      version: Consts.Version;

      level: Enums.LogLevel;
    };

    /** Top-level daemon configuration. */
    export type Daemon = {
      host: string;

      /** @default 8080 */
      port?: number;

      /** A 64-bit integer. `number` would be a `double` in every target. */
      capacity: bigint;

      tags: string[];

      /** Referencing another model type, both directly and through an array. */
      primary: Store;
      stores: Store[];
    };
  }
}
