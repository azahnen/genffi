/**
 * A model type referenced *only* through an array. This is the shape that makes
 * `typescript-json-schema` inline the whole body as `items` rather than emitting a
 * `$ref` — distinct from `cross-reference.fixtures.ts`, where an additional direct
 * reference hoists the body and the array position becomes a ref to the hoisted
 * anonymous definition instead.
 */
namespace Ts2xModel {
  export namespace Config {
    /** Configuration for a single blob store. */
    export type StoreConfig = {
      src: string;
    };

    export type DaemonConfig = {
      host: string;
      stores: StoreConfig[];
    };
  }
}
