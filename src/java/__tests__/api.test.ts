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

  // The point of emitting it at all: the three commands used to live in `docs/java-binding.md`
  // with placeholders, and in `ffm-build.test.ts` with real values. A consumer substituted the
  // library name, the package and the release by hand. Here they are already substituted — so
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
    // and the blocking half is what gets handed to the pool
    expect(start).toContain(
      "java.util.concurrent.CompletableFuture.supplyAsync(() -> await$resolve(future$), Ffi.ASYNC)",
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

  it("should use runAsync for an async void method", () => {
    expect(file("Store")).toContain(
      "public java.util.concurrent.CompletableFuture<Void> flush() {",
    );
    expect(file("Store")).toContain("runAsync(() -> await$flush(future$)");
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

  // Daemon, so an operation nobody awaits cannot keep the JVM alive. Not virtual threads:
  // a blocking downcall pins its carrier, so they would cost a thread anyway.
  it("should declare the await pool once, as daemon threads", () => {
    expect(file("Ffi")).toContain(
      "static final java.util.concurrent.ExecutorService ASYNC =",
    );
    expect(file("Ffi")).toContain("t.setDaemon(true);");
    expect(file("Ffi")).not.toContain("newVirtualThreadPerTaskExecutor");
  });

  it("should not declare the pool for a synchronous binding", () => {
    expect(file("Ffi")).toContain("ASYNC");
    expect(
      files.length > 0 &&
        generateJavaApi(
          "sync",
          generateApi("examples/fold-model.ts"),
          pkg,
          "demo",
        ).files.find((f) => f.path.endsWith("/Ffi.java"))?.content,
    ).not.toContain("ExecutorService ASYNC");
  });
});
