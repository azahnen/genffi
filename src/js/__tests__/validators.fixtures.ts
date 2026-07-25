/**
 * Fixture for the TS validator target: one ordinary namespace plus a namespace
 * named exactly `Command`, so a single emitted `validate.ts` covers both code
 * paths in `generateValidators` — the per-type `validate<Ns><Type>` exports and
 * the `validateCommand` dispatcher, which only fires for that namespace name.
 */
namespace Ts2xModel {
  export namespace Enums {
    export enum LogLevel {
      DEBUG = "DEBUG",
      ERROR = "ERROR",
    }
  }

  export namespace Config {
    /** Configuration for a single blob store. */
    export type StoreConfig = {
      src: string;
      level: Enums.LogLevel;
    };
  }

  export namespace Command {
    /**
     * The base type of the command union.
     * @interface
     * @discriminator kind
     */
    export type Base = {
      kind: string;
    };

    /** Open a store from a source path. */
    export type OpenStore = {
      kind: "OpenStore";
      src: string;
    };

    /** Close a previously opened store by id. */
    export type CloseStore = {
      kind: "CloseStore";
      id: number;
    };
  }
}
