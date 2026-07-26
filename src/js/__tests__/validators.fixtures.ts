/**
 * Fixture for the TS validator target: one ordinary namespace plus a namespace
 * named exactly `Command`, so a single emitted `validate.ts` covers both code
 * paths in `generateValidators` — the per-type `validate<Ns><Type>` exports and
 * the `validateCommand` dispatcher, which only fires for that namespace name.
 *
 * `Event` is a third: a union that is *shaped* like the command one but named
 * nothing like it, so the default emits per-type validators and no dispatcher
 * for it, and `ts.commandNs` / `ts.commandBase` can point the dispatcher at it
 * instead (#18).
 */
namespace GenModel {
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

  export namespace Event {
    /**
     * The base of the second union — named `Head`, not `Base`, and discriminated on
     * `type`, not `kind`. Both names come from the configuration.
     * @interface
     * @discriminator type
     */
    export type Head = {
      type: string;
    };

    export type Started = {
      type: "Started";
      at: number;
    };

    export type Stopped = {
      type: "Stopped";
      code: number;
    };
  }
}
