import type { ApiType, FunctionType, Type, VarType } from "./api.ts";
import { twoWay } from "./api.ts";
import { foldOrder, needsLength } from "./lang.ts";
import { firstLetterUpperCase } from "./schema.ts";

/**
 * What a two-way callback's answer is called in `<Iface>_<Method>_Return`, and therefore what
 * its length companion is called too (`value_length`, the same `<name>_length` convention
 * every length-carrying parameter follows).
 *
 * Shared rather than spelled twice: the Go export declares the parameter and the Java binding
 * passes it, and a disagreement between the two would be a linker-level argument mismatch
 * rather than a compile error. It cannot collide with anything the author wrote — `_Return`
 * takes none of the method's declared parameters.
 */
export const ANSWER = "value";

/**
 * The C ABI as data, independent of any emitter.
 *
 * `bridgeToLang` (`lang.ts`) already works this out — which parameters an export takes,
 * in which order, and what it returns — but it does so *while* writing Go, so the answer
 * only ever exists as rendered Go source. The Java binding needs the same answer twice,
 * as structure: once for the `FunctionDescriptor` handed to the FFM linker, and once for
 * the signature of the wrapper method that calls it.
 *
 * So this is a second reading of the same rules rather than a refactor of the first —
 * deliberately, because rewriting `bridgeToLang` onto this descriptor would churn every Go
 * snapshot at the same time as introducing a new target. The two are pinned together by
 * `__tests__/exports.test.ts`, which renders every descriptor back to a Go signature and
 * requires it to appear verbatim in what the CGo wrapper emitted — and they share
 * `foldOrder`, so the one ordering rule they both depend on has a single definition.
 */

/** One parameter of an exported C function, in declaration order. */
export type ExportParam =
  /** The `int64` index into a `@handle` table — `of` names the interface it indexes. */
  | { kind: "handle"; of: string }
  /** A parameter written in the source. Carries a `<name>_length` if `needsLength`. */
  | { kind: "value"; v: VarType }
  /** `clen *C.size_t` — the extent of a length-carrying return. */
  | { kind: "clen" }
  /** `cok *C.short` — `@optional` presence, written on both branches. */
  | { kind: "cok" }
  /** `cerr **C.char` — `@throws`, a caller-owned string when non-NULL. */
  | { kind: "cerr" }
  /** The `int64` id of a pending operation, taken by an async method's `_Await`. */
  | { kind: "future" }
  /** The `int64` id of a pending upcall, taken by a callback's `_Args` accessor. */
  | { kind: "inv" }
  /**
   * An **outbound** argument of a callback method: `T*`, plus a `size_t*` when
   * `needsLength`. The direction is the whole difference from `kind: "value"` — the
   * library writes it, the caller reads it and owns whatever it points at, exactly as
   * for a return value.
   */
  | { kind: "out"; v: VarType }
  /**
   * `ok short` on a two-way callback's `_Return` — the caller's answer to an `@optional`
   * method. Distinct from `cok`, and the direction is the whole of why: that one is a
   * pointer to the caller's storage for the library to write, and this one is the answer
   * itself, arriving by value.
   */
  | { kind: "rok" }
  /**
   * `err *C.char` on a two-way callback's `_Return`, NULL when the callback succeeded.
   * One indirection shallower than `cerr` for the same reason `rok` is not `cok`: the
   * library reads this rather than writing it, and the string stays the caller's to free.
   */
  | { kind: "rerr" };

export type ExportReturn =
  | { kind: "void" }
  /** A factory: returns the `int64` index of a newly registered `@handle`. */
  | { kind: "handle"; of: string }
  | { kind: "value"; type: Type }
  /** The `int64` id an async method's `_Start` hands back before the work is done. */
  | { kind: "future" };

/**
 * Which half of an async method's pair an export is. Absent on a synchronous export,
 * which is the whole call.
 *
 * The split exists because the C ABI is synchronous and the operation is not: `_Start`
 * takes the declared parameters and returns a future id without blocking, and `_Await`
 * takes that id and produces the value. The out-parameters belong to `_Await` — the
 * error, the presence flag and the length are not known when `_Start` returns.
 */
export type Phase = "start" | "await";

export type CExport = {
  /** The flat C symbol — `<Interface>_<Method>`, plus `_Start`/`_Await` when async. */
  symbol: string;
  /** The interface that declared the method. */
  iface: string;
  func: FunctionType;
  params: ExportParam[];
  returns: ExportReturn;
  /**
   * Set when this export is a [closer](../../docs/guide/api-contract.md#the-closer): its
   * single declared parameter has been replaced by the handle index, and calling it
   * releases the named `@handle` type's slot.
   */
  closes?: string;
  /** Set on both halves of an async method's pair, absent on a synchronous export. */
  phase?: Phase;
  /**
   * Set on a callback's `<Iface>_<Method>_Args` accessor, which runs the boundary the
   * other way round: the library posted the invocation and the caller is collecting its
   * arguments. `ordinal` is the global method ordinal `Callback_Next` reports, assigned
   * by declaration index across every `@callback` interface — part of the ABI, so append
   * only.
   *
   * `phase` distinguishes the two exports a **two-way** method claims, which share one
   * ordinal because the ordinal names the *method*: `args` collects the arguments,
   * `return` carries the caller's answer back. The same split `Phase` describes for an
   * async pair, and for the same reason — one declared method, two C calls.
   */
  upcall?: { ordinal: number; phase: "args" | "return" };
};

/** How a `@fold` type is reached from the root handle. */
export type FoldChain = {
  /** The interface whose method produces it — first in declaration order wins. */
  producer: string;
  /** That interface's method. Not exported: it has no C-representable return. */
  method: string;
  /** Every parameter the chain needs, the root handle included. */
  params: ExportParam[];
};

export type Exports = {
  exports: CExport[];
  /** Keyed by folded type name, as `special.folded` is. */
  folds: Record<string, FoldChain>;
};

export const exportsOf = (api: ApiType): Exports => {
  const handles = new Set(
    api.interfaces.filter((i) => i.handle).map((i) => i.name),
  );
  const folds = new Set(
    api.interfaces.filter((i) => i.fold).map((i) => i.name),
  );

  const chains: Record<string, FoldChain> = {};
  const exports: CExport[] = [];

  // The upcalls first, and in **declaration** order rather than `foldOrder` — the ordinal
  // is what `Callback_Next` reports and what the caller switches on, so it has to be a
  // property of the source, not of whatever order a walk happens to take. A `@callback`
  // interface produces no folds and is skipped by the downcall walk below.
  let ordinal = 0;
  for (const i of api.interfaces.filter((i) => i.callback)) {
    for (const f of i.functions) {
      const symbol = `${firstLetterUpperCase(i.name)}_${firstLetterUpperCase(f.name)}`;

      exports.push({
        symbol: `${symbol}_Args`,
        iface: i.name,
        func: f,
        params: [
          { kind: "inv" },
          ...f.params.map((v) => ({ kind: "out" as const, v })),
        ],
        returns: { kind: "void" },
        upcall: { ordinal, phase: "args" },
      });

      // A two-way method claims a second export, emitted immediately after the accessor it
      // belongs with. The error leg is unconditional: `twoWay` *is* `@throws`, so every
      // answer has somewhere to put a failure and the argument list has one shape rather
      // than one per combination of tags.
      if (twoWay(f)) {
        exports.push({
          symbol: `${symbol}_Return`,
          iface: i.name,
          func: f,
          params: [
            { kind: "inv" },
            ...(f.returnType === "void"
              ? []
              : [
                  {
                    kind: "value" as const,
                    v: { name: ANSWER, type: f.returnType },
                  },
                ]),
            ...(f.returnOptional ? [{ kind: "rok" as const }] : []),
            { kind: "rerr" as const },
          ],
          returns: { kind: "void" },
          upcall: { ordinal, phase: "return" },
        });
      }

      ordinal += 1;
    }
  }

  // `foldOrder`, exactly as `bridgeToLang` is walked — every producer before the fold it
  // produces, so the chain read below has already been recorded. Walking `api.interfaces`
  // directly would describe an empty chain for a fold declared above its producer while
  // Go emitted a full one, and the descriptor is what the Java binding believes.
  for (const i of foldOrder(api.interfaces.filter((i) => !i.callback))) {
    for (const f of i.functions) {
      const own: ExportParam[] = i.handle
        ? [{ kind: "handle", of: i.name }]
        : [];

      // Recognized structurally, not by name: one parameter of a `@handle` type, returning
      // void. The parameter crosses as the index, so it *replaces* the declared one.
      const closes =
        f.params.length === 1 &&
        handles.has(f.params[0].type) &&
        f.returnType === "void"
          ? f.params[0].type
          : undefined;

      const declared: ExportParam[] = closes
        ? [{ kind: "handle", of: closes }]
        : f.params.map((v) => ({ kind: "value" as const, v }));

      // A method producing a `@fold` contributes a link in the navigation chain and no
      // export of its own — there is nothing C-representable to return.
      if (folds.has(f.returnType)) {
        if (Object.hasOwn(chains, f.returnType)) {
          continue;
        }

        const prior = Object.hasOwn(chains, i.name)
          ? chains[i.name].params
          : own;

        chains[f.returnType] = {
          producer: i.name,
          method: f.name,
          params: [...prior, ...declared],
        };
        continue;
      }

      const chain = i.fold ? (chains[i.name]?.params ?? []) : [];

      const out: ExportParam[] = [];
      if (needsLength(f.returnType)) {
        out.push({ kind: "clen" });
      }
      if (f.returnOptional) {
        out.push({ kind: "cok" });
      }
      if (f.throws) {
        out.push({ kind: "cerr" });
      }

      const symbol = `${firstLetterUpperCase(i.name)}_${firstLetterUpperCase(f.name)}`;

      const returns: ExportReturn = handles.has(f.returnType)
        ? { kind: "handle", of: f.returnType }
        : f.returnType === "void"
          ? { kind: "void" }
          : { kind: "value", type: f.returnType };

      // An async method is two exports rather than one. `_Start` carries the declared
      // parameters and hands back a future id; `_Await` carries the id and produces the
      // value, so every out-parameter moves onto it — none of `clen`, `cok` or `cerr` has
      // an answer yet when `_Start` returns.
      //
      // `closes` rides on `_Await`, keeping the invariant that the export carrying it is
      // the one that releases the slot. An async closer is reported as ASY004; this is
      // only what falls out when that diagnostic is not acted on.
      if (f.async) {
        exports.push({
          symbol: `${symbol}_Start`,
          iface: i.name,
          func: f,
          params: [...chain, ...own, ...declared],
          returns: { kind: "future" },
          phase: "start",
        });

        exports.push({
          symbol: `${symbol}_Await`,
          iface: i.name,
          func: f,
          params: [{ kind: "future" }, ...out],
          returns,
          ...(closes ? { closes } : {}),
          phase: "await",
        });

        continue;
      }

      exports.push({
        symbol,
        iface: i.name,
        func: f,
        params: [...chain, ...own, ...declared, ...out],
        returns,
        ...(closes ? { closes } : {}),
      });
    }
  }

  return { exports, folds: chains };
};
