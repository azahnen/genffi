/**
 * genffi example — the "command handler" pattern.
 *
 * Instead of exposing a rich, strongly-typed FFI surface (see `model.ts`), the API
 * collapses to a SINGLE byte-in / byte-out function. All the domain richness moves
 * into the data model as a discriminated union of commands, carried as JSON.
 *
 *   - `Ts2xApi`   — one `@singleton` with `execute: (Uint8Array) => Uint8Array`.
 *   - `Ts2xModel` — a namespace named exactly `Command`, holding a `Base` union type
 *                   plus one concrete type per command. This drives JSON Schema, DTOs,
 *                   and (because the namespace is named `Command`) a `validateCommand`
 *                   dispatcher in the generated TS validators.
 *
 * Your Go implementation of `execute` deserializes the JSON bytes into a Command,
 * switches on its discriminator, and serializes a JSON response back out.
 *
 * Run `npm run example:command` to generate into ./examples/gen-command.
 *
 * NOTE: the `Command` namespace name and the `Base` type name are required by the
 * generator (hard-coded in src/js/index.ts) — renaming either silently disables the
 * `validateCommand` dispatcher.
 */

// ---------------------------------------------------------------------------
// API surface (Ts2xApi) — a single byte-in / byte-out function
// ---------------------------------------------------------------------------

namespace Ts2xApi {
  /**
   * The whole FFI surface: one function. `command` and the return value are
   * JSON-encoded `Command` objects.
   * @singleton
   */
  export interface CommandHandler {
    execute: (command: Uint8Array) => Uint8Array;
  }
}

// ---------------------------------------------------------------------------
// Command model (Ts2xModel.Command) — the discriminated union carried as JSON
// ---------------------------------------------------------------------------

namespace Ts2xModel {
  export namespace Command {
    /**
     * The base type of the command union. Every concrete command carries the
     * `kind` discriminator. `@interface` marks it as the polymorphic base;
     * `@discriminator` names the property used to tell subtypes apart.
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

    /** Query the status of an opened store. */
    export type StoreStatus = {
      kind: "StoreStatus";
      id: number;
    };
  }
}
