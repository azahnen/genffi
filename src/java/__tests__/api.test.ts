import { describe, expect, it } from "vitest";
import { generateApi } from "../../common/api.ts";
import { generateJavaApi, JAVA_RELEASE } from "../api.ts";

/**
 * String comparison over the Java binding.
 *
 * It cannot see a defect — `ffm-build.test.ts` runs the thing for that, and
 * `ffm-compile.test.ts` puts it through `javac`. What it does see is a change nobody
 * meant to make, which is the other half of the problem and the cheaper half to catch.
 */
const pkg = "com.example.api";

const generated = generateJavaApi(
  "java",
  generateApi("src/java/__tests__/binding.fixtures.ts"),
  pkg,
  "demo",
);

const file = (name: string) =>
  generated.files.find((f) => f.path.endsWith(`/${name}.java`))?.content ?? "";

describe("generateJavaApi", () => {
  it("should emit one class per declaration, plus the boundary and its exception", () => {
    expect(generated.files.map((f) => f.path)).toEqual([
      "com/example/api/Ffi.java",
      "com/example/api/FfiException.java",
      // How to build and run this binding, with this project's library name, package and
      // --release filled in — the one file Java has for the purpose.
      "com/example/api/package-info.java",
      "com/example/api/Kind.java",
      "com/example/api/Point.java",
      "com/example/api/Registry.java",
      "com/example/api/Session.java",
      "com/example/api/View.java",
    ]);
  });

  // The point of emitting it at all: the three commands used to live in
  // `docs/guide/java-binding.md` with placeholders, and in `ffm-build.test.ts` with real
  // values. A consumer substituted the library name, the package and the release by hand.
  // Here they are already substituted — so
  // each one has to actually come from the arguments, not from prose.
  it("should document the build with this project's own values filled in", () => {
    const info = generated.files.find((f) =>
      f.path.endsWith("package-info.java"),
    )?.content;

    expect(info).toContain(`javac --release ${JAVA_RELEASE} -d classes`);
    expect(info).toContain("com/example/api/*.java");
    expect(info).toContain("--enable-native-access=ALL-UNNAMED");
    expect(info).toContain("-Djava.library.path=");
    // The library name in all three of its forms: what `make shared` produces, what
    // `System.loadLibrary` resolves, and the property that overrides the search entirely.
    expect(info).toContain("libdemo.dylib, libdemo.so or demo.dll");
    expect(info).toContain('System.loadLibrary("demo")');
    expect(info).toContain("-Dgenffi.library.demo=/path/to/libdemo.so");
    // Javadoc, so it has to precede the package clause to attach to anything.
    expect(info?.indexOf("/**")).toBeLessThan(
      info?.indexOf(`package ${pkg};`) as number,
    );
  });
});

describe("the layout", () => {
  it("should emit the padding a C compiler would insert and Java would not", () => {
    // short at 0, pointer at 8, int at 16, enum at 20, and two bytes of tail so an array
    // of them strides by 24.
    expect(file("Ffi"))
      .toContain(`  static final GroupLayout Point$LAYOUT = MemoryLayout.structLayout(
      C_SHORT.withName("on"),
      MemoryLayout.paddingLayout(6),
      C_POINTER.withName("label"),
      C_INT.withName("count"),
      C_INT.withName("kind")
  ).withName("Point");`);

    expect(file("Ffi")).toContain("static final long Point$label = 8L;");
    expect(file("Ffi")).toContain("static final long Point$kind = 20L;");
  });

  it("should read size_t and long long from the platform rather than assume them", () => {
    expect(file("Ffi")).toContain(
      `(ValueLayout.OfLong) CANONICAL.get("size_t")`,
    );
    expect(file("Ffi")).toContain(
      `(ValueLayout.OfLong) CANONICAL.get("long long")`,
    );
  });

  it("should call InitLibrary after the handle it invokes, never before", () => {
    const ffi = file("Ffi");

    expect(ffi.indexOf("MethodHandle InitLibrary$MH")).toBeLessThan(
      ffi.indexOf("InitLibrary$MH.invokeExact()"),
    );
  });
});

describe("the lifecycle tags", () => {
  it("should give a @singleton static methods and no constructor", () => {
    expect(file("Registry")).toContain("public final class Registry {");
    expect(file("Registry")).toContain("private Registry() {}");
    expect(file("Registry")).toContain(
      "public static Session open(Point at) {",
    );
  });

  it("should not re-emit the closer on the interface that declared it", () => {
    expect(file("Registry")).not.toContain("close(");
  });

  it("should make a @handle AutoCloseable and refuse to be used after close", () => {
    const session = file("Session");

    expect(session).toContain(
      "public final class Session implements AutoCloseable {",
    );
    expect(session).toContain(
      `throw new IllegalStateException("Session is closed");`,
    );
    expect(session).toContain("Ffi.Registry_Close$MH.invokeExact(handle);");
  });

  it("should hold a @fold's chain in fields and produce it without a native call", () => {
    expect(file("View")).toContain("private final Session session;");
    expect(file("View")).toContain("private final String scope;");

    // The producer is on the handle, and `this` is the root of the chain.
    expect(file("Session")).toContain("return new View(this, scope);");
  });

  it("should replay the chain on every folded call", () => {
    expect(file("View")).toContain(
      "Ffi.View_Find$MH.invokeExact(session.handle(), Ffi.str(arena, scope), Ffi.str(arena, key), cok$)",
    );
  });
});

describe("the method tags", () => {
  it("should return the primitive Optional flavour for a numeric @optional", () => {
    expect(file("View")).toContain(
      "public java.util.OptionalLong find(String key) {",
    );
    expect(file("View")).toContain("return java.util.OptionalLong.empty();");
  });

  it("should read cerr, release the message and throw", () => {
    const view = file("View");

    expect(view).toContain("MemorySegment err$ = cerr$.get(Ffi.C_POINTER, 0);");
    expect(view).toContain("Ffi.freeString(err$);");
    expect(view).toContain("throw new FfiException(message$);");
  });

  it("should release the result on the paths that do not return it", () => {
    const view = file("View");

    // Go allocates its result before it looks at `err`, so the error path owns it too.
    expect(view).toContain(`if (err$.address() != 0) {
        Ffi.freeBytes(ret$);`);
  });
});

describe("memory", () => {
  it("should allocate arguments in a confined arena and release the return", () => {
    expect(file("Registry")).toContain(
      "try (Arena arena = Arena.ofConfined()) {",
    );
    expect(file("Registry")).toContain("Ffi.free$string(ret$, len$);");
  });

  it("should pass an allocator when the call returns a struct by value", () => {
    expect(file("Session")).toContain(
      "Ffi.Session_At$MH.invokeExact((SegmentAllocator) arena, handle())",
    );
    expect(file("Session")).toContain("Ffi.freePoint(ret$);");
  });
});

describe("the generated package", () => {
  it("should match the snapshot", () => {
    expect(
      generated.files
        .map(({ path, content }) => `----- ${path}\n${content}`)
        .join("\n"),
    ).toMatchSnapshot();
  });
});

describe("async methods", () => {
  const files = generateJavaApi(
    "async",
    generateApi("src/common/__tests__/async.fixtures.ts"),
    pkg,
    "demo",
  ).files;

  const file = (name: string) =>
    files.find((f) => f.path.endsWith(`/${name}.java`))?.content ?? "";

  it("should return a CompletableFuture from an async method", () => {
    expect(file("Store")).toContain(
      "public java.util.concurrent.CompletableFuture<String> resolve(String path) {",
    );
  });

  // The single property worth protecting: `_Start` runs inline, under a confined arena
  // that closes when it returns. That stays correct only because the library copies its
  // arguments during the call — the same contract as a synchronous export, which is why
  // async needed no new memory rules and no shared arena.
  it("should call _Start inline, under the same confined arena as a sync call", () => {
    const start = file("Store").split("resolve(String path) {")[1];

    expect(start).toContain("try (Arena arena = Arena.ofConfined()) {");
    expect(start).toContain("Ffi.Store_Resolve_Start$MH.invokeExact");
    // and the collecting half is registered against the id, to be run when the library
    // reports the operation done — not submitted to a thread that would wait for it
    expect(start).toContain(
      "Ffi.pending$(future$, () -> await$resolve(future$))",
    );
  });

  it("should give the awaiter its own arena, on the awaiting thread", () => {
    const awaiter = file("BlobReader").split("await$get(long future$) {")[1];

    expect(awaiter).toContain("try (Arena arena = Arena.ofConfined()) {");
    expect(awaiter).toContain(
      "MemorySegment cerr$ = arena.allocate(Ffi.C_POINTER);",
    );
    expect(awaiter).toContain(
      "Ffi.BlobReader_Get_Await$MH.invokeExact(future$, clen$, cerr$)",
    );
    // released on the awaiting side, exactly as a sync call releases before returning
    expect(awaiter).toContain("Ffi.freeBytes(ret$);");
  });

  it("should box a primitive result, since a generic argument cannot be one", () => {
    expect(file("ReadOnlyBlob")).toContain(
      "public java.util.concurrent.CompletableFuture<Long> size() {",
    );
    expect(file("Store")).toContain(
      "public java.util.concurrent.CompletableFuture<Integer> count() {",
    );
  });

  // `pending$` takes a Supplier whatever the shape, so the void collection is one returning
  // null — which is also the only value a `CompletableFuture<Void>` can be completed with.
  it("should collect an async void method through a null-returning supplier", () => {
    expect(file("Store")).toContain(
      "public java.util.concurrent.CompletableFuture<Void> flush() {",
    );
    expect(file("Store")).toContain(
      "Ffi.pending$(future$, () -> { await$flush(future$); return null; })",
    );
    expect(file("Store")).toContain(
      "private static void await$flush(long future$)",
    );
  });

  it("should carry @optional and @throws through to the future's value", () => {
    expect(file("BlobReader")).toContain(
      "public java.util.concurrent.CompletableFuture<java.util.Optional<String>> etag(String name) {",
    );
    expect(file("BlobReader")).toContain("throw new FfiException(message$);");
  });

  it("should return the handle wrapper from an async factory", () => {
    expect(file("Stores")).toContain(
      "public static java.util.concurrent.CompletableFuture<Store> open(StoreCfg cfg) {",
    );
    expect(file("Stores")).toContain("return new Store(ret$);");
  });

  it("should not leak either half of the pair as a public method", () => {
    for (const name of ["Store", "Stores", "BlobReader", "ReadOnlyBlob"]) {
      expect(file(name)).not.toContain(
        "public java.util.concurrent.CompletableFuture<Long> resolve_Start",
      );
      expect(file(name)).not.toMatch(/public \S+ \w+_Await\(/);
      expect(file(name)).not.toMatch(/public \S+ \w+_Start\(/);
    }
  });

  // Daemon both, so an operation nobody awaits cannot keep the JVM alive. Not virtual
  // threads: a blocking downcall pins its carrier, so they would cost a real one anyway.
  it("should wait on one drain thread and collect on a pool", () => {
    expect(file("Ffi")).toContain("Ffi_WaitAny$MH.invokeExact(250)");
    expect(file("Ffi")).toContain(`thread$(Ffi::drain$, "await")`);
    expect(file("Ffi")).toContain(
      `thread$(r, "collect-" + COLLECTORS.incrementAndGet())`,
    );
    expect(file("Ffi")).toContain("t.setDaemon(true);");
    expect(file("Ffi")).not.toContain("newVirtualThreadPerTaskExecutor");
  });

  // The collection is never run on the drain thread, and that is not a preference: it
  // completes the caller's future, which runs every dependent the caller attached — one of
  // which blocking would wedge the only thread that notices completions.
  it("should hand every collection to the pool, never to the drain thread", () => {
    const drain = file("Ffi").split("private static void drain$() {")[1];

    expect(drain).toContain("ASYNC.execute((Runnable) entry);");
    expect(drain).not.toContain("entry.run()");
  });

  // The library can finish a short operation before `_Start` has even returned its id, so
  // the drain thread may report one before `pending$` has recorded anything to hand it to.
  // The map is the rendezvous: whoever arrives second dispatches, and exactly one does.
  it("should rendezvous a completion that beats its own registration", () => {
    expect(file("Ffi")).toContain("if (PENDING.put(id, settle) == READY) {");
    expect(file("Ffi")).toContain(
      "Object entry = PENDING.putIfAbsent(id, READY);",
    );
  });

  it("should not declare the future runtime for a synchronous binding", () => {
    const sync =
      files.length > 0 &&
      generateJavaApi(
        "sync",
        generateApi("examples/fold-model.ts"),
        pkg,
        "demo",
      ).files.find((f) => f.path.endsWith("/Ffi.java"))?.content;

    expect(file("Ffi")).toContain("ASYNC");
    expect(sync).not.toContain("ExecutorService ASYNC");
    expect(sync).not.toContain("Ffi_WaitAny");
  });
});

describe("@listener interfaces", () => {
  const files = generateJavaApi(
    "callback",
    generateApi("src/go/__tests__/callback.fixtures.ts"),
    pkg,
    "demo",
  ).files;

  const file = (name: string) =>
    files.find((f) => f.path.endsWith(`/${name}.java`))?.content ?? "";

  it("should emit an interface the consumer implements, not a wrapper class", () => {
    expect(file("Events")).toContain("public interface Events {");
    expect(file("Events")).toContain(
      "void onBlob(String name, byte[] payload);",
    );
    // Nothing native in the shape a consumer implements — the library is the caller here.
    expect(file("Events")).not.toContain("invokeExact");
  });

  // The token is nested inside the interface so that a `Registration` for one listener is
  // not assignable where another's is expected: a mixed-up argument is then a compile error
  // rather than a listener that silently never fires.
  it("should nest the AutoCloseable registration token", () => {
    expect(file("Events")).toContain(
      "final class Registration implements AutoCloseable {",
    );
    expect(file("Events")).toContain(
      "static Registration register(Events implementation) {",
    );
    expect(file("Events")).toContain("Ffi.unregister$(id);");
  });

  it("should take the registration where the api declares the listener", () => {
    expect(file("Runner")).toContain(
      "public static void run(String label, Events.Registration events) {",
    );
    expect(file("Runner")).toContain("events.id()");
  });

  // One thread, and the listener called on it inline. Sound because the library never
  // waits: a slow listener is back-pressure on the queue, never a deadlock — and one thread
  // is what makes delivery order the order the library called in.
  it("should drain on a single daemon thread", () => {
    expect(file("Ffi")).toContain('thread$(Ffi::pump$, "upcall")');
    expect(file("Ffi")).toContain("Callback_Next$MH.invokeExact(250,");
  });

  it("should let the host prefix thread names through a system property", () => {
    expect(file("Ffi")).toContain(
      'THREADS = System.getProperty("genffi.threads." + LIB, "genffi");',
    );
    expect(file("Ffi")).toContain('new Thread(r, THREADS + "-" + role)');
  });

  it("should start no thread until something registers", () => {
    expect(file("Ffi")).toContain("if (UPCALLS == null) {");
  });

  it("should emit no callback runtime for a binding with no listener", () => {
    const plain = generateJavaApi(
      "plain",
      generateApi("examples/fold-model.ts"),
      pkg,
      "demo",
    ).files.find((f) => f.path.endsWith("/Ffi.java"))?.content;

    expect(plain).not.toContain('"upcall"');
    expect(plain).not.toContain("Callback_Register");
    expect(plain).not.toContain("thread$");
  });

  /**
   * A two-way callback runs on a pool rather than on the drain thread, and that is the
   * feature rather than a refinement: the library is parked waiting for the answer, so a
   * listener whose body calls back into the library must not be occupying the one thread that
   * could deliver the nested invocation.
   *
   * `ffm-build.test.ts` is where that is actually *run* — and where removing the pool hangs
   * rather than fails. What is checked here is that the two paths are wired the way they claim.
   */
  describe("a two-way callback", () => {
    it("should run on a cached daemon pool of its own", () => {
      expect(file("Ffi")).toContain(
        'thread$(r, "answer-" + ANSWERERS.incrementAndGet())',
      );
      expect(file("Ffi")).toContain("newCachedThreadPool(");
    });

    it("should be handed to the pool rather than called inline", () => {
      expect(file("Ffi")).toContain("ANSWERS.execute(");
      expect(file("Ffi")).toContain("Events_Quota$answer(");
    });

    // Fire-and-forget delivery is untouched — it still runs inline on the drain thread, which
    // is what keeps its ordering guarantee.
    it("should leave a fire-and-forget method dispatched inline", () => {
      expect(file("Ffi")).toContain("((Events) target).onBlob(name, payload);");
    });

    // Every argument bound to a typed local first. `invokeExact` matches on *static* types, and
    // a conditional expression in that position is typed `Object` — so a ternary passed
    // directly compiles and then throws WrongMethodTypeException on the first call.
    it("should bind each answer argument to a typed local", () => {
      expect(file("Ffi")).toContain("int value$ = value;");
      expect(file("Ffi")).toContain("MemorySegment err$ = str(arena, err);");
      expect(file("Ffi")).toContain(
        "Events_Quota_Return$MH.invokeExact(inv, value$, err$);",
      );
    });

    it("should unwrap an @optional answer into its two legs", () => {
      expect(file("Ffi")).toContain("ok = got.isPresent();");
      expect(file("Ffi")).toContain("short ok$ = (short) (ok ? 1 : 0);");
    });

    // A goroutine is parked on the answer, so every path has to reach `_Return` — a listener
    // that threw and a registration that was closed included.
    it("should answer even when there is nobody to ask", () => {
      expect(file("Ffi")).toContain("if (listener$ == null) {");
      expect(file("Ffi")).toContain("err = t.toString();");
    });

    it("should declare the interface method with its answer and throws", () => {
      expect(file("Events")).toContain(
        "int quota(long bytes) throws Exception;",
      );
      expect(file("Events")).toContain(
        "java.util.Optional<String> lookup(String key) throws Exception;",
      );
      expect(file("Events")).toContain("void onDone();");
    });

    // The same fixture with every answer taken back off it, so the only difference from the
    // binding above is whether anything asks a question — a binding with listeners and no
    // answers keeps exactly the single-thread shape it had before answers existed.
    it("should emit no answer pool when nothing answers back", () => {
      const api = generateApi("src/go/__tests__/callback.fixtures.ts");

      for (const i of api.interfaces.filter((i) => i.callback)) {
        for (const f of i.functions) {
          f.throws = false;
          f.returnOptional = false;
          f.returnType = "void";
        }
      }

      const plain = generateJavaApi("plain", api, pkg, "demo").files.find((f) =>
        f.path.endsWith("/Ffi.java"),
      )?.content;

      expect(plain).toContain('"upcall"');
      expect(plain).not.toContain('"answer-"');
      expect(plain).not.toContain("ANSWERS");
      expect(plain).not.toContain("$answer(");
    });
  });

  // `@scoped` is the author asserting the one thing genffi cannot infer: that the method
  // does not retain the listener. Given it, the binding can take the interface itself, so a
  // lambda can be written at the call site instead of a registration held by hand.
  describe("a @scoped method", () => {
    it("should get a second overload taking the interface itself", () => {
      expect(file("Runner")).toContain(
        "public static void run(String label, Events.Registration events) {",
      );
      expect(file("Runner")).toContain(
        "public static void run(String label, Events events) {",
      );
    });

    // Delegation, not duplication: there is no marshaling in the overload at all, so the
    // two can never disagree about how a listener id crosses.
    it("should delegate rather than repeat the call", () => {
      // Bounded to the one method: everything after it in the file has an `invokeExact`,
      // and the point of this assertion is that the overload itself has none.
      const overload = file("Runner")
        .split("public static void run(String label, Events events) {")[1]
        .split("\n  }")[0];

      expect(overload).toContain(
        "try (Events.Registration events$reg = Events.register(events)) {",
      );
      expect(overload).toContain("run(label, events$reg);");
      expect(overload).not.toContain("invokeExact");
    });

    // The case where the two halves of the tag pull apart: the *call* is over when the
    // method returns and the *operation* is not, so closing at the end of `_Start` would
    // unregister the listener while the work reporting through it was still running — and
    // the invocations would then be dropped in silence.
    it("should release an async registration when the future completes", () => {
      const overload = file("Runner").split(
        "runSlowly(String label, Events events) {",
      )[1];

      expect(overload).toContain(
        "Events.Registration events$reg = Events.register(events);",
      );
      expect(overload).toContain(
        "return runSlowly(label, events$reg).whenComplete((result$, error$) -> { events$reg.close(); });",
      );
      expect(overload).not.toContain("try (Events.Registration");
    });

    it("should give an untagged method no overload", () => {
      expect(file("Runner")).toContain(
        "public static long replay(Events.Registration events) {",
      );
      expect(file("Runner")).not.toContain(
        "public static long replay(Events events) {",
      );
    });
  });

  describe("the dispatch", () => {
    const dispatch = file("Ffi").split("private static void dispatch$(")[1];

    // Allocate, invoke, *then* read. The accessor is what writes the cells, so reading them
    // first would hand the listener whatever the arena happened to be zeroed to — and it
    // would compile and run.
    it("should invoke the accessor before reading any cell", () => {
      const blob = dispatch.split("case 1 -> {")[1].split("case ")[0];

      expect(blob.indexOf("arena.allocate")).toBeLessThan(
        blob.indexOf("Events_OnBlob_Args$MH.invokeExact"),
      );
      expect(blob.indexOf("Events_OnBlob_Args$MH.invokeExact")).toBeLessThan(
        blob.indexOf("name$.get("),
      );
    });

    // A callback argument crosses exactly as a return value does, so the drain thread owns
    // it and frees it with the freer that type would have got on the way out. Leaking here
    // leaks once per event.
    it("should release every argument that owns memory", () => {
      expect(dispatch).toContain("freeString(name$p);");
      expect(dispatch).toContain("freeBytes(payload$p);");
      expect(dispatch).toContain("freeFrame(frame$);");
      expect(dispatch).toContain("free$string(labels$p, labels$n);");
    });

    it("should read a length-carrying argument by its length", () => {
      expect(dispatch).toContain(
        "long payload$n = payload$len.get(C_SIZE_T, 0);",
      );
      expect(dispatch).toContain("payload = bytes(payload$p, payload$n);");
    });

    it("should read a struct out of the cell it was written into", () => {
      expect(dispatch).toContain(
        "MemorySegment frame$ = arena.allocate(Frame$LAYOUT);",
      );
      expect(dispatch).toContain("frame = Frame$read(frame$);");
    });

    // The accessor is what releases the library's slot, so skipping it for a closed
    // registration would leak one invocation per event in flight at close time.
    it("should collect the arguments whether or not the listener is still there", () => {
      const blob = dispatch.split("case 1 -> {")[1].split("case ")[0];

      expect(blob.indexOf("Events_OnBlob_Args$MH.invokeExact")).toBeLessThan(
        blob.indexOf("if (target != null)"),
      );
    });

    it("should still call the accessor for a method with no arguments", () => {
      const done = dispatch.split("case 4 -> {")[1].split("default ->")[0];

      expect(done).toContain("Events_OnDone_Args$MH.invokeExact(inv);");
      expect(done).toContain("((Events) target).onDone();");
    });
  });
});
