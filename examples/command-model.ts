/**
 * genffi example — the "command handler" pattern.
 *
 * Instead of exposing a rich, strongly-typed FFI surface (see `model.ts`), the API
 * collapses to a SINGLE function. All the domain richness moves into the data model as a
 * discriminated union of commands, carried as JSON.
 *
 *   - `GenApi`   — one `@singleton` whose one method takes and returns a `GenModel` type.
 *   - `GenModel` — a namespace holding a `Base` union type annotated `@interface` and
 *                   `@discriminator`, plus one concrete type per command.
 *
 * The signature names the model type directly, so the JSON is genffi's business rather
 * than yours: it emits `Marshal<T>` / `Unmarshal<T>` into the Go model package — including
 * the discriminator switch a polymorphic base needs — and the wrapper decodes on the way
 * in and encodes on the way out. Your Go `Execute` receives a `model.Base`, switches on
 * it, and returns another one.
 *
 * The C ABI is unchanged by any of that: a JSON payload crosses as `char*` plus a
 * `size_t`, the same shape a `Uint8Array` takes. Adding a command is a change to
 * `GenModel` and to nothing at the boundary.
 *
 * Run `npm run example:command` to generate into ./examples/gen-command.
 */

// ---------------------------------------------------------------------------
// API surface (GenApi) — a single command-in / command-out function
// ---------------------------------------------------------------------------

namespace GenApi {
  /**
   * The whole FFI surface: one function. `command` and the return value are `Command`
   * objects, marshaled to and from JSON as they cross.
   * @singleton
   */
  export interface CommandHandler {
    /**
     * `@throws` is what gives a payload that is not a `Command` somewhere to be reported:
     * the decode error is written to `cerr` before the method is called. Without it the
     * wrapper panics instead, which is the policy an unknown handle already gets.
     * @throws
     */
    execute: (command: GenModel.Command.Base) => GenModel.Command.Base;
  }
}

// ---------------------------------------------------------------------------
// Command model (GenModel.Command) — the discriminated union carried as JSON
// ---------------------------------------------------------------------------

namespace GenModel {
  export namespace Command {
    /**
     * The base type of the command union. Every concrete command carries the
     * `kind` discriminator. `@interface` marks it as the polymorphic base;
     * `@discriminator` names the property used to tell subtypes apart.
     *
     * Both annotations are load-bearing here rather than decorative: they are what the
     * generated `UnmarshalBase` switches on, what Jackson's `@JsonSubTypes` dispatches on,
     * and what the `validateCommand` TypeScript dispatcher branches on. A base with no
     * `@discriminator` cannot be decoded and is refused in a signature (API013).
     *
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
