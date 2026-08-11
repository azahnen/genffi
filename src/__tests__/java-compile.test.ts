import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { File } from "../common/io.ts";
import { constsNs, enumsNs } from "../common/schema.ts";
import { generateJava } from "../java/index.ts";
import { generateJsonSchema } from "../json-schema/index.ts";
import { jacksonStubs } from "./jackson.fixtures.ts";

/**
 * Compiles the generated Java, and runs it. Two defects (#58, #59) shipped in
 * `examples/gen/` because nothing ever fed the output to a compiler — a trailing comma in
 * a record header, and a `@default` literal of the wrong type. Both read as correct.
 *
 * The run at the end is what a compile cannot check: that a `@default` actually reaches
 * the field.
 */
const pkg = "com.example.model";

/** `javac` from JAVA_HOME if set, otherwise from PATH — and only if it can emit records. */
const jdk = (() => {
  const home = process.env.JAVA_HOME;
  const javac = home ? join(home, "bin", "javac") : "javac";

  if (home && !existsSync(javac)) {
    return undefined;
  }

  try {
    // javac writes its version to stdout on 9+, stderr on 8
    const version = execFileSync(javac, ["-version"], {
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
    const major = Number(version.replace(/^javac /, "").split(".")[0]);

    // records are 16+, and the emitter has no fallback for older
    return major >= 17
      ? { javac, java: home ? join(home, "bin", "java") : "java", version }
      : undefined;
  } catch {
    return undefined;
  }
})();

const root = mkdtempSync(join(tmpdir(), "genffi-java-"));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const write = (dir: string, files: File[]) => {
  for (const { path, content } of files) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
};

type Case = {
  name: string;
  source: string;
  suffixNs?: string[];
  /** Left unset to exercise the default, `com.fasterxml.jackson`. */
  jacksonPkg?: string;
};

const cases: Case[] = [
  { name: "example", source: "examples/model.ts" },
  { name: "command", source: "examples/command-model.ts" },
  // The same model against a *shaded* Jackson, which is the only reason `jacksonPkg`
  // exists — and the shape that was hardcoded until #18. Compiling both is what says the
  // import is really taken from the configuration and not from either default.
  {
    name: "command-shaded",
    source: "examples/command-model.ts",
    jacksonPkg: "shadow.com.fasterxml.jackson",
  },
  // The model-only example, with the `classSuffixes` its own driver passes — so the
  // example is checked in the shape a consumer copying it would actually get.
  { name: "data", source: "examples/data-model.ts", suffixNs: ["Config"] },
  {
    name: "records",
    source: "src/java/__tests__/records.fixtures.ts",
    suffixNs: ["Config"],
  },
  // `any` / `unknown`, which reach `Object` — including inside `Optional`, `List` and
  // `Map`, where a record component of no type at all used to leave a header that read
  // `Object payload, meta,`. Only a compiler rejects that.
  { name: "any", source: "src/common/__tests__/any.fixtures.ts" },
  // Inheritance, where the base is an *interface* and the record is what implements it —
  // so every inherited property has to reappear as a component of exactly the type the
  // accessor was declared with, and a subtype that narrowed one to a `const` has to
  // satisfy it with the fixed accessor instead. A record that gets either wrong does not
  // compile, and reads perfectly well as a string.
  { name: "inherit", source: "src/common/__tests__/inherit.fixtures.ts" },
  // `@optional` in every position, which is now `Optional<Nested>`, `Optional<List<T>>`
  // and `Optional<Map<String, Object>>` as well as `Optional<String>` — nested generics a
  // record header, a constructor and an accessor all have to spell identically.
  { name: "optional", source: "src/common/__tests__/optional.fixtures.ts" },
];

/** Writes the target's Java plus the annotation stubs, and names every source file. */
const generate = ({ name, source, suffixNs = [], jacksonPkg }: Case) => {
  const dir = join(root, name);
  const schema = generateJsonSchema("schema", source);
  const files = generateJava(
    "java",
    schema.obj,
    pkg,
    schema.namespaces.filter((ns) => ns !== constsNs && ns !== enumsNs),
    suffixNs,
    undefined,
    undefined,
    jacksonPkg,
  ).files;

  const jackson = jacksonStubs(jacksonPkg ?? "com.fasterxml.jackson");

  write(dir, [...files, ...jackson]);

  return { dir, sources: [...files, ...jackson].map((file) => file.path) };
};

const run = (command: string, args: string[], cwd: string) => {
  try {
    execFileSync(command, args, { cwd, encoding: "utf8", stdio: "pipe" });
    return "";
  } catch (error) {
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };
    return `${stdout ?? ""}${stderr ?? ""}`.trim();
  }
};

const compile = (dir: string, sources: string[]) =>
  run(
    // English diagnostics whatever the machine's locale, so a CI failure is readable
    (jdk as { javac: string }).javac,
    ["-J-Duser.language=en", "-d", join(dir, "classes"), ...sources],
    dir,
  );

// See the note in go-build.test.ts: CI turns the skip into a failure, so that a broken
// toolchain step cannot leave this check silently green.
const required = process.env.GENFFI_REQUIRE_COMPILERS === "1";

it.runIf(required)("should find a JDK that can compile records", () => {
  expect(
    jdk,
    "GENFFI_REQUIRE_COMPILERS is set but no javac 17+ was found via JAVA_HOME or PATH",
  ).toBeDefined();
});

describe.skipIf(!jdk)(`javac (${jdk?.version})`, () => {
  it.each(cases)(
    "should compile the output of $source",
    (target) => {
      const { dir, sources } = generate(target);

      expect(compile(dir, sources)).toBe("");
    },
    120_000,
  );

  // Compiling proves the `@default` is *typeable*; only running proves it is applied.
  // `8080` and `8080d` differ by one character and only one of them compiles at all,
  // which is exactly the kind of fix worth checking end to end.
  it("should apply a @default of either type at construction", () => {
    const { dir, sources } = generate(
      cases.find((target) => target.name === "records") as Case,
    );
    const entryPoint = `${pkg.replaceAll(".", "/")}/Main.java`;

    write(dir, [{ path: entryPoint, content: main }]);

    expect(compile(dir, [...sources, entryPoint])).toBe("");
    expect(
      run(
        (jdk as { java: string }).java,
        ["-cp", "classes", `${pkg}.Main`],
        dir,
      ),
    ).toBe("");
  }, 120_000);
});

const main = `package ${pkg};

public class Main {
  public static void main(String[] args) {
    var store = new StoreConfig(
        "src", null, java.util.Optional.empty(), java.util.Optional.empty(),
        Identifiers.LogLevel.DEBUG);
    expect(store.enabled(), true, "boolean @default");
    expect(store.version(), Identifiers.Version, "reference into Consts");
    expect(store.secret(), null, "@hide");

    var daemon = new DaemonConfig(
        "host", null, 1, 2L, false, java.util.List.of(), java.util.Map.of(),
        store, java.util.List.of(store));
    expect(daemon.port(), 8080.0d, "numeric @default");

    expect(new Ping("now").kind(), "Ping", "const accessor");
  }

  private static void expect(Object actual, Object expected, String what) {
    if (actual == null ? expected != null : !actual.equals(expected)) {
      throw new AssertionError(what + ": " + actual + ", want " + expected);
    }
  }
}
`;
