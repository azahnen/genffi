/**
 * Fixture for the Go **model** target (`src/go/model.ts`), which was reached only through
 * `examples/` and had 5% coverage — every branch below was untested, including the two
 * that make the flagship example's output fail `go build` (#55, #56).
 *
 * The namespaces cover the four shapes the target renders differently:
 *
 *   `Consts` / `Enums` — the reserved namespaces, which become `consts.go` / `enums.go`
 *                        rather than a struct per member
 *   `Config`           — plain data structs: scalars, `@default`, arrays, and `$ref`s to
 *                        another model type (both direct and through an array)
 *   `Command`          — an `@interface` marker type, so the namespace's structs gain an
 *                        `Is<Interface>()` method and the constructors return the
 *                        interface instead of the struct
 *   `Union`            — an `@interface` over a *union*, which arrives as `anyOf` and
 *                        takes the embedded-pointers branch instead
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

  export namespace Config {
    /** A single store. */
    export type StoreConfig = {
      src: string;
      /** @default true */
      enabled?: boolean;
      level: Enums.LogLevel;
    };

    /** Referencing another model type, directly and through an array. */
    export type DaemonConfig = {
      host: string;
      /** @default 8080 */
      port?: number;
      capacity: bigint;
      tags: string[];
      primary: StoreConfig;
      stores: StoreConfig[];
    };
  }

  export namespace Command {
    /**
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
  }

  export namespace Union {
    export type Left = {
      l: string;
    };

    export type Right = {
      r: string;
    };

    /**
     * An `@interface` that is a union rather than a marker type.
     * @interface
     */
    export type Either = Left | Right;
  }
}
