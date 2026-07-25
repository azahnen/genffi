/**
 * Fixture for a model-only definitions file: `Ts2xModel` and no `Ts2xApi`.
 *
 * The mirror of `api-only`, and a supported mode in its own right — JSON Schema, Java
 * records, Go structs and Ajv validators with no FFI boundary anywhere. The API pass
 * must come back empty rather than throwing.
 */
namespace Ts2xModel {
  export namespace Config {
    export type DaemonConfig = {
      host: string;
      /** @default 8080 */
      port?: number;
    };
  }
}
