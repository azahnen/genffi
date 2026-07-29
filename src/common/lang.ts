import type { BasicType, FunctionType, InterfaceType, VarType } from "./api.ts";
import { isModelType } from "./api.ts";

export type TypeMapping = Record<BasicType, string>;

export type ValueMapping = Record<BasicType, (value: string) => string>;

export type TypeMapper = TypeMapping & {
  toArray: (type: string) => string;
  toCustom?: (type: string) => string;
  /**
   * A `GenModel` type, given by its fully-qualified name. Kept apart from `toCustom`
   * because the two answer opposite questions: a `GenApi` custom type is a C declaration
   * this target emitted, while a model type is a JSON payload and has none — routing one
   * through the other produced `C.GenModel.Command.Base`, a type nothing declares.
   */
  toModel?: (type: string) => string;
};

export type ValueMapper = ValueMapping & {
  toArray: (type: string, value: string) => string;
  toCustom?: (type: string, value: string) => string;
  /** See `TypeMapper.toModel`. */
  toModel?: (type: string, value: string) => string;
};
export type LangMapper = {
  type: (type: string, apiPkg?: string) => string;
  value: (type: string, value: string, prefix?: string) => string;
  isCustom: (type: string) => boolean;
  isArray: (type: string) => boolean;
  bridge: (i: InterfaceType, f: FunctionType, special: Special) => string;
};

/**
 * Types that cannot describe their own extent in C and therefore need a
 * `<name>_length` companion carried alongside them across the boundary.
 *
 * A `GenModel` type is here because it crosses as its JSON encoding: `char*` plus a
 * length, exactly the `Uint8Array` shape, and for the same reason — a payload containing
 * a null byte has to survive, and `strlen` would truncate it.
 */
export const needsLength = (type: string): boolean =>
  type.endsWith("[]") || type === "Uint8Array" || isModelType(type);

/**
 * `api.interfaces`, reordered so that every interface producing a `@fold` is visited
 * before the fold itself.
 *
 * A fold's navigation chain is recorded in `special.folded` when the *producing* method is
 * visited and read back when the folded interface emits its own methods, so a walk in
 * plain declaration order emits a body referencing an unassigned `folded` — with the
 * chain's parameters missing from the signature — for any fold declared above its
 * producer (#50). Ordering the walk instead of ordering the source is what makes
 * declaration order stop mattering.
 *
 * The sort is **stable**: ready interfaces are taken in declaration order, so a source
 * that was already correct comes out in exactly the order it was written and no emitted
 * output moves. That also preserves the first-producer-wins rule a multi-producer fold
 * depends on (FOLD001) — producers keep their relative order, only folds move down.
 *
 * Every walk that records or reads a chain has to use this: `bridgeToLang` through
 * `src/go/cgo.ts`, `exportsOf` for the Java target, and `validateFolds`, which reports
 * *which* producer won.
 */
export const foldOrder = (interfaces: InterfaceType[]): InterfaceType[] => {
  const folds = new Set(interfaces.filter((i) => i.fold).map((i) => i.name));

  if (folds.size === 0) {
    return interfaces;
  }

  const declared = new Set(interfaces.map((i) => i.name));

  // Folded type → the interfaces producing it, all of which must be visited first. A
  // method returning its own interface's type is skipped: it is not a chain link, and as
  // an edge it would be a cycle.
  const producers = new Map<string, Set<string>>();
  for (const i of interfaces) {
    for (const f of i.functions) {
      if (
        folds.has(f.returnType) &&
        declared.has(f.returnType) &&
        f.returnType !== i.name
      ) {
        const set = producers.get(f.returnType) ?? new Set<string>();
        set.add(i.name);
        producers.set(f.returnType, set);
      }
    }
  }

  const ordered: InterfaceType[] = [];
  const visited = new Set<string>();
  const pending = [...interfaces];

  while (pending.length > 0) {
    const ready = pending.findIndex((i) =>
      [...(producers.get(i.name) ?? [])].every((p) => visited.has(p)),
    );

    // Nothing ready means the fold graph has a cycle — mutually producing folds, which no
    // ordering can fix. Take the earliest remaining interface rather than spin: the output
    // is broken either way, and refusing to terminate would be worse than emitting it.
    const [next] = pending.splice(ready === -1 ? 0 : ready, 1);
    visited.add(next.name);
    ordered.push(next);
  }

  return ordered;
};

export const langMapper = (
  typeMapper: TypeMapper,
  valueMapper: ValueMapper,
  bridgeMapping?: BridgeMapping,
): LangMapper => {
  const isCustom = (type: string) =>
    !Object.hasOwn(typeMapper, type) &&
    type[0] === type[0].toUpperCase() &&
    !type.startsWith("[");

  return {
    // The package qualifier belongs on the *element*, so it has to go through
    // `toCustom` rather than in front of the rendered type: an array of a custom type
    // came out as `api.[]Source` instead of `[]api.Source`, which is a syntax error —
    // and one only the implementation stubs could hit, since they are the only caller
    // that passes `apiPkg`.
    type: (type: string, apiPkg?: string) =>
      typeToLang(
        type,
        apiPkg
          ? {
              ...typeMapper,
              toCustom: (custom: string) =>
                `${apiPkg}.${(typeMapper.toCustom ?? ((t: string) => t))(custom)}`,
            }
          : typeMapper,
      ),
    value: (type: string, value: string, prefix = "") =>
      valueToLang(valueMapper, type, value, prefix),
    isCustom,
    isArray: (type: string) => type.endsWith("[]"),
    bridge: (i: InterfaceType, f: FunctionType, special: Special) => {
      if (!bridgeMapping) {
        throw new Error("Bridge mapping not provided");
      }
      return bridgeToLang(i, f, special, bridgeMapping);
    },
  };
};

export type Special = {
  handle: string[];
  fold: string[];
  /**
   * The `@callback` interfaces. A parameter of one of these types crosses as the `int64`
   * listener id rather than as a C declaration, so `paramIn`/`paramOut` have to know the
   * set — it cannot be read off the type name the way `GenModel.` can, and routing it
   * through `toCustom` would emit `C.ProgressListener`, a type nothing declares.
   */
  callback: string[];
  folded: {
    [key: string]: {
      /** The interface whose method produces this fold — see `bridgeToLang`. */
      producer: string;
      params: string[];
      /**
       * Statements the chain's own parameters need before `returnType` can be evaluated —
       * a `GenModel` decode, today. Replayed with the chain, ahead of it.
       */
      pre: string[];
      returnType: string;
    };
  };
};

export type BridgeMapping = {
  handle: string;
  /** The `_Await` parameter carrying the id of the operation to collect. */
  future: string;
  /** What a `_Start` returns — the id itself, whatever the method's own return type. */
  futureReturn: string;
  closer: string;
  /**
   * `callback` is the set of `@callback` interface names, which a parameter of that type
   * needs and no other information in a `VarType` can supply. Both hooks take it because
   * both halves change together: the declaration becomes `int64` and the argument becomes
   * the generated proxy over that id.
   */
  paramIn: (param: VarType, callback: string[]) => string;
  paramOut: (param: VarType, callback: string[]) => string;
  handles: (type: string) => string;
  /** Reads the handle table slot the current export's `handle` parameter names. */
  handleValue: (type: string) => string;
  typeToName: (type: string) => string;
  /** Releases that slot. Takes the handle type's name, not the reading expression. */
  cleanup: (type: string) => string;
  folded: (obj: string) => string;
  obj: (type: string, handle: boolean, fold: boolean) => string;
  wrapper: (iname: string, fname: string) => string;
  wrapped: (iname: string, fname: string) => string;
  call: (obj: string, func: string, params: string[]) => string;
  body1: (
    type: string,
    obj: string,
    func: string,
    params: string[],
  ) => string[];
  body2: (
    f: FunctionType,
    obj: string,
    func: string,
    params: string[],
  ) => string[];
  body3: (
    type: string,
    obj: string,
    func: string,
    params: string[],
  ) => string[];

  /**
   * The body of an async method's `_Start`: register a pending operation, hand the work to
   * a thread of its own, and return the id without waiting.
   *
   * `recv` is the *already resolved* receiver — `bridgeToLang` evaluates the navigation
   * chain synchronously, before this body runs, and hands the result in. That is what lets
   * the async path reuse the sync chain expression verbatim instead of needing a second
   * rendering of it with the marshaling stripped out, and it is sound because resolving a
   * receiver is cheap by construction: a `@handle` is a lock and a slice index, and a
   * `@fold` is documented as an accessor cheap enough to re-derive on every call. The
   * blocking work is the method call, and that is what moves off the calling thread.
   *
   * `paramsIn` are the declared parameters converted to native values. They have to be
   * *passed* to the new thread rather than captured by it: the caller may release the
   * memory they point into the moment `_Start` returns.
   */
  asyncStart: (
    i: InterfaceType,
    f: FunctionType,
    recv: string,
    paramsIn: string[],
  ) => string[];
  /** The body of an async method's `_Await`: collect the result and marshal it out. */
  asyncAwait: (f: FunctionType, returnsHandle: boolean) => string[];

  /**
   * Statements that have to run before the call, for a parameter whose conversion is not
   * one expression. A JSON decode is the case that needed it: it yields a value *and* an
   * error, so it cannot be inlined into the argument list the way `C.GoString(x)` is.
   *
   * `zero` is the export's own return type, which a statement bailing out early needs to
   * produce a value of — only the caller can compute it. `paramOut` names whatever local
   * these statements bound.
   */
  paramPre?: (p: VarType, f: FunctionType, zero: string) => string[];
  /**
   * The rendered return type of an export, for a body that has to return before it has a
   * value. The mirror question to `return` and answered from the same three arguments, so
   * that a caller bailing out does not have to re-derive which shape it is in.
   */
  zero?: (type: string, handle: boolean, fold: boolean) => string;

  paramRet: (f: FunctionType) => string[];
  return: (type: string, handle: boolean, fold: boolean) => string;
  funcDef: (
    name: string,
    params: string,
    returns: string,
    body: string,
  ) => string;
};

export const typeToLang = (
  type: string,
  {
    toArray,
    toCustom = (type: string) => type,
    toModel,
    ...mapping
  }: TypeMapper,
): string => {
  const isArray = type.endsWith("[]");
  const typ = isArray ? type.substring(0, type.length - 2) : type;

  if (!Object.hasOwn(mapping, typ)) {
    if (type.startsWith("[")) {
      throw new Error(`Tuples not supported: ${type}`);
    }
    if (type[0] === type[0].toLowerCase()) {
      throw new Error(`Unknown type: ${type}`);
    }
    // Ahead of `toCustom`, which every capitalized name would otherwise reach. A target
    // that declares no `toModel` has no spelling for a model type, and saying so is the
    // point — silently falling through emits a plausible name for a type that does not
    // exist. API014 refuses the array form, so only the scalar one is answered here.
    if (isModelType(typ) && !isArray) {
      if (!toModel) {
        throw new Error(`No mapping for GenModel type: ${type}`);
      }

      return toModel(typ);
    }
  }

  const mappedType = Object.hasOwn(mapping, typ)
    ? mapping[typ as BasicType]
    : toCustom(typ);

  return isArray ? toArray(mappedType) : mappedType;
};

export const valueToLang = (
  {
    toArray,
    toCustom = (_type: string, value: string) => value,
    toModel,
    ...mapping
  }: ValueMapper,
  type: string,
  value: string,
  prefix: string,
): string => {
  const isArray = type.endsWith("[]");
  const typ = isArray ? type.substring(0, type.length - 2) : type;

  if (!Object.hasOwn(mapping, typ)) {
    if (type.startsWith("[")) {
      throw new Error(`Tuples not supported: ${type}`);
    }
    if (type[0] === type[0].toLowerCase()) {
      throw new Error(`Unknown type: ${type}`);
    }
    if (isModelType(typ) && !isArray) {
      if (!toModel) {
        throw new Error(`No mapping for GenModel type: ${type}`);
      }

      return type === "void"
        ? toModel(typ, value)
        : `${prefix}${toModel(typ, value)}`;
    }
  }

  // Array-ness is decided *first*. Resolving the element against the scalar mapping
  // before considering it dropped the array entirely, so a `string[]` was handed whole
  // to `C.CString` while the declared type said `**C.char` — the value mapper and
  // `typeToLang` above disagreed about the same type, and only custom-element arrays
  // ever reached `toArray` (#43).
  const mappedType = isArray
    ? toArray(typ, value)
    : Object.hasOwn(mapping, typ)
      ? mapping[typ as BasicType](value)
      : toCustom(typ, value);

  return type === "void" ? mappedType : `${prefix}${mappedType}`;
};

export const bridgeToLang = (
  i: InterfaceType,
  f: FunctionType,
  special: Special,
  bridge: BridgeMapping,
): string => {
  const func = bridge.wrapped(i.name, f.name);
  const cfunc = bridge.wrapper(i.name, f.name);
  const paramHandle = i.handle ? [bridge.handle] : [];
  const closer =
    f.params.length === 1 &&
    special.handle.includes(f.params[0].type) &&
    f.returnType === bridge.closer;
  const closerType = closer ? f.params[0].type : "";
  const closerHandle = closer
    ? bridge.handleValue(bridge.typeToName(closerType))
    : "";
  const paramsIn = closer
    ? [bridge.handle]
    : f.params.map((p) => bridge.paramIn(p, special.callback));
  const paramsOut = closer
    ? [closerHandle]
    : f.params.map((p) => bridge.paramOut(p, special.callback));
  const obj = bridge.obj(i.name, i.handle, i.fold);

  // Given the *type* whose slot is released, not the expression that reads it: reading a
  // handle and clearing it are two different accessor calls now that both go through the
  // lock, so the emitter cannot derive one from the other.
  const cleanup = closer ? bridge.cleanup(bridge.typeToName(closerType)) : "";

  // Ahead of every body shape, and outside the fold branch below, because a parameter has
  // to be decoded whichever of the three the method turns out to be — and a fold producer
  // records this chain link's parameters, so the prologue belongs with them. A closer's
  // one parameter is the handle, which needs none.
  const zero = bridge.zero
    ? bridge.zero(
        f.returnType,
        special.handle.includes(f.returnType),
        special.fold.includes(f.returnType),
      )
    : "";
  const prologue =
    closer || !bridge.paramPre
      ? []
      : f.params.flatMap((p) => bridge.paramPre?.(p, f, zero) ?? []);

  const returnsNew = [];

  if (special.handle.includes(f.returnType)) {
    returnsNew.push(bridge.body1(f.returnType, obj, func, paramsOut));
  } else if (f.returnOptional || f.throws) {
    returnsNew.push(bridge.body2(f, obj, func, paramsOut));
  } else {
    returnsNew.push(bridge.body3(f.returnType, obj, func, paramsOut));
  }
  const returns = returnsNew.flat().join("\n  ");

  const returnType = bridge.return(
    f.returnType,
    special.handle.includes(f.returnType),
    special.fold.includes(f.returnType),
  );
  const paramsFolded = i.fold ? special.folded[i.name]?.params || [] : [];
  const foldedPre = i.fold ? special.folded[i.name]?.pre || [] : [];
  const folded = i.fold
    ? `${[...foldedPre, special.folded[i.name]?.returnType || ""].join("\n  ")}\n`
    : "";

  const newParams = bridge.paramRet(f);

  if (special.fold.includes(f.returnType)) {
    // A folded type is reached by replaying its whole navigation chain inside every
    // exported function, and the chain is recorded here, under the folded type's name
    // alone. So a type produced by two different parents can only keep one of them —
    // most often through `extends`, where the subinterface re-emits the parent's
    // producer method and would otherwise steal the chain out from under it. Keep the
    // *first* producer in declaration order, which is the one a reader of the source
    // would expect, and let validation report the second. Overwriting instead makes
    // the winner depend on interface order and silently leaves the other parent's path
    // unreachable from the C ABI.
    if (Object.hasOwn(special.folded, f.returnType)) {
      return "";
    }

    const multi = Object.hasOwn(special.folded, i.name);
    const params = multi ? special.folded[i.name].params : paramHandle;
    const ret = multi ? special.folded[i.name].returnType : bridge.folded(obj);
    // The chain's own prologue accumulates with its parameters, and for the same reason:
    // both are replayed inside every export below this link, so a producer that takes a
    // `GenModel` type needs its decode replayed too — the navigation expression names the
    // local that decode bound.
    const pre = multi ? special.folded[i.name].pre : [];

    special.folded[f.returnType] = {
      producer: i.name,
      params: [...params, ...paramsIn],
      pre: [...pre, ...prologue],
      returnType: bridge.call(ret, func, paramsOut),
    };
    return "";
  }

  // An async method is two exported functions rather than one, and the split is where the
  // out-parameters go: `_Start` takes the declared parameters and returns an id, and
  // `_Await` takes that id and writes `clen`, `cok` and `cerr` — none of which has an
  // answer yet when `_Start` returns. Kept in step with `exportsOf`, which describes the
  // same pair for the Java target.
  if (f.async) {
    // The prologue goes in `_Start`, ahead of the `go` statement. That is where the rest
    // of the argument marshaling already happens — the Go spec evaluates a `go`
    // statement's arguments in the calling goroutine — and it is what keeps the memory
    // contract intact: the caller still only has to keep its arguments alive for the
    // duration of `_Start`. A decode that fails has no `cerr` to write into, `cerr`
    // belonging to `_Await`, so `paramPre` hands back an already-failed future instead.
    const start = bridge.funcDef(
      `${cfunc}_Start`,
      [...paramsFolded, ...paramHandle, ...paramsIn].join(", "),
      bridge.futureReturn,
      `${folded}${[...prologue, ...bridge.asyncStart(i, f, obj, paramsOut)].join("\n  ")}`,
    );

    const await_ = bridge.funcDef(
      `${cfunc}_Await`,
      [bridge.future, ...newParams].join(", "),
      returnType,
      bridge.asyncAwait(f, special.handle.includes(f.returnType)).join("\n  ") +
        cleanup,
    );

    return `${start}\n\n${await_}`;
  }

  const allParams = [
    ...paramsFolded,
    ...paramHandle,
    ...paramsIn,
    ...newParams,
  ].join(", ");

  const before = prologue.length > 0 ? `${prologue.join("\n  ")}\n  ` : "";

  return bridge.funcDef(
    cfunc,
    allParams,
    returnType,
    `${folded}${before}${returns}${cleanup}`,
  );
};
