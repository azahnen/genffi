import type { ApiType, StructType, Type, VarType } from "../common/api.ts";
import { containmentOrder, type Layout } from "../common/clayout.ts";
import type { CExport, ExportParam, Exports } from "../common/exports.ts";
import { needsLength } from "../common/lang.ts";
import { JACKSON } from "./data.ts";
import type { JavaLang } from "./lang.ts";

/**
 * `Ffi.java` — every `java.lang.foreign` type the binding touches, in one package-private
 * class, so that the public wrappers in `api.ts` are ordinary Java.
 *
 * What lives here, and why it has to:
 *
 * - **The layouts.** `MemoryLayout.structLayout` places members back to back and inserts
 *   no padding, so the fill a C compiler would have added is emitted explicitly, from
 *   `clayout.ts`. Field access is by literal offset rather than `VarHandle`: since JDK 22
 *   a layout-derived `VarHandle` carries a leading base-offset coordinate, which buys
 *   nothing here and makes every access site harder to read.
 * - **The method handles.** One per C export, built from a `FunctionDescriptor` whose
 *   layouts come from `lang.ts`.
 * - **The marshalers.** Records in and out of `MemorySegment`s, and the array walks.
 * - **The free functions.** `docs/guide/memory-ownership.md` says everything the library
 *   returns is the caller's to release; these are what the wrappers call to do it.
 *
 * Declaration order is load-bearing twice over. Java runs `static final` initializers in
 * textual order, so a `GroupLayout` naming another one reads `null` unless the nested
 * struct was declared first — hence `containmentOrder`. And the static block that calls
 * `InitLibrary` has to come after the handle it invokes, or it is an illegal forward
 * reference.
 */

const IMPORTS = `import java.lang.foreign.AddressLayout;
import java.lang.foreign.Arena;
import java.lang.foreign.FunctionDescriptor;
import java.lang.foreign.GroupLayout;
import java.lang.foreign.Linker;
import java.lang.foreign.MemoryLayout;
import java.lang.foreign.MemorySegment;
import java.lang.foreign.SegmentAllocator;
import java.lang.foreign.SymbolLookup;
import java.lang.foreign.ValueLayout;
import java.lang.invoke.MethodHandle;`;

/**
 * `size_t` and `long long` are read from the platform's own ABI description rather than
 * assumed. The casts are the assumption that is left: on a 32-bit target `size_t` is an
 * `OfInt` and this throws `ClassCastException` during class initialization — a loud
 * failure for a configuration genffi does not support, which is the right one.
 */
const preamble = (lib: string): string => `  private Ffi() {}

  private static final String LIB = "${lib}";

  private static final Linker LINKER = Linker.nativeLinker();
  private static final SymbolLookup LOOKUP = load();

  private static final java.util.Map<String, MemoryLayout> CANONICAL = LINKER.canonicalLayouts();

  static final ValueLayout.OfShort C_SHORT = (ValueLayout.OfShort) CANONICAL.get("short");
  static final ValueLayout.OfInt C_INT = (ValueLayout.OfInt) CANONICAL.get("int");
  static final ValueLayout.OfLong C_LONG_LONG = (ValueLayout.OfLong) CANONICAL.get("long long");
  static final ValueLayout.OfDouble C_DOUBLE = (ValueLayout.OfDouble) CANONICAL.get("double");
  static final ValueLayout.OfByte C_CHAR = (ValueLayout.OfByte) CANONICAL.get("char");
  static final AddressLayout C_POINTER = (AddressLayout) CANONICAL.get("void*");
  static final ValueLayout.OfLong C_SIZE_T = (ValueLayout.OfLong) CANONICAL.get("size_t");

  /**
   * Set {@code -Dgenffi.library.${lib}=/path/to/lib${lib}.so} to load one explicit file;
   * otherwise the library is resolved the usual way, through {@code java.library.path}.
   */
  private static SymbolLookup load() {
    String explicit = System.getProperty("genffi.library." + LIB);

    if (explicit != null) {
      return SymbolLookup.libraryLookup(java.nio.file.Path.of(explicit), Arena.global());
    }

    System.loadLibrary(LIB);

    return SymbolLookup.loaderLookup().or(Linker.nativeLinker().defaultLookup());
  }

  private static MethodHandle downcall(String symbol, FunctionDescriptor descriptor) {
    return LINKER.downcallHandle(
        LOOKUP.find(symbol).orElseThrow(
            () -> new UnsatisfiedLinkError("no symbol " + symbol + " in " + LIB)),
        descriptor);
  }

  /**
   * {@code invokeExact} is declared {@code throws Throwable}, and for a correctly
   * generated descriptor none of it can happen. Unwrapped rather than swallowed, so a
   * genuine {@code Error} still propagates as itself.
   */
  static RuntimeException rethrow(Throwable t) {
    if (t instanceof RuntimeException e) {
      throw e;
    }
    if (t instanceof Error e) {
      throw e;
    }

    return new FfiException(t);
  }
`;

/**
 * Emitted only when the binding starts threads at all (async methods or listeners), so a
 * plain binding carries no thread machinery it never uses.
 */
const threadsRuntime = (lib: string): string => `
  /**
   * Set {@code -Dgenffi.threads.${lib}=prefix} to name the threads this binding starts
   * {@code prefix-upcall}, {@code prefix-answer-1} and so on, instead of {@code genffi-…}. Read
   * once, when the binding is first used, so every thread it starts shares one prefix.
   */
  private static final String THREADS = System.getProperty("genffi.threads." + LIB, "genffi");

  /** Daemon threads: nothing the library waits on may keep the JVM alive. */
  static Thread thread$(Runnable r, String role) {
    Thread t = new Thread(r, THREADS + "-" + role);
    t.setDaemon(true);
    return t;
  }
`;

const helpers = `
  static MemorySegment str(SegmentAllocator alloc, String value) {
    return value == null ? MemorySegment.NULL : alloc.allocateFrom(value);
  }

  static String str(MemorySegment p) {
    // A segment returned from a downcall has length zero — its address is all the callee
    // gave us — so it has to be widened before anything may be read through it.
    return p.address() == 0 ? null : p.reinterpret(Long.MAX_VALUE).getString(0);
  }

  static MemorySegment bytes(SegmentAllocator alloc, byte[] value) {
    return value == null || value.length == 0
        ? MemorySegment.NULL
        : alloc.allocateFrom(C_CHAR, value);
  }

  /** Never {@code strlen}: the payload may contain NUL, which is why {@code clen} exists. */
  static byte[] bytes(MemorySegment p, long len) {
    return p.address() == 0 || len == 0
        ? new byte[0]
        : p.reinterpret(len).toArray(C_CHAR);
  }
`;

/**
 * The JSON codec a `GenModel` parameter or return type goes through, emitted only when
 * the api names one. That is what keeps Jackson off the dependency list of every binding
 * that does not need it — the FFM half is otherwise the JDK and nothing else.
 *
 * A polymorphic base needs no special case here: the generated record carries
 * `@JsonTypeInfo` / `@JsonSubTypes`, so naming the base as the target class is enough for
 * Jackson to build the right subtype.
 */
const json = `
  private static final ObjectMapper JSON = new ObjectMapper()
    .setSerializationInclusion(JsonInclude.Include.NON_ABSENT)
    .registerModule(new Jdk8Module())
    .setDefaultMergeable(false);

  static byte[] json$write(Object value) {
    try {
      return value == null ? new byte[0] : JSON.writeValueAsBytes(value);
    } catch (Exception e) {
      throw new FfiException(e);
    }
  }

  /**
   * Reads the payload the library allocated. A zero-length one means the call produced no
   * value — a {@code @throws} method that failed, whose error the caller reads from
   * {@code cerr} instead — so it is null rather than a parse failure.
   */
  static <T> T json$read(MemorySegment p, long len, Class<T> type) {
    byte[] data = bytes(p, len);

    if (data.length == 0) {
      return null;
    }

    try {
      return JSON.readValue(data, type);
    } catch (Exception e) {
      throw new FfiException(e);
    }
  }
`;

/** The byte extent of one element of a C array of `elem`. */
const strideOf = (lang: JavaLang, elem: Type): string =>
  lang.isStruct(elem) ? `${elem}$LAYOUT.byteSize()` : `${lang.stride(elem)}L`;

/** A C value of `type`, read out of `expr`, as the Java type the record component holds. */
const fromC = (
  lang: JavaLang,
  type: Type,
  expr: string,
  len?: string,
): string => {
  if (lang.isArray(type)) {
    return `array$${lang.elem(type)}(${expr}, ${len})`;
  }
  if (type === "string") {
    return `str(${expr})`;
  }
  if (type === "Uint8Array") {
    return `bytes(${expr}, ${len})`;
  }
  if (type === "boolean") {
    return `${expr} == 1`;
  }
  if (lang.isEnum(type)) {
    return `${type}$of(${expr})`;
  }
  if (lang.isStruct(type)) {
    return `${type}$read(${expr})`;
  }

  return expr;
};

/** A Java value, as the C representation to store. Structs are handled by the caller. */
const toC = (lang: JavaLang, type: Type, expr: string): string => {
  if (lang.isArray(type)) {
    return `array$${lang.elem(type)}(alloc, ${expr})`;
  }
  if (type === "string") {
    return `str(alloc, ${expr})`;
  }
  if (type === "Uint8Array") {
    return `bytes(alloc, ${expr})`;
  }
  if (type === "boolean") {
    return `(short) (${expr} ? 1 : 0)`;
  }
  if (lang.isEnum(type)) {
    return `${expr}.ordinal()`;
  }

  return expr;
};

/** `x.length` for an array or a payload, NUL-safe by construction. */
const lengthOf = (expr: string): string =>
  `${expr} == null ? 0L : (long) ${expr}.length`;

const structLayout = (layout: Layout, lang: JavaLang): string => {
  const members = layout.members.map((m) => {
    if (m.kind === "padding") {
      return `MemoryLayout.paddingLayout(${m.size})`;
    }
    if (m.kind === "length") {
      return `C_SIZE_T.withName("${m.name}")`;
    }

    return `${lang.layout(m.type)}.withName("${m.name}")`;
  });

  const offsets = layout.members
    .filter((m) => m.kind !== "padding")
    .map(
      (m) =>
        `  static final long ${layout.name}$${(m as { name: string }).name} = ${m.offset}L;`,
    )
    .join("\n");

  return `  static final GroupLayout ${layout.name}$LAYOUT = MemoryLayout.structLayout(
      ${members.join(",\n      ")}
  ).withName("${layout.name}");

${offsets}
`;
};

const structMarshal = (
  struct: StructType,
  layout: Layout,
  lang: JavaLang,
): string => {
  const field = (name: string) => `${layout.name}$${name}`;

  const fill = struct.properties
    .flatMap((p) => {
      const value = `value.${p.name}()`;

      // A nested struct crosses by value, so it is written *into* our own storage rather
      // than allocated beside it — `seg.set` only takes value layouts, never a group.
      const write = lang.isStruct(p.type)
        ? `    ${p.type}$fill(alloc, seg.asSlice(${field(p.name)}, ${p.type}$LAYOUT.byteSize()), ${value});`
        : `    seg.set(${lang.layout(p.type)}, ${field(p.name)}, ${toC(lang, p.type, value)});`;

      return needsLength(p.type)
        ? [
            write,
            `    seg.set(C_SIZE_T, ${field(`${p.name}_length`)}, ${lengthOf(value)});`,
          ]
        : [write];
    })
    .join("\n");

  const read = struct.properties
    .map((p) => {
      const got = lang.isStruct(p.type)
        ? `seg.asSlice(${field(p.name)}, ${p.type}$LAYOUT.byteSize())`
        : `seg.get(${lang.layout(p.type)}, ${field(p.name)})`;

      const len = needsLength(p.type)
        ? `seg.get(C_SIZE_T, ${field(`${p.name}_length`)})`
        : undefined;

      return `        ${fromC(lang, p.type, got, len)}`;
    })
    .join(",\n");

  return `
  static MemorySegment ${struct.name}$write(SegmentAllocator alloc, ${struct.name} value) {
    MemorySegment seg = alloc.allocate(${struct.name}$LAYOUT);
    ${struct.name}$fill(alloc, seg, value);
    return seg;
  }

  static void ${struct.name}$fill(SegmentAllocator alloc, MemorySegment seg, ${struct.name} value) {
${fill || "    // no fields"}
  }

  static ${struct.name} ${struct.name}$read(MemorySegment seg) {
    return new ${struct.name}(${read ? `\n${read}` : ""});
  }
`;
};

const enumMarshal = (name: string): string => `
  static ${name} ${name}$of(int ordinal) {
    ${name}[] values = ${name}.values();

    if (ordinal < 0 || ordinal >= values.length) {
      throw new FfiException("Unknown ordinal for ${name}: " + ordinal);
    }

    return values[ordinal];
  }
`;

/**
 * The three walks an array element type needs: allocate-and-fill going out, read coming
 * back, and release — since a *returned* array has no generated freer of its own, the
 * caller frees each element that owns memory and then the one backing allocation.
 */
const arrayWalks = (lang: JavaLang, elem: Type): string => {
  const java = lang.type(elem);
  const stride = strideOf(lang, elem);
  const layout = lang.layout(elem);

  const write = lang.isStruct(elem)
    ? `      ${elem}$fill(alloc, a.asSlice(i * ${stride}, ${stride}), value[i]);`
    : `      a.setAtIndex(${layout}, i, ${toC(lang, elem, "value[i]")});`;

  const read = lang.isStruct(elem)
    ? `      out[i] = ${elem}$read(a.asSlice(i * ${stride}, ${stride}));`
    : `      out[i] = ${fromC(lang, elem, `a.getAtIndex(${layout}, i)`)};`;

  const freeElement = lang.isStruct(elem)
    ? `      free${elem}(a.asSlice(i * ${stride}, ${stride}));`
    : elem === "string"
      ? `      freeString(a.getAtIndex(C_POINTER, i));`
      : undefined;

  return `
  static MemorySegment array$${elem}(SegmentAllocator alloc, ${java}[] value) {
    if (value == null || value.length == 0) {
      return MemorySegment.NULL;
    }

    MemorySegment a = alloc.allocate(${layout}, value.length);

    for (int i = 0; i < value.length; i++) {
${write}
    }

    return a;
  }

  static ${java}[] array$${elem}(MemorySegment p, long len) {
    if (p.address() == 0 || len == 0) {
      return new ${java}[0];
    }

    MemorySegment a = p.reinterpret(len * ${stride});
    ${java}[] out = new ${java}[(int) len];

    for (int i = 0; i < out.length; i++) {
${read}
    }

    return out;
  }

  static void free$${elem}(MemorySegment p, long len) {
    if (p.address() == 0) {
      return;
    }
${
  freeElement
    ? `
    MemorySegment a = p.reinterpret(len * ${stride});

    for (int i = 0; i < (int) len; i++) {
${freeElement}
    }
`
    : ""
}
    freeArray(p);
  }
`;
};

const paramLayouts =
  (lang: JavaLang) =>
  (p: ExportParam): string[] => {
    switch (p.kind) {
      case "handle":
        return ["C_LONG_LONG"];
      // A future id is an `int64` by value, exactly as a handle index is — spelled out
      // rather than left to the `default` below, which would make it a pointer and
      // misread the whole rest of the argument list at the linker level.
      case "future":
        return ["C_LONG_LONG"];
      // A callback invocation id, likewise by value.
      case "inv":
        return ["C_LONG_LONG"];
      case "value":
        return needsLength(p.v.type)
          ? [lang.layout(p.v.type), "C_SIZE_T"]
          : [lang.layout(p.v.type)];
      // A callback argument arrives *through* a pointer to our own storage, so the layout is
      // `C_POINTER` whatever the argument's type — and the length beside it is a pointer too,
      // unlike the plain `C_SIZE_T` an inbound length-carrying value passes by value.
      case "out":
        return needsLength(p.v.type)
          ? ["C_POINTER", "C_POINTER"]
          : ["C_POINTER"];
      // A two-way callback's answer, which travels the other way: the library reads these
      // rather than writing them, so both are by value. `rerr` is still a pointer — it is a
      // `const char *` — but one indirection shallower than the `**C.char` cerr is.
      case "rok":
        return ["C_SHORT"];
      case "rerr":
        return ["C_POINTER"];
      // clen, cok and cerr are all out-parameters, i.e. pointers to caller storage.
      default:
        return ["C_POINTER"];
    }
  };

const descriptorOf = (e: CExport, lang: JavaLang): string => {
  const params = e.params.flatMap(paramLayouts(lang));

  if (e.returns.kind === "void") {
    return `FunctionDescriptor.ofVoid(${params.join(", ")})`;
  }

  const ret =
    e.returns.kind === "handle" || e.returns.kind === "future"
      ? "C_LONG_LONG"
      : lang.layout(e.returns.type);

  return `FunctionDescriptor.of(${[ret, ...params].join(", ")})`;
};

/** Every array element type the binding has to be able to walk. */
const elementTypes = (
  api: ApiType,
  exports: Exports,
  lang: JavaLang,
): Type[] => {
  const found = new Set<Type>();

  const note = (t: Type) => {
    if (lang.isArray(t)) {
      found.add(lang.elem(t));
    }
  };

  for (const s of api.structs) {
    for (const p of s.properties) {
      note(p.type);
    }
  }

  for (const e of exports.exports) {
    for (const p of e.params) {
      if (p.kind === "value" || p.kind === "out") {
        note(p.v.type);
      }
    }
    if (e.returns.kind === "value") {
      note(e.returns.type);
    }
  }

  return Array.from(found);
};

/**
 * The consumer side of the future registry: one daemon thread blocked in `Ffi_WaitAny` for
 * the whole process, and a small pool that collects each operation the moment that thread
 * reports it done. Emitted only when the api has an async method, so a synchronous binding
 * starts no threads it will never use.
 *
 * The point of the shape is what it *replaces*. An `_Await` is a blocking downcall, so
 * waiting in one costs a real OS thread for as long as the operation takes — one per
 * operation in flight, and virtual threads do not help, because a downcall pins its carrier.
 * `Ffi_WaitAny` moves the waiting to one thread and leaves the `_Await` with nothing to wait
 * for, so a thread is only ever committed to a result that has already arrived.
 *
 * Two threads rather than one, and not the `upcall` loop that drains callbacks. They
 * look like the same job, but a listener runs **inline** on the upcall thread and a listener
 * is consumer code: one that awaits a future would then be blocking the very thread that has
 * to notice the completion. That is a deadlock rather than the documented back-pressure, so
 * the two drains stay independent — see `docs/guide/callbacks.md` §6.
 */
const futuresRuntime = `
  //=== FUTURES ===

  private static final MethodHandle Ffi_WaitAny$MH =
      downcall("Ffi_WaitAny", FunctionDescriptor.of(C_LONG_LONG, C_INT));

  private static final java.util.concurrent.atomic.AtomicInteger COLLECTORS =
      new java.util.concurrent.atomic.AtomicInteger();

  /**
   * Runs the collection of a completed operation, and nothing else. One task per operation
   * that <b>finishes</b>, each of them brief: the {@code _Await} it makes returns without
   * waiting, because {@link #drain$} only hands over ids the library has already reported.
   *
   * <p>Not the drain thread itself, and that is the whole reason this pool is still here.
   * Completing a {@code CompletableFuture} runs every dependent the caller attached, on the
   * completing thread — so a continuation that blocks, {@code thenApply(v -> other.join())}
   * being the obvious one, would wedge the one thread that notices completions and deadlock
   * outright.
   *
   * <p>Daemon threads: an unawaited operation must never keep the JVM alive.
   */
  private static final java.util.concurrent.ExecutorService ASYNC =
      java.util.concurrent.Executors.newCachedThreadPool(
          r -> thread$(r, "collect-" + COLLECTORS.incrementAndGet()));

  /**
   * Stands in for an id the drain thread reported before {@link #pending$} had recorded
   * anything to hand it to — the library can finish an operation before {@code _Start} has
   * even returned its id, and a short one usually does.
   *
   * <p>{@link #PENDING} is the rendezvous between the two: whichever arrives second finds the
   * other's entry and dispatches. Every access is one atomic map operation, so exactly one of
   * them does.
   */
  private static final Object READY = new Object();

  /**
   * Started operations, by the id the library allocated: either the collection waiting to be
   * run, or {@link #READY}. An entry covers one operation and is removed by whoever
   * dispatches it.
   */
  private static final java.util.concurrent.ConcurrentHashMap<Long, Object> PENDING =
      new java.util.concurrent.ConcurrentHashMap<>();

  private static Thread AWAITS;

  /**
   * Records how a started operation is collected and returns the future it will fill.
   *
   * <p>Called by every async method after its {@code _Start}, with the id that call returned.
   * The collection is not run here — it is run when the library says the result is there.
   */
  static <T> java.util.concurrent.CompletableFuture<T> pending$(
      long id, java.util.function.Supplier<T> collect) {
    java.util.concurrent.CompletableFuture<T> future =
        new java.util.concurrent.CompletableFuture<>();

    Runnable settle =
        () -> {
          try {
            future.complete(collect.get());
          } catch (Throwable t) {
            // A @throws method arrives here, and this is what makes join() throw a
            // CompletionException whose cause is the FfiException.
            future.completeExceptionally(t);
          }
        };

    startAwaits$();

    // READY: the operation completed, and was reported, before we got here. Ours is then the
    // second arrival, so ours is the dispatch.
    if (PENDING.put(id, settle) == READY) {
      PENDING.remove(id, settle);
      ASYNC.execute(settle);
    }

    return future;
  }

  /**
   * Starts the drain thread on the first async call, so a consumer that only makes
   * synchronous calls starts no thread at all — the same way one that registers no listener
   * starts no upcall thread.
   */
  private static synchronized void startAwaits$() {
    if (AWAITS == null) {
      AWAITS = thread$(Ffi::drain$, "await");
      AWAITS.start();
    }
  }

  /**
   * Blocks in {@code Ffi_WaitAny} until some operation completes, then hands its collection to
   * {@link #ASYNC}. One thread, whatever the number in flight.
   *
   * <p>The 250ms timeout is not a polling interval — the wait on the Go side is a channel
   * receive, so a completion is picked up as soon as it happens. It exists only so this loop
   * comes back around periodically instead of parking in native code forever.
   */
  private static void drain$() {
    while (true) {
      long id;

      try {
        id = (long) Ffi_WaitAny$MH.invokeExact(250);
      } catch (Throwable t) {
        // The registry itself failed, which nothing here can recover from. Ending the thread
        // beats spinning on it: every operation still in flight stays unfinished, which is at
        // least visible in a stack dump, unlike a thread burning a core.
        System.err.println("genffi: await drain stopped");
        t.printStackTrace();
        return;
      }

      if (id == 0) {
        continue;
      }

      Object entry = PENDING.putIfAbsent(id, READY);

      // Absent: reported before pending$ recorded its collection, so READY is left behind for
      // it to find. Present: the collection is ours to run.
      if (entry != null) {
        PENDING.remove(id, entry);
        ASYNC.execute((Runnable) entry);
      }
    }
  }
`;

/**
 * How one callback argument is collected: the cell to allocate for it, the statements that
 * read a Java value out of that cell, and the statements that release whatever the library
 * allocated for it.
 *
 * The releases are not an extra: an argument crosses exactly the way a return value does, so
 * a `String` arrives as a `C.CString` the caller owns and every one of these is the same
 * freer `releaseReturn` would have picked. The drain thread is the caller here, and leaking
 * on every event is what "the caller frees it" costs if this is skipped.
 */
type CollectedArg = {
  /** Storage for the library to write through. */
  alloc: string[];
  /** The cell pointers, in the order the accessor's descriptor expects them. */
  pass: string[];
  /** Assignments to the pre-declared local, then the release of what came with it. */
  read: string[];
};

const collectArg = (lang: JavaLang, v: VarType): CollectedArg => {
  const cell = `${v.name}$`;
  const type = v.type;

  // A struct arrives *as* the cell — it crosses by value, so the storage allocated here is
  // the struct itself rather than a pointer to one, and `Free<Struct>` takes that same
  // address. No indirection to read through, and no length.
  if (lang.isStruct(type)) {
    return {
      alloc: [`MemorySegment ${cell} = arena.allocate(${type}$LAYOUT);`],
      pass: [cell],
      read: [`${v.name} = ${type}$read(${cell});`, `free${type}(${cell});`],
    };
  }

  const raw = `${cell}p`;
  const len = `${cell}n`;
  const carries = needsLength(type);

  const value = lang.isModel(type)
    ? `json$read(${raw}, ${len}, ${lang.type(type)}.class)`
    : fromC(lang, type, raw, len);

  const release = lang.isArray(type)
    ? [`free$${lang.elem(type)}(${raw}, ${len});`]
    : type === "string"
      ? [`freeString(${raw});`]
      : type === "Uint8Array" || lang.isModel(type)
        ? [`freeBytes(${raw});`]
        : [];

  return {
    alloc: [
      `MemorySegment ${cell} = arena.allocate(${lang.layout(type)});`,
      ...(carries
        ? [`MemorySegment ${cell}len = arena.allocate(C_SIZE_T);`]
        : []),
    ],
    pass: carries ? [cell, `${cell}len`] : [cell],
    read: [
      `var ${raw} = ${cell}.get(${lang.layout(type)}, 0);`,
      // Read, never measured: the payload may contain NUL bytes, which is the whole reason
      // the length crosses beside it.
      ...(carries ? [`long ${len} = ${cell}len.get(C_SIZE_T, 0);`] : []),
      `${v.name} = ${value};`,
      ...release,
    ],
  };
};

/**
 * The Java zero of an answer type. It initializes `value` before the listener runs, so the
 * `_Return` on the failure path has something well-defined to send — the library ignores it,
 * because `err` is non-NULL, but the marshalling still has to happen.
 *
 * Only the primitives need a real zero. Every reference shape starts `null` and
 * `answerToC` is what tolerates it, which is the half that cannot be done here: an enum has
 * no null ordinal and a struct crosses by value, so neither has a Java zero worth writing.
 */
const zeroAnswer = (lang: JavaLang, type: Type): string => {
  if (type === "boolean") {
    return "false";
  }
  if (type === "bigint") {
    return "0L";
  }
  if (type === "int") {
    return "0";
  }
  if (type === "number") {
    return "0.0";
  }

  return "null";
};

/**
 * An answer as the C argument to send it as — `toC`'s counterpart for the one path that has to
 * survive a `null`.
 *
 * The difference is the failure path. A listener that threw never produced a value, so every
 * reference shape arrives here `null`, and two of them would otherwise not survive it: an enum
 * has no ordinal to read and a struct crosses **by value**, so there is no NULL to pass. Zeroed
 * storage is what a by-value struct's nothing looks like, and `0` is an ordinal the enum
 * certainly declares — neither is ever read, because `err` is what the library looks at first.
 */
const answerToC = (lang: JavaLang, type: Type, expr: string): string => {
  if (lang.isArray(type)) {
    return `array$${lang.elem(type)}(arena, ${expr})`;
  }
  if (type === "string") {
    return `str(arena, ${expr})`;
  }
  if (type === "Uint8Array") {
    return `bytes(arena, ${expr})`;
  }
  // Its JSON encoding, and from there the `Uint8Array` path unchanged.
  if (lang.isModel(type)) {
    return `${expr} == null ? MemorySegment.NULL : bytes(arena, json$write(${expr}))`;
  }
  if (type === "boolean") {
    return `(short) (${expr} ? 1 : 0)`;
  }
  if (lang.isEnum(type)) {
    return `${expr} == null ? 0 : ${expr}.ordinal()`;
  }
  if (lang.isStruct(type)) {
    return `${expr} == null ? arena.allocate(${type}$LAYOUT) : ${type}$write(arena, ${expr})`;
  }

  return expr;
};

/**
 * The Java statement that calls one two-way listener method and records what it answered.
 *
 * Three shapes, and `@optional` is what separates them: a plain answer assigns `value`, an
 * `@optional` one unwraps the `Optional` into `value` and `ok`, and an `@optional` **void**
 * method has only presence to report, so the boolean the interface returns *is* `ok`.
 */
const answerCall = (lang: JavaLang, e: CExport, call: string): string[] => {
  const { returnType, returnOptional } = e.func;

  if (returnType === "void") {
    return returnOptional ? [`ok = ${call};`] : [`${call};`];
  }

  if (!returnOptional) {
    return [`value = ${call};`];
  }

  // `orElse` rather than `get`, because the absent branch still has to leave `value` at
  // something marshallable — and the zero it falls back to is the same one the failure path
  // starts from.
  return [
    `${lang.optional(returnType)} got = ${call};`,
    `ok = got.isPresent();`,
    `value = got.orElse(${zeroAnswer(lang, returnType)});`,
  ];
};

/**
 * The pool two-way callbacks run on, and one `<Iface>_<Method>$answer` per method that
 * answers.
 *
 * **The pool is the deadlock fix, not an optimization.** A two-way callback parks a goroutine
 * in the library until its `_Return` arrives, so whichever thread runs the listener must not be
 * the thread that has to deliver that answer. Run inline on the drain thread, a listener whose
 * body calls back into the library — a perfectly ordinary thing to write — would post an
 * invocation that only the drain thread could pick up, while the drain thread sat inside the
 * downcall waiting for it. Handing the listener to a pool leaves the drain loop free, so the
 * nested invocation is picked up and answered and the whole nest unwinds.
 *
 * Cached and unbounded, so there is no nesting depth at which the fix stops working; daemon, so
 * an unanswered callback never keeps the JVM alive. Emitted only when the api declares a
 * two-way method, which is why a fire-and-forget binding still starts exactly one thread.
 *
 * What it costs is the guarantee that callbacks never overlap: a two-way listener's body can now
 * run alongside a one-way callback posted after it. Order *per emitting goroutine* survives,
 * because the library is parked and cannot post that goroutine's next invocation until this one
 * is answered — see `docs/guide/callbacks.md` §6.
 */
const answersRuntime = (answering: CExport[], lang: JavaLang): string => {
  const methods = answering
    .map((e) => {
      const base = e.symbol.replace(/_Return$/, "");
      const { returnType, returnOptional } = e.func;
      const returns = returnType !== "void";

      const params = e.func.params.map((p) => `${lang.type(p.type)} ${p.name}`);

      // `listener$` rather than `target`, which is `dispatch$`'s name for the same object: a
      // declared parameter may legitimately be called `target`, and here it would be in scope
      // beside it. The `$` is what keeps it out of the way, as everywhere else in this class.
      const call = `((${e.iface}) listener$).${e.func.name}(${e.func.params
        .map((p) => p.name)
        .join(", ")})`;

      // Built from the descriptor rather than from the declared shape, so the argument list
      // cannot drift from the `FunctionDescriptor` the same descriptor produced — a mismatch
      // there is a linker-level corruption rather than a compile error.
      //
      // **Every argument is bound to a typed local first**, and that is not tidiness.
      // `invokeExact` is signature-polymorphic and matches on the *static* types at the call
      // site, and a conditional expression in that position is a poly expression: javac types
      // `err == null ? MemorySegment.NULL : str(arena, err)` as `Object` and the handle throws
      // `WrongMethodTypeException` at the first call. A local with a declared type is what
      // pins it, which is the same reason `lang.carrier` exists at all.
      const locals: string[] = [];
      const args = e.params.flatMap((p) => {
        if (p.kind === "inv") {
          return ["inv"];
        }

        if (p.kind === "value") {
          locals.push(
            `${lang.carrier(p.v.type)} value$ = ${answerToC(lang, p.v.type, "value")};`,
          );

          if (!needsLength(p.v.type)) {
            return ["value$"];
          }

          // A model answer's length measures its *encoding*, so the bytes have to exist before
          // it can be taken — the same ordering `returnBytes` establishes on the Go side.
          locals.push(
            lang.isModel(p.v.type)
              ? `long value$n = value$.byteSize();`
              : `long value$n = ${lengthOf("value")};`,
          );

          return ["value$", "value$n"];
        }

        if (p.kind === "rok") {
          locals.push(`short ok$ = (short) (ok ? 1 : 0);`);
          return ["ok$"];
        }

        // `str` already answers a null with MemorySegment.NULL, so there is no branch to
        // write here — NULL is exactly what "the callback succeeded" looks like.
        locals.push(`MemorySegment err$ = str(arena, err);`);
        return ["err$"];
      });

      return `
  private static void ${base}$answer(
      long inv, Object listener$${params.length > 0 ? `, ${params.join(", ")}` : ""}) {
${returns ? `    ${lang.type(returnType)} value = ${zeroAnswer(lang, returnType)};\n` : ""}${returnOptional ? "    boolean ok = false;\n" : ""}    String err = null;

    try {
      if (listener$ == null) {
        // The registration was closed between the post and this task, so there is nobody to
        // ask. Reported as a failure rather than skipped: the goroutine is parked on an answer
        // and something has to arrive, and a silent zero would be a fabricated one.
        throw new IllegalStateException(
            "the listener was unregistered before this callback could be answered");
      }

${answerCall(lang, e, call)
  .map((l) => `      ${l}`)
  .join("\n")}
    } catch (Throwable t) {
      // Everything the listener can do wrong ends up here and travels back as the error the
      // method's @throws promised. Nothing may propagate out of this task: the thread is the
      // pool's, there is no caller to receive it, and a goroutine is waiting.
      err = t.toString();
    }

    try (Arena arena = Arena.ofConfined()) {
${locals.map((l) => `      ${l}`).join("\n")}

      ${base}_Return$MH.invokeExact(${args.join(", ")});
    } catch (Throwable t) {
      // The answer itself could not be delivered, which nothing here can retry — the arena is
      // gone and the value with it. The parked goroutine stays parked until the queue is shut
      // down, and Callback_Count is what shows it.
      System.err.println("genffi: could not answer callback ${base}");
      t.printStackTrace();
    }
  }
`;
    })
    .join("");

  return `

  private static final java.util.concurrent.atomic.AtomicInteger ANSWERERS =
      new java.util.concurrent.atomic.AtomicInteger();

  /**
   * The pool two-way callbacks run on — see {@code docs/guide/callbacks.md} §6.
   *
   * <p>Not the drain thread, and that is the whole point rather than a refinement. A callback
   * that answers back parks a goroutine inside the library until its {@code _Return} arrives,
   * so a listener run <b>on</b> the drain thread could not call back into the library: the
   * invocation it posted would be waiting for the very thread sitting inside its downcall.
   * Running listeners here leaves the drain loop free to pick that nested invocation up.
   *
   * <p>Cached and unbounded, so no nesting depth defeats it. Daemon, so an unanswered callback
   * never holds the JVM open.
   */
  private static final java.util.concurrent.ExecutorService ANSWERS =
      java.util.concurrent.Executors.newCachedThreadPool(
          r -> thread$(r, "answer-" + ANSWERERS.incrementAndGet()));
${methods}`;
};

/**
 * The consumer side of the callback queue: a registry of live listeners, one daemon thread
 * draining the library's invocations, and a `switch` over the global method ordinal that
 * collects each one's arguments and either calls the listener or hands it to `ANSWERS`.
 *
 * There are no upcall stubs and no function pointers here, deliberately. The library queues
 * an invocation and this thread pulls it, which is the one mechanism Java, Node and a
 * hand-written C caller can all consume — see `docs/guide/callbacks.md`.
 *
 * One thread, and the listener invoked on it inline. That is sound because the library never
 * waits: a slow listener is back-pressure on the queue rather than a deadlock, and running
 * them on one thread gives delivery in the order the library made the calls, which a pool
 * would not.
 */
const callbacksRuntime = (exports: Exports, lang: JavaLang): string => {
  const answering = exports.exports.filter((e) => e.upcall?.phase === "return");

  const cases = exports.exports
    .filter((e) => e.upcall?.phase === "args")
    .map((e) => {
      const args = e.func.params.map((p) => collectArg(lang, p));
      const indent = (lines: string[], by: string) =>
        lines.map((l) => `${by}${l}`).join("\n");

      // Declared outside the try so the listener call can sit outside it too — a listener
      // that throws must reach `pump$`'s reporting arm, not be rewrapped as an FFI failure
      // by the `catch (Throwable)` that guards the downcall.
      const hoisted = e.func.params.map(
        (p) => `${lang.type(p.type)} ${p.name};`,
      );

      const call = `${e.symbol}$MH.invokeExact(inv${
        args.length > 0 ? `, ${args.flatMap((a) => a.pass).join(", ")}` : ""
      });`;

      const body =
        args.length > 0
          ? [
              indent(
                args.flatMap((a) => a.alloc),
                "          ",
              ),
              `          ${call}`,
              indent(
                args.flatMap((a) => a.read),
                "          ",
              ),
            ].join("\n")
          : `          ${call}`;

      const answer = answering.find(
        (r) => r.upcall?.ordinal === e.upcall?.ordinal,
      );

      // A two-way callback runs on the ANSWERS pool rather than here, and the invocation is
      // not finished until its `_Return` has been made — so the whole of it, the listener call
      // and the answer both, becomes one task. `dispatch$` returning is no longer "the
      // callback has been delivered", which is exactly what frees the drain thread to pick up
      // whatever the listener's own body posts.
      // Captured directly rather than copied. `inv` is a parameter and each argument is
      // assigned exactly once, in a `try` whose only `catch` throws — so all of them are
      // effectively final at this point and the lambda may close over them as they are.
      const deliver = answer
        ? `        ANSWERS.execute(
            () -> ${answer.symbol.replace(/_Return$/, "")}$answer(
                inv, target${e.func.params.length > 0 ? `, ${e.func.params.map((p) => p.name).join(", ")}` : ""}));`
        : `        if (target != null) {
          ((${e.iface}) target).${e.func.name}(${e.func.params.map((p) => p.name).join(", ")});
        }`;

      return `      case ${e.upcall?.ordinal} -> {
${indent(hoisted, "        ")}${hoisted.length > 0 ? "\n" : ""}
        try (Arena arena = Arena.ofConfined()) {
${body}
        } catch (Throwable t) {
          throw rethrow(t);
        }

${deliver}
      }`;
    })
    .join("\n\n");

  return `
  //=== CALLBACKS ===${answering.length > 0 ? answersRuntime(answering, lang) : ""}

  private static final MethodHandle Callback_Register$MH =
      downcall("Callback_Register", FunctionDescriptor.of(C_LONG_LONG));

  private static final MethodHandle Callback_Unregister$MH =
      downcall("Callback_Unregister", FunctionDescriptor.of(C_SHORT, C_LONG_LONG, C_INT));

  /**
   * How long {@link #unregister$} waits for a listener's already-posted invocations to be
   * collected before giving up on them. Generous, because reaching it at all means the drain
   * thread is wedged rather than merely busy.
   */
  private static final int DRAIN_MS = 2000;

  private static final MethodHandle Callback_Next$MH =
      downcall("Callback_Next", FunctionDescriptor.of(C_LONG_LONG, C_INT, C_POINTER, C_POINTER));

  /**
   * The live listeners, by the id {@code Callback_Register} allocated. The library holds the
   * id; this map holds the object, and neither side can see the other's half.
   */
  private static final java.util.concurrent.ConcurrentHashMap<Long, Object> LISTENERS =
      new java.util.concurrent.ConcurrentHashMap<>();

  private static Thread UPCALLS;

  /**
   * Registers a listener and starts the drain thread if this is the first one — so a binding
   * whose consumer never registers anything starts no thread at all, the same way a
   * synchronous one starts no await pool.
   */
  static synchronized long register$(Object implementation) {
    long id;

    try {
      id = (long) Callback_Register$MH.invokeExact();
    } catch (Throwable t) {
      throw rethrow(t);
    }

    LISTENERS.put(id, implementation);

    if (UPCALLS == null) {
      UPCALLS = thread$(Ffi::pump$, "upcall");
      UPCALLS.start();
    }

    return id;
  }

  /**
   * Stops delivery to a listener and waits for what the library has already posted to be
   * collected.
   *
   * <p>The wait is the whole of what makes closing safe. Emitting through a listener and
   * closing the registration on the next line is the *first* thing a caller writes, and the
   * queue is asynchronous — so without it the tail of the call's own callbacks would be
   * discarded, and discarded silently, because a dropped invocation is indistinguishable
   * from one that was never made.
   *
   * <p>Removing from {@code LISTENERS} only afterwards is the other half: {@link #dispatch$}
   * reads its target before collecting the arguments, so once the library reports the
   * listener drained, every invocation for it has already found its object.
   *
   * <p>Closing from inside one of your own callbacks skips the wait, and must: the drain
   * thread is the thread that would have to do the draining, so waiting on it here would be
   * waiting for ourselves.
   */
  static void unregister$(long id) {
    int timeout = Thread.currentThread() == UPCALLS ? 0 : DRAIN_MS;

    try {
      short drained = (short) Callback_Unregister$MH.invokeExact(id, timeout);

      if (drained == 0 && timeout > 0) {
        System.err.println(
            "genffi: listener " + id + " still had callbacks pending after " + timeout
                + "ms; they will not be delivered");
      }
    } catch (Throwable t) {
      throw rethrow(t);
    }

    LISTENERS.remove(id);
  }

  /**
   * Blocks in {@code Callback_Next} until the library posts something, then dispatches it.
   *
   * <p>The 250ms timeout is not a polling interval — the wait on the Go side is a channel
   * receive, so an invocation is picked up as soon as it is posted. It exists only so this
   * loop comes back around periodically instead of parking in native code forever.
   */
  private static void pump$() {
    while (true) {
      long inv;
      long listener;
      int method;

      try (Arena arena = Arena.ofConfined()) {
        MemorySegment listener$ = arena.allocate(C_LONG_LONG);
        MemorySegment method$ = arena.allocate(C_INT);

        inv = (long) Callback_Next$MH.invokeExact(250, listener$, method$);

        if (inv == 0) {
          continue;
        }

        listener = listener$.get(C_LONG_LONG, 0);
        method = method$.get(C_INT, 0);
      } catch (Throwable t) {
        // The queue itself failed, which nothing here can recover from. Ending the thread
        // beats spinning on it — every later invocation is dropped, and the count says so.
        System.err.println("genffi: callback drain stopped");
        t.printStackTrace();
        return;
      }

      try {
        dispatch$(inv, listener, method);
      } catch (Throwable t) {
        // A listener that throws must not take the drain thread with it: there is no caller
        // to propagate to, and the next invocation is already queued behind this one.
        System.err.println("genffi: listener threw for callback method " + method);
        t.printStackTrace();
      }
    }
  }

  /**
   * Collects one invocation's arguments and calls the listener.
   *
   * <p>The arguments are collected <b>whether or not the listener is still registered</b>:
   * the accessor is what releases the library's slot, so skipping it for a closed
   * registration would leak one invocation per event in flight at close time.
   */
  private static void dispatch$(long inv, long listener, int method) {
    Object target = LISTENERS.get(listener);

    switch (method) {
${cases}

      default -> throw new IllegalStateException("unknown callback method ordinal " + method);
    }
  }
`;
};

export const generateFfi = (
  api: ApiType,
  exports: Exports,
  layouts: Record<string, Layout>,
  lang: JavaLang,
  lib: string,
  pkg: string,
  /**
   * Where Jackson is imported from — `java.jacksonPkg`, the same configurable prefix the
   * `GenModel` records already use for `@JsonSubTypes`, so a shaded copy is reachable
   * from both halves. Only read when the api names a model type.
   */
  jacksonPkg: string = JACKSON,
): string => {
  const async = api.interfaces.some((i) => i.functions.some((f) => f.async));
  // Emitted only when something crosses as JSON, so a binding that names no model type
  // neither imports Jackson nor requires it on the class path.
  const models = (api.models ?? []).length > 0;
  const callbacks = api.interfaces.some((i) => i.callback);
  const ordered = containmentOrder(api.structs);
  const elements = elementTypes(api, exports, lang);

  const structFree = api.structs
    .map(
      (s) => `
  private static final MethodHandle Free${s.name}$MH =
      downcall("Free${s.name}", FunctionDescriptor.ofVoid(C_POINTER));

  static void free${s.name}(MemorySegment p) {
    try {
      Free${s.name}$MH.invokeExact(p);
    } catch (Throwable t) {
      throw rethrow(t);
    }
  }
`,
    )
    .join("");

  const handles = exports.exports
    .map(
      (e) => `  static final MethodHandle ${e.symbol}$MH =
      downcall("${e.symbol}", ${descriptorOf(e, lang)});
`,
    )
    .join("\n");

  return `package ${pkg};

${IMPORTS}${models ? `\nimport ${jacksonPkg}.annotation.JsonInclude;\nimport ${jacksonPkg}.databind.ObjectMapper;\nimport ${jacksonPkg}.datatype.jdk8.Jdk8Module;` : ""}

/**
 * The native boundary. Generated — do not edit.
 *
 * <p>Package-private on purpose: every symbol, layout and offset below is an
 * implementation detail of the wrapper classes beside it, and none of it is part of the
 * API this package offers. See {@code docs/guide/java-binding.md}.
 *
 * <p>Requires Java 22 or later, and {@code --enable-native-access} for whatever owns this
 * class.
 */
// Restricted methods — libraryLookup, downcallHandle and reinterpret — are the point of
// this class, and the caller has already had to grant native access to load it at all.
// Suppressed here and nowhere else, so the warning still means something everywhere else.
@SuppressWarnings("restricted")
final class Ffi {
${preamble(lib)}
${helpers}${async || callbacks ? threadsRuntime(lib) : ""}${models ? json : ""}${async ? futuresRuntime : ""}${callbacks ? callbacksRuntime(exports, lang) : ""}
  //=== FIXED FREE FUNCTIONS ===

  private static final MethodHandle FreeString$MH =
      downcall("FreeString", FunctionDescriptor.ofVoid(C_POINTER));

  private static final MethodHandle FreeBytes$MH =
      downcall("FreeBytes", FunctionDescriptor.ofVoid(C_POINTER));

  private static final MethodHandle FreeArray$MH =
      downcall("FreeArray", FunctionDescriptor.ofVoid(C_POINTER));

  static void freeString(MemorySegment p) {
    try {
      FreeString$MH.invokeExact(p);
    } catch (Throwable t) {
      throw rethrow(t);
    }
  }

  static void freeBytes(MemorySegment p) {
    try {
      FreeBytes$MH.invokeExact(p);
    } catch (Throwable t) {
      throw rethrow(t);
    }
  }

  static void freeArray(MemorySegment p) {
    try {
      FreeArray$MH.invokeExact(p);
    } catch (Throwable t) {
      throw rethrow(t);
    }
  }

  //=== ENUMS ===
${api.enums.map((e) => enumMarshal(e.name)).join("")}
  //=== LAYOUTS ===

${ordered.map((s) => structLayout(layouts[s.name], lang)).join("\n")}
  //=== MARSHALING ===
${ordered.map((s) => structMarshal(s, layouts[s.name], lang)).join("")}
  //=== ARRAYS ===
${elements.map((e) => arrayWalks(lang, e)).join("")}
  //=== STRUCT FREE FUNCTIONS ===
${structFree}
  //=== EXPORTS ===

${handles}
  private static final MethodHandle InitLibrary$MH =
      downcall("InitLibrary", FunctionDescriptor.ofVoid());

  // Last, and after the handle it calls: a static block may not read a field declared
  // below it, and every layout and handle above has to exist before the library runs.
  static {
    try {
      InitLibrary$MH.invokeExact();
    } catch (Throwable t) {
      throw rethrow(t);
    }
  }
}
`;
};
