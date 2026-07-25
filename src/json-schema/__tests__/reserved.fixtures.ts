/**
 * Fixture for the two reserved model namespace names.
 *
 * `Consts` and `Enums` are collected like any other namespace by the schema pass, then
 * filtered out of `dataNs` in `generate()`, so the Java and Go model targets render
 * them through their dedicated paths (`Identifiers`, `consts.go`, `enums.go`) instead
 * of emitting a record or struct per member.
 *
 * `Data` is here as the control: a namespace with no special meaning, which must come
 * through as an ordinary data namespace.
 */
namespace Ts2xModel {
  export namespace Enums {
    export enum LogLevel {
      DEBUG = "DEBUG",
      INFO = "INFO",
    }
  }

  export namespace Consts {
    export type Identifiers = {
      /** @default "genffi" */
      product?: string;
    };
  }

  export namespace Data {
    export type Record = {
      level: Enums.LogLevel;
    };
  }
}
