/**
 * Fixture for a model-only definitions file: `GenModel` and no `GenApi`.
 *
 * The mirror of `api-only`, and a supported mode in its own right — JSON Schema, Java
 * records, Go structs and Ajv validators with no FFI boundary anywhere. The API pass
 * must come back empty rather than throwing.
 */
namespace GenModel {
  export namespace Config {
    export type DaemonConfig = {
      host: string;
      /** @default 8080 */
      port?: number;
    };
  }
}
