import type {
  ApiType,
  FunctionType,
  InterfaceType,
  StructType,
  Type,
  VarType,
} from "../common/api.ts";
import { layoutsOf } from "../common/clayout.ts";
import {
  type CExport,
  type ExportParam,
  type Exports,
  exportsOf,
  type FoldChain,
} from "../common/exports.ts";
import { generated } from "../common/generated.ts";
import type { File, Result } from "../common/io.ts";
import { needsLength } from "../common/lang.ts";
import { firstLetterToLowerCase } from "../common/schema.ts";
import { generateFfi } from "./ffi.ts";
import { javaLang, type JavaLang, type JavaModel } from "./lang.ts";

/**
 * The `GenApi`-driven Java target: ordinary Java classes over the C ABI that
 * `src/go/cgo.ts` exports, bound with `java.lang.foreign`.
 *
 * The three lifecycle tags become three shapes, which is the whole point of generating
 * this rather than leaving it to a consumer:
 *
 * - `@singleton` — a final class of static methods. There is one instance, made once by
 *   `InitLibrary`, and nothing for a caller to hold.
 * - `@handle` — a final class wrapping the `int64` index, `AutoCloseable` when the api
 *   declares a [closer](../../docs/api-contract.md#the-closer). It refuses to be used
 *   after close, because the library will not: a closed slot is nil and dereferencing it
 *   panics across the boundary, which in Java means the process dies.
 * - `@fold` — a final class holding the navigation chain. Its producing method makes no
 *   C call at all, exactly as the C ABI has no symbol for it; every method on it replays
 *   the chain, which is what the exports already expect.
 *
 * Everything `java.lang.foreign` lives in `Ffi.java` next door. Nothing here mentions a
 * `MemorySegment` in a signature a caller can see.
 */

/** Locals the emitted bodies introduce. Suffixed so they cannot collide with a parameter. */
const RET = "ret$";
/** The id of a pending async operation, as it is spelled in generated Java. */
const FUTURE = "future$";
const LEN = "len$";
const CLEN = "clen$";
const COK = "cok$";
const CERR = "cerr$";

// Every file of the binding is genffi's own — there is no consumer-supplied content on
// this side, unlike the model half's `additionalClasses`.
const toFile = (name: string, pkg: string, content: string): File => ({
  path: `${pkg.replaceAll(".", "/")}/${name}.java`,
  content: generated(content),
});

const header = (pkg: string, doc: string, imports: string[] = []): string =>
  `package ${pkg};
${imports.length > 0 ? `\n${imports.map((i) => `import ${i};`).join("\n")}\n` : ""}
${doc}`;

//=== value types ===

const generateRecord = (s: StructType, lang: JavaLang, pkg: string): string => {
  const components = s.properties
    .map((p) => `    ${lang.type(p.type)} ${p.name}`)
    .join(",\n");

  const arrays = s.properties.filter((p) => lang.isArray(p.type));

  return `${header(
    pkg,
    `/**
 * A \`GenApi\` struct. Crosses the boundary **by value**; see {@code Ffi} for the layout.
 *${
   arrays.length > 0
     ? `
 * <p>Note the array component${arrays.length === 1 ? "" : "s"} — a record's generated
 * {@code equals} compares ${arrays.length === 1 ? "it" : "them"} by identity, not by
 * content, because that is what {@code Object.equals} does for an array.
 *`
     : ""
 }
 * <p>Generated — do not edit.
 */`,
  )}
public record ${s.name}(
${components}
) {}
`;
};

const generateEnum = (e: StructType, pkg: string): string =>
  `${header(
    pkg,
    `/**
 * Crosses as a C enum, i.e. as an **ordinal assigned by declaration index**. Member order
 * is therefore part of the ABI on both sides: reordering, inserting or removing one
 * changes the meaning of every value already in flight, with no error anywhere. Append
 * only.
 *
 * <p>Generated — do not edit.
 */`,
  )}
public enum ${e.name} {
${e.properties.map((p) => `  ${p.name}`).join(",\n")}
}
`;

const generateException = (pkg: string): string =>
  `${header(
    pkg,
    `/**
 * A {@code @throws} method whose implementation returned an error, or a failure of the
 * boundary itself.
 *
 * <p>Unchecked, so that a signature stays readable: the Go side declares the error in its
 * return tuple rather than in the method's type, and there is nothing in the definitions
 * file that could name a checked exception.
 *
 * <p>Generated — do not edit.
 */`,
  )}
public class FfiException extends RuntimeException {

  private static final long serialVersionUID = 1L;

  public FfiException(String message) {
    super(message);
  }

  public FfiException(Throwable cause) {
    super(cause);
  }
}
`;

//=== call sites ===

/** What a value of `type` held in `expr` looks like as the C argument. */
const marshal = (lang: JavaLang, type: Type, expr: string): string => {
  if (lang.isArray(type)) {
    return `Ffi.array$${lang.elem(type)}(arena, ${expr})`;
  }
  if (type === "string") {
    return `Ffi.str(arena, ${expr})`;
  }
  if (type === "Uint8Array") {
    return `Ffi.bytes(arena, ${expr})`;
  }
  // Its JSON encoding, and from there the `Uint8Array` path unchanged — which is the
  // whole of what a model type is at the boundary.
  if (lang.isModel(type)) {
    return `Ffi.bytes(arena, Ffi.json$write(${expr}))`;
  }
  if (type === "boolean") {
    return `(short) (${expr} ? 1 : 0)`;
  }
  if (lang.isEnum(type)) {
    return `${expr}.ordinal()`;
  }
  if (lang.isStruct(type)) {
    return `Ffi.${type}$write(arena, ${expr})`;
  }
  if (lang.isHandle(type)) {
    return `${expr}.handle()`;
  }

  return expr;
};

/** The `size_t` companion a length-carrying argument drags along. */
const lengthArg = (expr: string): string =>
  `${expr} == null ? 0L : (long) ${expr}.length`;

/** Statements releasing whatever the call returned. Values own nothing. */
const releaseReturn = (lang: JavaLang, type: Type): string[] => {
  if (lang.isArray(type)) {
    return [`Ffi.free$${lang.elem(type)}(${RET}, ${LEN});`];
  }
  if (type === "string") {
    return [`Ffi.freeString(${RET});`];
  }
  if (type === "Uint8Array" || lang.isModel(type)) {
    return [`Ffi.freeBytes(${RET});`];
  }
  if (lang.isStruct(type)) {
    return [`Ffi.free${type}(${RET});`];
  }

  return [];
};

/** The Java value of what the call returned, before it is released. */
const readReturn = (lang: JavaLang, e: CExport): string => {
  if (e.returns.kind === "handle") {
    return `new ${e.returns.of}(${RET})`;
  }

  const type = (e.returns as { type: Type }).type;

  if (lang.isArray(type)) {
    return `Ffi.array$${lang.elem(type)}(${RET}, ${LEN})`;
  }
  if (type === "string") {
    return `Ffi.str(${RET})`;
  }
  if (type === "Uint8Array") {
    return `Ffi.bytes(${RET}, ${LEN})`;
  }
  // The target class is what tells Jackson which subtype to build, and for a polymorphic
  // base that is the `@JsonTypeInfo` the record half already carries — so the binding
  // names the base and the annotations do the dispatch, exactly as a hand-written caller
  // would have had to.
  if (lang.isModel(type)) {
    return `Ffi.json$read(${RET}, ${LEN}, ${lang.type(type)}.class)`;
  }
  if (type === "boolean") {
    return `${RET} == 1`;
  }
  if (lang.isEnum(type)) {
    return `Ffi.${type}$of(${RET})`;
  }
  if (lang.isStruct(type)) {
    return `Ffi.${type}$read(${RET})`;
  }

  return RET;
};

const optionalEmpty = (java: string): string =>
  java.startsWith("java.util.Optional<")
    ? "java.util.Optional.empty()"
    : `${java}.empty()`;

const optionalOf = (java: string, value: string): string =>
  java.startsWith("java.util.Optional<")
    ? `java.util.Optional.ofNullable(${value})`
    : `${java}.of(${value})`;

/** Where each export parameter's value comes from, in the class being emitted. */
type Source = (p: ExportParam, index: number) => string;

const returnTypeOf = (lang: JavaLang, e: CExport): string => {
  const base =
    e.returns.kind === "handle"
      ? e.returns.of
      : // A `_Start` hands back the raw future id. The `CompletableFuture<T>` a caller
        // actually sees is assembled by the public method that wraps the pair, not by
        // either half of it.
        e.returns.kind === "future"
        ? "long"
        : e.returns.kind === "void"
          ? "void"
          : lang.type(e.returns.type);

  if (!e.func.returnOptional) {
    return base;
  }

  return e.func.returnType === "void"
    ? "boolean"
    : lang.optional(e.func.returnType);
};

/**
 * The body of one wrapper method.
 *
 * The confined arena covers **inbound** allocations only. The contract is that the library
 * copies what it needs during the call and retains nothing, so scope exit is exactly the
 * right lifetime for them. Outbound memory is Go-allocated, never reclaimed by the
 * library, and released here — including on the paths that do not return it, because the
 * generated Go allocates its result before it looks at `ok` or `err`.
 */
const methodBody = (lang: JavaLang, e: CExport, source: Source): string => {
  const type = e.func.returnType;
  const optional = e.func.returnOptional;
  const returns = returnTypeOf(lang, e);

  const has = (kind: ExportParam["kind"]) =>
    e.params.some((p) => p.kind === kind);

  const lines: string[] = [];

  if (has("clen")) {
    lines.push(`MemorySegment ${CLEN} = arena.allocate(Ffi.C_SIZE_T);`);
  }
  if (has("cok")) {
    lines.push(`MemorySegment ${COK} = arena.allocate(Ffi.C_SHORT);`);
  }
  if (has("cerr")) {
    lines.push(`MemorySegment ${CERR} = arena.allocate(Ffi.C_POINTER);`);
  }

  // A `GenModel` argument is encoded once, into a local, because the call needs it twice
  // — the pointer and the `size_t` beside it — and the length is a property of the
  // *encoding*, not of the record. Inlining it would ask a record for a `.length` it does
  // not have, and encoding it twice would be two allocations and two chances to disagree.
  const encoded = new Map<string, string>();

  for (const [i, p] of e.params.entries()) {
    if (p.kind === "value" && lang.isModel(p.v.type)) {
      const local = `${p.v.name}$json`;

      encoded.set(p.v.name, local);
      lines.push(`byte[] ${local} = Ffi.json$write(${source(p, i)});`);
    }
  }

  const args = e.params.flatMap((p, i) => {
    switch (p.kind) {
      case "clen":
        return [CLEN];
      case "cok":
        return [COK];
      case "cerr":
        return [CERR];
      case "handle":
        return [source(p, i)];
      case "future":
        return [FUTURE];
      case "value": {
        const local = encoded.get(p.v.name);
        const expr = local ?? source(p, i);
        // The local already holds `byte[]`, so it takes the `Uint8Array` path from here —
        // which is what a model type is at the boundary, and the reason `marshal` has
        // nothing left to do for it.
        const type = local ? "Uint8Array" : p.v.type;

        return needsLength(type)
          ? [marshal(lang, type, expr), lengthArg(expr)]
          : [marshal(lang, type, expr)];
      }
    }
  });

  // A struct returned by value is written into storage the linker asks *us* for, so the
  // handle's type gains a leading SegmentAllocator. invokeExact matches on static types,
  // hence the cast.
  const byValue = e.returns.kind === "value" && lang.isStruct(e.returns.type);
  const call = `Ffi.${e.symbol}$MH.invokeExact(${[
    ...(byValue ? ["(SegmentAllocator) arena"] : []),
    ...args,
  ].join(", ")})`;

  if (e.returns.kind === "void") {
    lines.push(`${call};`);
  } else {
    const carrier =
      e.returns.kind === "handle" || e.returns.kind === "future"
        ? "long"
        : lang.carrier(e.returns.type);

    lines.push(`${carrier} ${RET} = (${carrier}) ${call};`);
  }

  // A `_Start` is finished here. Everything below reads out-parameters and releases the
  // returned value, and a future id is neither: it is an opaque `int64` that owns no
  // memory. Falling through would emit `Ffi.freeString(ret$)` against the id itself,
  // because `e.func.returnType` is still the *method's* type — a free of a pointer that
  // was never one.
  if (e.returns.kind === "future") {
    lines.push("", `return ${RET};`);

    return lines.join("\n");
  }

  if (has("clen")) {
    lines.push(`long ${LEN} = ${CLEN}.get(Ffi.C_SIZE_T, 0);`);
  }

  const release = e.returns.kind === "void" ? [] : releaseReturn(lang, type);
  const indented = release.map((s) => `  ${s}`);

  if (has("cerr")) {
    lines.push(
      "",
      `MemorySegment err$ = ${CERR}.get(Ffi.C_POINTER, 0);`,
      "",
      `if (err$.address() != 0) {`,
      // The result was allocated before the error was looked at, so it leaks unless it is
      // released on the way out.
      ...indented,
      `  String message$ = Ffi.str(err$);`,
      `  Ffi.freeString(err$);`,
      `  throw new FfiException(message$);`,
      `}`,
    );
  }

  if (optional && type === "void") {
    lines.push("", `return ${COK}.get(Ffi.C_SHORT, 0) == 1;`);

    return lines.join("\n");
  }

  if (optional) {
    lines.push(
      "",
      `if (${COK}.get(Ffi.C_SHORT, 0) != 1) {`,
      ...indented,
      `  return ${optionalEmpty(returns)};`,
      `}`,
    );
  }

  if (e.returns.kind === "void") {
    return lines.join("\n");
  }

  const value = readReturn(lang, e);

  if (release.length === 0) {
    lines.push("", `return ${optional ? optionalOf(returns, value) : value};`);

    return lines.join("\n");
  }

  const held = e.returns.kind === "handle" ? e.returns.of : lang.type(type);

  lines.push(
    "",
    `${held} out$ = ${value};`,
    ...release,
    "",
    `return ${optional ? optionalOf(returns, "out$") : "out$"};`,
  );

  return lines.join("\n");
};

const declaredParams = (f: FunctionType, lang: JavaLang): string =>
  f.params.map((p) => `${lang.type(p.type)} ${p.name}`).join(", ");

/**
 * The `try` a wrapper method's body sits in: with a confined arena when the body needs one,
 * plain when it does not (#65).
 *
 * The arena pays for three things — the out-parameter cells, the inbound marshaling of
 * anything that has to become native memory (a string, an array, a `Uint8Array`, a struct),
 * and the storage the linker asks *us* for when a struct comes back by value. A call whose
 * arguments are all scalars — a number, a boolean, an enum ordinal, a handle index — and
 * which has no out-parameter touches none of them, so `Arena.ofConfined()` is an allocation
 * and a close per call, paid for nothing. That is also the common case in a hot loop.
 *
 * Decided by asking the *body* rather than re-deriving the condition from the `CExport`,
 * for the same reason `generateClib` derives the Go import list from what it emitted: the
 * two cannot then disagree. Opening an arena the body ignores is merely wasteful, but
 * skipping one it uses does not compile — so `ffm-compile.test.ts` is what would catch a
 * mistake here, and it compiles every shape in `ffm.fixtures.ts`.
 */
const tryOpen = (body: string): string =>
  body.includes("arena") ? `try (Arena arena = Arena.ofConfined()) {` : `try {`;

const method = (
  lang: JavaLang,
  e: CExport,
  source: Source,
  modifier: string,
): string => {
  const raw = methodBody(lang, e, source);
  const body = raw
    .split("\n")
    .map((line) => (line === "" ? "" : `      ${line}`))
    .join("\n");

  return `
  public ${modifier}${returnTypeOf(lang, e)} ${e.func.name}(${declaredParams(e.func, lang)}) {
    ${tryOpen(raw)}
${body}
    } catch (Throwable t) {
      throw Ffi.rethrow(t);
    }
  }
`;
};

/**
 * A generic argument has to be a reference type, so a primitive return has to be boxed
 * before it can be a `CompletableFuture<T>`.
 *
 * Applied to the *Java* spelling rather than the genffi one, because that is the spelling
 * `returnTypeOf` has already resolved — it is what turns an `@optional` into
 * `OptionalLong`, a `@handle` into its wrapper class and an array into `T[]`, all of which
 * are references already and must pass through untouched.
 */
const javaBoxes: Record<string, string> = {
  boolean: "Boolean",
  double: "Double",
  long: "Long",
  int: "Integer",
  void: "Void",
};

const boxedJava = (java: string): string => javaBoxes[java] ?? java;

/**
 * The pair of an async method, folded back into the one method a caller sees.
 *
 * `_Start` runs on the calling thread — it does not block, so there is nothing to gain by
 * moving it, and running it inline means an argument that fails to marshal throws where the
 * call was written rather than inside a future. Its confined arena still closes when it
 * returns, which is still correct: the library copies what it needs during the call and
 * retains nothing, exactly as for a synchronous export. That is the property that lets
 * async reuse the whole existing memory contract.
 *
 * `_Await` blocks, so it goes to {@link Ffi.ASYNC}. It is a separate private method rather
 * than an inline lambda because it needs its own arena for the out-parameters — allocated
 * on the awaiting thread, which is where they are read.
 *
 * A `@throws` method completes the future exceptionally. The retrieval point wraps it, so
 * the caller sees a `CompletionException` (from `join`) or an `ExecutionException` (from
 * `get`) whose `getCause()` is the `FfiException`.
 */
const asyncMethod = (
  lang: JavaLang,
  start: CExport,
  await_: CExport,
  source: Source,
  modifier: string,
): string => {
  const indent = (body: string, by: string) =>
    body
      .split("\n")
      .map((line) => (line === "" ? "" : `${by}${line}`))
      .join("\n");

  const returns = returnTypeOf(lang, await_);
  // `@optional` on a void method returns `boolean`, so it has a value to carry after all.
  const nothing = await_.returns.kind === "void" && !await_.func.returnOptional;
  const helper = `await$${await_.func.name}`;

  const future = nothing
    ? "java.util.concurrent.CompletableFuture<Void>"
    : `java.util.concurrent.CompletableFuture<${boxedJava(returns)}>`;

  const submit = nothing
    ? `java.util.concurrent.CompletableFuture.runAsync(() -> ${helper}(${FUTURE}), Ffi.ASYNC)`
    : `java.util.concurrent.CompletableFuture.supplyAsync(() -> ${helper}(${FUTURE}), Ffi.ASYNC)`;

  const startBody = methodBody(lang, start, source).replace(
    `return ${RET};`,
    `${FUTURE} = ${RET};`,
  );
  const awaitBody = methodBody(lang, await_, () => FUTURE);

  return `
  public ${modifier}${future} ${start.func.name}(${declaredParams(start.func, lang)}) {
    final long ${FUTURE};

    ${tryOpen(startBody)}
${indent(startBody, "      ")}
    } catch (Throwable t) {
      throw Ffi.rethrow(t);
    }

    return ${submit};
  }

  private static ${nothing ? "void" : returns} ${helper}(long ${FUTURE}) {
    ${tryOpen(awaitBody)}
${indent(awaitBody, "      ")}
    } catch (Throwable t) {
      throw Ffi.rethrow(t);
    }
  }
`;
};

/**
 * The methods of one class. An async method contributes one public method and one private
 * awaiter, built from its `_Start`/`_Await` pair — so the `_Await` half is skipped here
 * rather than becoming a public method of its own.
 */
const methodsOf = (
  lang: JavaLang,
  mine: CExport[],
  source: Source,
  modifier: string,
): string =>
  mine
    .filter((e) => e.phase !== "await")
    .map((e) => {
      if (e.phase !== "start") {
        return method(lang, e, source, modifier);
      }

      const await_ = mine.find(
        (a) => a.phase === "await" && a.func.name === e.func.name,
      );

      if (!await_) {
        throw new Error(`no _Await export for async ${e.iface}.${e.func.name}`);
      }

      return asyncMethod(lang, e, await_, source, modifier);
    })
    .join("");

//=== chain plumbing ===

/** The Java field a chain parameter becomes on a `@fold` class. */
const chainField = (
  lang: JavaLang,
  p: ExportParam,
): { name: string; type: string } =>
  p.kind === "handle"
    ? { name: firstLetterToLowerCase(p.of), type: p.of }
    : {
        name: (p as { v: VarType }).v.name,
        type: lang.type((p as { v: VarType }).v.type),
      };

/** How a chain parameter is passed to an export: a handle field yields its index. */
const chainArg = (lang: JavaLang, p: ExportParam): string => {
  const field = chainField(lang, p);

  return p.kind === "handle" ? `${field.name}.handle()` : field.name;
};

//=== classes ===

const IMPORTS = [
  "java.lang.foreign.Arena",
  "java.lang.foreign.MemorySegment",
  "java.lang.foreign.SegmentAllocator",
];

const generateSingleton = (
  i: InterfaceType,
  lang: JavaLang,
  { exports, folds }: Exports,
  pkg: string,
): string => {
  const mine = exports.filter((e) => e.iface === i.name && !e.closes);

  const methods = methodsOf(
    lang,
    mine,
    (p) => (p.kind === "value" ? p.v.name : "0L"),
    "static ",
  );

  return `${header(
    pkg,
    `/**
 * A {@code @singleton}: one instance for the process, constructed by {@code InitLibrary}
 * when {@code Ffi} is first touched. Nothing to hold, hence static methods and no
 * constructor.
 *
 * <p>Generated — do not edit.
 */`,
    IMPORTS,
  )}
public final class ${i.name} {

  private ${i.name}() {}
${methods}${producers(i, lang, folds, "static ", () => "0L")}}
`;
};

/**
 * The `@fold` factories an interface owns. They make no native call — a fold has no C
 * symbol of its own, only a chain that its methods replay.
 *
 * `self` resolves the producer's own context. On a `@handle` class the root handle is the
 * object being called, so it is `this`; on a `@fold` class the chain is already held in
 * fields, so each one is named directly.
 */
const producers = (
  i: InterfaceType,
  lang: JavaLang,
  folds: Record<string, FoldChain>,
  modifier: string,
  self: (p: ExportParam) => string,
): string =>
  Object.entries(folds)
    .filter(([, chain]) => chain.producer === i.name)
    .map(([type, chain]) => {
      const f = i.functions.find(
        (fn) => fn.name === chain.method,
      ) as FunctionType;

      // The chain is the parent's own context followed by this method's parameters, in
      // that order — the same order the exports expect to receive them in.
      const own = chain.params.slice(0, chain.params.length - f.params.length);

      const args = [...own.map(self), ...f.params.map((p) => p.name)];

      return `
  /** Cheap: a {@code @fold} is re-derived from the root on every call, never held natively. */
  public ${modifier}${type} ${f.name}(${declaredParams(f, lang)}) {
    return new ${type}(${args.join(", ")});
  }
`;
    })
    .join("");

const generateHandle = (
  i: InterfaceType,
  lang: JavaLang,
  { exports, folds }: Exports,
  pkg: string,
): string => {
  const mine = exports.filter((e) => e.iface === i.name && !e.closes);
  const closer = exports.find((e) => e.closes === i.name);

  const methods = methodsOf(
    lang,
    mine,
    (p) => (p.kind === "value" ? p.v.name : "handle()"),
    "",
  );

  const close = closer
    ? `
  /**
   * Releases the slot the library holds this object in. Idempotent.
   *
   * <p>Indices are never recycled, so a closed one cannot come to mean something else —
   * but calling into it dereferences nil and panics across the boundary, which takes the
   * JVM with it. Hence the guard in {@link #handle()} rather than a bare {@code long}.
   */
  @Override
  public void close() {
    if (closed) {
      return;
    }

    closed = true;

    // No arena: a closer takes the handle index and nothing else, so there is nothing to
    // marshal and no out-parameter to allocate (#65).
    try {
      Ffi.${closer.symbol}$MH.invokeExact(handle);
    } catch (Throwable t) {
      throw Ffi.rethrow(t);
    }
  }
`
    : "";

  return `${header(
    pkg,
    `/**
 * A {@code @handle}: a stateful object the library owns, reached through an {@code int64}
 * index into a table it keeps. The index is what crosses; the object never does.
 *${
   closer
     ? ""
     : `
 * <p>The api declares no closer for this type, so its table entry is never released and
 * this class is not {@code AutoCloseable}.
 *`
 }
 * <p>Generated — do not edit.
 */`,
    IMPORTS,
  )}
public final class ${i.name}${closer ? " implements AutoCloseable" : ""} {

  private final long handle;
${closer ? "\n  private boolean closed;\n" : ""}
  ${i.name}(long handle) {
    this.handle = handle;
  }

  long handle() {${
    closer
      ? `
    if (closed) {
      throw new IllegalStateException("${i.name} is closed");
    }
`
      : ""
  }
    return handle;
  }
${methods}${producers(i, lang, folds, "", (p) => (p.kind === "handle" ? "this" : chainField(lang, p).name))}${close}}
`;
};

const generateFold = (
  i: InterfaceType,
  lang: JavaLang,
  { exports, folds }: Exports,
  pkg: string,
): string => {
  const chain = folds[i.name]?.params ?? [];
  const fields = chain.map((p) => chainField(lang, p));

  const mine = exports.filter((e) => e.iface === i.name && !e.closes);

  const methods = methodsOf(
    lang,
    mine,
    (p, index) =>
      index < chain.length
        ? chainArg(lang, chain[index])
        : p.kind === "value"
          ? p.v.name
          : "handle()",
    "",
  );

  return `${header(
    pkg,
    `/**
 * A {@code @fold}: an accessor with no handle of its own. It holds the navigation chain
 * and nothing else, and every method below replays that chain from the root before doing
 * its work — so this object is free to make and free to discard, and costs one extra
 * traversal per call.
 *
 * <p>Generated — do not edit.
 */`,
    IMPORTS,
  )}
public final class ${i.name} {

${fields.map((f) => `  private final ${f.type} ${f.name};`).join("\n")}

  ${i.name}(${fields.map((f) => `${f.type} ${f.name}`).join(", ")}) {
${fields.map((f) => `    this.${f.name} = ${f.name};`).join("\n")}
  }
${methods}${producers(i, lang, folds, "", (p) => chainField(lang, p).name)}}
`;
};

//=== package documentation ===

/**
 * The `javac --release` the binding needs. Not a preference: `java.lang.foreign` left preview
 * in 22, so 21 cannot compile `Ffi` at all. Exported because it is a fact about the emitted
 * code that a build script — genffi's own toolchain suites included — would otherwise
 * hardcode a second time.
 */
export const JAVA_RELEASE = 22;

/**
 * `package-info.java`: how to build and run this binding, with this project's own library
 * name, package and release filled in.
 *
 * The knowledge was documented and nowhere else — a consumer read
 * `docs/java-binding.md` and substituted three values by hand, while the Go half of the same
 * boundary has shipped its `Makefile` all along. This is that asymmetry closed, in the one
 * file Java has for the purpose. Rewritten rather than scaffolded: it is documentation
 * derived entirely from the config, so it has to follow a renamed library.
 *
 * A `pom.xml` or `build.gradle` would be the other way to say all this, and is deliberately
 * not what this is: the consumer already has one, and a generator that writes into a build
 * system it cannot see would be overstepping. Documentation of the flags is the part genffi
 * actually knows.
 */
const generatePackageInfo = (
  pkg: string,
  lib: string,
  api: ApiType,
): string => `/**
 * The FFM binding to the {@code ${lib}} shared library, generated from the same
 * {@code GenApi} as the CGo wrapper it calls.
 *
 * <h2>1. Build the library</h2>
 *
 * The Go side is generated too, along with the {@code Makefile} that links it. From the
 * generated {@code <cgo.pkg>/main} directory:
 *
 * <pre>{@code
 * make shared              # -> lib${lib}.dylib, lib${lib}.so or ${lib}.dll
 * make shared OUT=../..    # somewhere else
 * }</pre>
 *
 * <p>The name is load-bearing: {@code Ffi} calls
 * {@code System.loadLibrary("${lib}")}, which resolves exactly what the Makefile
 * produces on each platform. Renaming the file breaks the lookup.
 *
 * <h2>2. Compile</h2>
 *
 * <pre>{@code
 * javac --release ${JAVA_RELEASE} -d classes ${pkg.replaceAll(".", "/")}/*.java
 * }</pre>
 *
 * <p>${JAVA_RELEASE} is a floor rather than a preference — {@code java.lang.foreign} left
 * preview there, so nothing older compiles {@code Ffi} at all. {@code GenModel} records, if
 * you generate those too, still compile on 17.
 *${
   (api.models ?? []).length > 0
     ? `
 * <p><b>Jackson is required on the class path</b>, at compile time and at run time. The
 * signatures here carry {@code GenModel} types, which cross the boundary as JSON, and
 * {@code Ffi} marshals them with {@code ObjectMapper}. A binding whose signatures name no
 * model type needs nothing but the JDK.
 *`
     : ""
 }
 * <h2>3. Run</h2>
 *
 * <pre>{@code
 * java --enable-native-access=ALL-UNNAMED \\
 *      -Djava.library.path=<the directory holding the library> \\
 *      -cp classes <your main class>
 * }</pre>
 *
 * <p>Both flags earn their place. Without {@code --enable-native-access} the JVM warns on
 * every restricted call today and is documented to refuse them in a future release; name your
 * own module instead of {@code ALL-UNNAMED} if you have one. Without the library path
 * {@code System.loadLibrary} has nowhere to look.
 *
 * <p>To point at one exact file instead of a search path — a test fixture, or a build that
 * puts the library somewhere unusual — set
 * {@code -Dgenffi.library.${lib}=/path/to/lib${lib}.so} and {@code Ffi} loads that and
 * nothing else.
 *
 * <p>Generated — do not edit. See {@code docs/java-binding.md} for the memory contract and
 * what each class here is for.
 */
package ${pkg};
`;

//=== entry point ===

export const generateJavaApi = (
  name: string,
  api: ApiType,
  pkg: string,
  lib: string,
  /**
   * The `GenModel` half of the Java target, when `GenApi` names a model type: the binding
   * then takes and returns the generated records and marshals them with Jackson. CFG013
   * is what reports a `java.api` that would need this with no `java.pkg` configured.
   */
  model?: JavaModel,
  jacksonPkg?: string,
): Result => {
  const lang = javaLang(api, model);
  const exports = exportsOf(api);
  const layouts = layoutsOf(api.structs, api.enums);

  const files: File[] = [
    toFile(
      "Ffi",
      pkg,
      generateFfi(api, exports, layouts, lang, lib, pkg, jacksonPkg),
    ),
    toFile("FfiException", pkg, generateException(pkg)),
    toFile("package-info", pkg, generatePackageInfo(pkg, lib, api)),
    ...api.enums.map((e) => toFile(e.name, pkg, generateEnum(e, pkg))),
    ...api.structs.map((s) =>
      toFile(s.name, pkg, generateRecord(s, lang, pkg)),
    ),
    ...api.interfaces.map((i) =>
      toFile(
        i.name,
        pkg,
        i.handle
          ? generateHandle(i, lang, exports, pkg)
          : i.fold
            ? generateFold(i, lang, exports, pkg)
            : generateSingleton(i, lang, exports, pkg),
      ),
    ),
  ];

  return { name, files };
};
