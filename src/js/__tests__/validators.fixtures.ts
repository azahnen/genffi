/**
 * Fixture for the TS validator target, covering both code paths in
 * `generateValidators` in one emitted `validate.ts`.
 *
 * `Config` has no `@interface` base and gets per-type validators only — the
 * shape that must *not* produce a dispatcher.
 *
 * `Command` and `Event` are both discriminated unions and both get one. They
 * agree on nothing but that: different namespace names, different base names
 * (`Base` / `Head`), different discriminators (`kind` / `type`). Neither name
 * is part of the contract, so the fixture would look right whichever one an
 * emitter had accidentally privileged — which is exactly why it has two.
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
     * `type`, not `kind`. It gets a dispatcher all the same: the annotations are what
     * the emitter reads, and the names are the consumer's.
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
