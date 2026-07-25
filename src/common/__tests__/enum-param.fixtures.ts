/**
 * Fixture for the TS → ApiType front half. Kept deliberately small: one enum,
 * one struct referencing it, one interface taking it as a function parameter.
 *
 * The enum is declared *before* its referencing declarations because `inspect`
 * runs a single source-order pass — see the order-dependent enum resolution
 * item in TODO.md.
 */
namespace Ts2xApi {
  export enum SourceType {
    FS = "FS",
    GIT = "GIT",
  }

  export type StoreSource = {
    src: string;
    typ: SourceType;
  };

  /** @singleton */
  export interface Loader {
    load: (typ: SourceType) => string;
    describe: (source: StoreSource) => string;
  }
}
