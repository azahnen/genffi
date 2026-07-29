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
import { generateApi } from "../common/api.ts";
import type { File } from "../common/io.ts";
import { constsNs, enumsNs } from "../common/schema.ts";
import { generateJavaApi, JAVA_RELEASE } from "../java/api.ts";
import { generateJava } from "../java/index.ts";
import { generateJsonSchema } from "../json-schema/index.ts";
import { jacksonStubs } from "./jackson.fixtures.ts";

/**
 * Compiles the `GenApi`-driven Java binding for every definitions file in the repository.
 *
 * Separate from `java-compile.test.ts` because the two halves of the Java target have
 * different floors: the model records are Java 17, and `java.lang.foreign` did not leave
 * preview until 22. Nothing here runs — that is `ffm-build.test.ts`, which needs Go too.
 */
// From the emitter, not restated here: `JAVA_RELEASE` is the floor `java.lang.foreign`
// imposes on the generated binding, and it is what `package-info.java` tells consumers to
// compile with. A test carrying its own copy could pass while the two disagreed.
const RELEASE = JAVA_RELEASE;

const jdk = (() => {
  const home = process.env.JAVA_HOME;
  const javac = home ? join(home, "bin", "javac") : "javac";

  if (home && !existsSync(javac)) {
    return undefined;
  }

  try {
    const version = execFileSync(javac, ["-version"], {
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
    const major = Number(version.replace(/^javac /, "").split(".")[0]);

    return major >= RELEASE
      ? { javac, java: home ? join(home, "bin", "java") : "java", version }
      : undefined;
  } catch {
    return undefined;
  }
})();

const root = mkdtempSync(join(tmpdir(), "genffi-ffm-"));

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

/**
 * The sources whose binding needs more than itself to compile: `GenModel` types in the
 * signatures mean the records, and the records mean Jackson. Named so the two places that
 * have to know — the case list and the extra-files hook — cannot drift apart.
 */
const MODEL_TYPES = [
  "src/go/__tests__/model-type.fixtures.ts",
  "examples/command-model.ts",
];

const MODEL_PKG = "com.example.model";

/** The records the binding's signatures name, plus the Jackson they and it need. */
const modelFiles = (source: string, pkg: string): File[] => {
  const schema = generateJsonSchema("schema", source);

  return [
    ...generateJava(
      "model",
      schema.obj,
      pkg,
      schema.namespaces.filter((ns) => ns !== constsNs && ns !== enumsNs),
      [],
      [],
    ).files,
    ...jacksonStubs("com.fasterxml.jackson"),
  ];
};

const sources = [
  "examples/model.ts",
  "examples/fold-model.ts",
  "examples/command-model.ts",
  "src/__tests__/ffm.fixtures.ts",
  "src/go/__tests__/arrays.fixtures.ts",
  "src/go/__tests__/nested.fixtures.ts",
  "src/go/__tests__/int.fixtures.ts",
  "src/go/__tests__/fold.fixtures.ts",
  // Async, whose public methods return `CompletableFuture<T>` and whose awaiters are
  // generated as separate private methods — several ways for the emitted Java not to
  // compile that no snapshot would catch.
  "src/common/__tests__/async.fixtures.ts",
  // `@listener`, whose binding is the one that generates a whole *runtime* rather than
  // wrappers: an interface with a nested `AutoCloseable` token, a registry, a drain thread
  // and a `switch` over method ordinals whose every arm allocates cells, invokes an
  // accessor and reads them back. The reads are typed by `lang.carrier`, and `invokeExact`
  // matches on static types — so a carrier that is off by one compiles here and throws at
  // runtime, which is why `ffm-build` runs it too.
  "src/go/__tests__/callback.fixtures.ts",
  // `GenModel` types in the signatures, which is the case where the binding is not
  // self-contained: it names classes the *other* half emitted and marshals them with
  // Jackson, so the model records and the annotation stubs have to compile alongside it.
  MODEL_TYPES[0],
];

const required = process.env.GENFFI_REQUIRE_COMPILERS === "1";

it.runIf(required)(`should find a JDK ${RELEASE}+`, () => {
  expect(
    jdk,
    `GENFFI_REQUIRE_COMPILERS is set but no javac ${RELEASE}+ was found via JAVA_HOME or PATH`,
  ).toBeDefined();
});

describe.skipIf(!jdk)(`javac --release ${RELEASE} (${jdk?.version})`, () => {
  it.each(sources)(
    "should compile the binding for %s",
    (source) => {
      const dir = join(root, source.replaceAll(/[^a-z0-9]/gi, "_"));
      const model = MODEL_TYPES.includes(source)
        ? { pkg: MODEL_PKG, classSuffixes: [] }
        : undefined;
      const files = [
        ...generateJavaApi(
          "java",
          generateApi(source),
          "com.example.api",
          "x",
          model,
        ).files,
        ...(model ? modelFiles(source, model.pkg) : []),
      ];

      write(dir, files);

      let output = "";

      try {
        execFileSync(
          (jdk as { javac: string }).javac,
          [
            "-J-Duser.language=en",
            "--release",
            String(RELEASE),
            "-Xlint:all",
            "-d",
            join(dir, "classes"),
            ...files.map((f) => f.path),
          ],
          { cwd: dir, encoding: "utf8", stdio: "pipe" },
        );
      } catch (error) {
        const { stdout, stderr } = error as {
          stdout?: string;
          stderr?: string;
        };
        output = `${stdout ?? ""}${stderr ?? ""}`.trim();
      }

      expect(output).toBe("");
    },
    120_000,
  );
});
