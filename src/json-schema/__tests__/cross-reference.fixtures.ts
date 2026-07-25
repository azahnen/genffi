/**
 * Fixture for the schema front half: a model type referenced from another type
 * both directly and through an array, plus a second referenced type.
 *
 * Each shape triggers a different `typescript-json-schema` ref artifact:
 *   - `primary: StoreConfig`  hoists StoreConfig's body into `__type`
 *   - `extra: Extra`          hoists Extra's body into `__type_1`
 *   - `stores: StoreConfig[]` inlines StoreConfig's body as `items`
 */
namespace Ts2xModel {
  export namespace Enums {
    export enum LogLevel {
      DEBUG = "DEBUG",
      ERROR = "ERROR",
    }
  }

  export namespace Config {
    /** Configuration for a single blob store. */
    export type StoreConfig = {
      src: string;
      level: Enums.LogLevel;
    };

    export type Extra = {
      note: string;
    };

    export type DaemonConfig = {
      host: string;
      primary: StoreConfig;
      stores: StoreConfig[];
      extra: Extra;
    };
  }
}
