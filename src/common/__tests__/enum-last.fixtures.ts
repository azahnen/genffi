/**
 * Same shape as `enum-param.fixtures.ts`, but with the enum declared *last* —
 * after both the struct and the interface that name it.
 *
 * `inspect` walks declarations in source order, so this ordering is what breaks
 * if the `enum` flags are resolved during the walk instead of against the
 * finished registry.
 */
namespace Ts2xApi {
  export type StoreSource = {
    src: string;
    typ: SourceType;
  };

  /** @singleton */
  export interface Loader {
    load: (typ: SourceType) => string;
    describe: (source: StoreSource) => string;
  }

  export enum SourceType {
    FS = "FS",
    GIT = "GIT",
  }
}
