/**
 * The `GenModel` leg of `node-build.test.ts`: every position a model type crosses the Node
 * binding in, built into a real library and run. `ffm.fixtures.ts` has no model types, so
 * without this the JSON path through the binding only ever reached `tsc`.
 */
export namespace GenApi {
  /** @singleton */
  export interface Lab {
    /** Polymorphic both ways: the subtype must come back discriminated, not as the base. */
    scale: (shape: GenModel.Shape.Base, factor: number) => GenModel.Shape.Base;
    /** A plain model type with nested arrays, an object and a `bigint`. */
    grow: (doc: GenModel.Paper.Doc) => GenModel.Paper.Doc;
    /** The `bigint` as Go decoded it, as text, so precision is judged on the Go side. */
    bigText: (doc: GenModel.Paper.Doc) => string;
    /** @optional */
    find: (title: string) => GenModel.Paper.Doc;
    /** @throws */
    area: (shape: GenModel.Shape.Base) => number;
    open: (doc: GenModel.Paper.Doc) => Book;
    close: (book: Book) => void;
    /** @scoped */
    watch: (shape: GenModel.Shape.Base, watcher: Watcher) => number;
    /** @throws */
    consult: (doc: GenModel.Paper.Doc, oracle: Oracle) => GenModel.Shape.Base;
    /** What `Oracle.maybe` answered, as text. @throws */
    ponder: (title: string, oracle: Oracle) => string;
  }

  /** @handle */
  export interface Book {
    /** @throws */
    later: (shape: GenModel.Shape.Base) => Promise<GenModel.Shape.Base>;
    section: (filter: GenModel.Paper.Doc) => Section;
  }

  /** @fold */
  export interface Section {
    heading: (suffix: string) => string;
  }

  /** @listener */
  export interface Watcher {
    onShape: (shape: GenModel.Shape.Base) => void;
    onDoc: (doc: GenModel.Paper.Doc) => void;
  }

  /** @listener */
  export interface Oracle {
    /** A model type answered back, the one way a model crosses from a listener. @throws */
    pick: (doc: GenModel.Paper.Doc) => GenModel.Shape.Base;
    /** The same, with "nothing" as an answer. @optional @throws */
    maybe: (title: string) => GenModel.Shape.Base;
  }
}

export namespace GenModel {
  export namespace Shape {
    /**
     * @interface
     * @discriminator kind
     */
    export type Base = {
      kind: string;
    };

    export type Circle = {
      kind: "Circle";
      radius: number;
    };

    export type Rect = {
      kind: "Rect";
      w: number;
      h: number;
    };
  }

  export namespace Paper {
    export type Meta = {
      key: string;
      value: number;
    };

    export type Doc = {
      title: string;
      tags: string[];
      grid: number[][];
      meta: Meta;
      parts: Meta[];
      big: bigint;
    };
  }
}
