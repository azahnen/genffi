/**
 * A `GenApi` enum with **no string values**, which is the shape that used to emit Go
 * refusing to compile: `enumToGo` wrote `const EncodingRAW Encoding = 0` under
 * `type Encoding string` (#63). Every enum in `examples/` and in every other fixture
 * happens to be written `RAW = "RAW"`, which is exactly why nothing caught it.
 *
 * Both the implicit form (`FS`, numbered by declaration) and an explicit value are here,
 * because the ordinal that crosses is the **declaration index** either way — `GIT = 7`
 * still crosses as 1. The struct field and the two method positions are what pull the
 * conversion functions in: `enumMapper` has to compare against the Go constants, not
 * against member-name strings.
 */
export namespace GenApi {
  export enum SourceType {
    FS,
    GIT = 7,
  }

  export type Source = {
    src: string;
    typ: SourceType;
  };

  /** @singleton */
  export interface Loader {
    load: (typ: SourceType) => string;
    kindOf: (source: Source) => SourceType;
    describe: (source: Source) => string;
  }
}
