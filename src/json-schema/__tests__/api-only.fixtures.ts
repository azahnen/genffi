/**
 * Fixture for an API-only definitions file: `Ts2xApi` and no `Ts2xModel` at all.
 *
 * This is what the downstream consumer actually ships — the whole FFI surface, with the
 * payload carried as opaque JSON bytes, so there is no data model to generate. The
 * schema pass runs unconditionally today even when no model target is configured, so it
 * has to tolerate finding nothing rather than throwing or producing a malformed schema.
 */
namespace Ts2xApi {
  /** @singleton */
  export interface Bridge {
    execute: (command: Uint8Array) => Uint8Array;
  }
}
