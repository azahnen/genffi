import { describe, expect, it } from "vitest";
import { generateApi } from "../../common/api.ts";
import { generateJavaApi } from "../api.ts";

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
      "com/example/api/Kind.java",
      "com/example/api/Point.java",
      "com/example/api/Registry.java",
      "com/example/api/Session.java",
      "com/example/api/View.java",
    ]);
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
