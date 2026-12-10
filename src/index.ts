import { relative, resolve, sep } from "node:path";

import { analyzeSource } from "./common/api.js";
import { type Result, write, type WrittenFile } from "./common/io.js";
import { constsNs, enumsNs } from "./common/schema.js";
import {
  type Diagnostic,
  formatDiagnostics,
  validateApi,
  validateCfg,
  validateModel,
  validateTsDiagnostics,
} from "./common/validate.js";
import {
  generateCgoWrapper,
  generateGoApi,
  generateGoMod,
  generateGoModel,
  generateGoStubs,
  libraryName,
} from "./go/index.js";
import { generateJavaApi } from "./java/api.js";
import {
  type ClassGenerators,
  generateJava,
  type Hooks,
} from "./java/index.js";
import { generateNodeApi } from "./js/api.js";
import { generateJsValidators } from "./js/index.js";
import { generateJsonSchema, type SchemaResult } from "./json-schema/index.js";

export type { Definition, DefinitionOrBoolean } from "typescript-json-schema";
export type { Generator } from "./common/index.js";
export {
  type File,
  type Result,
  write,
  type WriteOptions,
  type WriteStatus,
  type WrittenFile,
} from "./common/io.js";
export { type Diagnostic, formatDiagnostics } from "./common/validate.js";
// `JAVA_RELEASE` alongside the generator: a build script driving `javac` needs the floor the
// emitted binding imposes, and the generated `package-info.java` is otherwise the only place
// that states it.
export { generateJavaApi, JAVA_RELEASE } from "./java/api.js";
export { generateNodeApi } from "./js/api.js";
export type {
  ClassGenerator,
  ClassGenerators,
  Hooks,
  OnClass,
  OnNamespace,
} from "./java/index.js";

export type GenCfg = {
  /**
   * Where this target's files go, resolved against `Cfg.outDir`. Defaults to the
   * target's own key — `schema`, `ts`, `java`, `go` — which is the layout every example
   * uses, so the common case needs no path at all. An absolute path ignores `outDir`.
   */
  path?: string;
  label?: string;
};

export type GenLangCfg = GenCfg & {
  pkg: string;
};

/**
 * The TypeScript validator target.
 *
 * `commandNs` / `commandBase` stood here and are gone. They named the one namespace and
 * base type that got a `validate<Ns>` dispatcher, which was a convention first and a
 * configuration second — and configuration for a question nobody should have had to
 * answer. A dispatcher is now emitted for **every** namespace whose `@interface` base
 * carries a `@discriminator`, so there is no name to align and nothing to set.
 *
 * The validators need the `schema` target (CFG009). With `api` set and no `schema`, the
 * target emits the binding alone.
 */
export type TsCfg = GenCfg & {
  api?: TsApiCfg;
};

/**
 * The `GenApi`-driven half of the TypeScript target: a koffi binding to the shared library
 * the CGo wrapper becomes, for Node. `api.ts`, `ffi.ts`, `runtime.ts` and, when the api has
 * listeners or async methods, `worker.ts`, written next to the validators.
 *
 * The generated code depends on `koffi`, an optional peer dependency of genffi.
 */
export type TsApiCfg = {
  /** Defaults to `go.cgo.lib`, then to the last segment of `go.module`. */
  lib?: string;
};

export type GoPkgCfg = {
  pkg?: string;
};

// `GoApiCfg` — `GoPkgCfg & { cgo?: boolean; cgoPkg?: string }` — stood here and is gone
// (#54/#57). `GoCfg.api` was always a plain `GoPkgCfg`, so the two extra fields were
// unreachable: setting them got no error and no effect. They read like an earlier design
// where `cgo` hung off `api`, and `CFG008` says it belongs under `go.cgo` instead.

export type GoCgoCfg = GoPkgCfg & {
  /**
   * The shared library's name, without the platform's `lib` prefix or extension — what a
   * foreign caller passes to `System.loadLibrary` or `dlopen`. Defaults to the last
   * segment of `module`, and is what the emitted `Makefile` builds.
   */
  lib?: string;
  /**
   * The factory function `InitLibrary` calls to obtain every `@singleton`, in the `cgo`
   * package — the one function a consumer has to write by hand. Defaults to `NewInit`, so
   * the generated line is `var init cInit = clib.NewInit()`.
   *
   * Configurable because the name is otherwise a bare assumption about the consumer's own
   * code (#18): a project with a `Bootstrap()` or `Provide()` convention had no way to say
   * so. Only the function name is yours — the `clib.` qualifier is the package genffi
   * emitted the wrapper next to, and the `cInit` interface is generated to match the api.
   */
  factory?: string;
  /**
   * Scaffold that factory — `<cgo.pkg>/init.go`, one getter per `@singleton`, wired to
   * `impl.New<Interface>()` when `go.impl` is configured and `panic`ing otherwise.
   *
   * **Written once**: every run after the first finds the file and leaves it alone,
   * however far it has diverged, which is what makes it editable at all. Delete it to get
   * the scaffold back.
   *
   * Off by default, and not because the file is optional — `InitLibrary` always calls it.
   * A project that already has its factory in that package under any other filename would
   * get a second declaration of the same function and stop compiling, and genffi does not
   * read the consumer's package to find out.
   */
  init?: boolean;
};

export type GoModCfg = {
  /**
   * The `go` directive. Defaults to the version genffi's own toolchain suites compile every
   * fixture under, which is the one the emitted Go is known to build with.
   */
  version?: string;
};

export type GoImplCfg = GoPkgCfg & {
  /**
   * Write the skeletons **once**, as `impl.go`, instead of rewriting `gen.go` on every run:
   * the same scaffold treatment as `go.cgo.init`, for the other file whose purpose is to be
   * filled in.
   *
   * The rewrite is not just a default, it does a job — a method added to `GenApi` shows up
   * in `gen.go` on the next run, which is what the banner means by "the list of what is
   * still missing". Freezing the file would throw that away silently, so the scaffolded form
   * pins each type to its interface with a `var _ api.X = (*X)(nil)` line: the missing method
   * then stops the *compiler*, by name, instead of appearing in a file you have to read.
   *
   * Off by default, and the migration is a `git mv gen.go impl.go` — `write()` only looks at
   * whether the file exists, so whatever you had filled in survives and is never touched
   * again. Without the rename, the frozen `impl.go` and the stale `gen.go` would declare the
   * same types twice and the package would not compile.
   */
  scaffold?: boolean;
};

export type GoModelCfg = GoPkgCfg & {
  /**
   * Namespace → filename prefix, e.g. `{ Command: "cmd-" }`. Lives here rather than on
   * `GoCfg` because the model emitter is the only thing that reads it — at the outer
   * level it was a required field that three of the four sub-targets ignored.
   */
  filePrefixes?: Record<string, string>;
};

export type GoCfg = GenCfg & {
  module: string;
  /**
   * Prepended to every sub-target's package, so `pkgPrefix: "example"` with
   * `model: { pkg: "model" }` emits into `example/model`. Omit it to generate straight
   * into the module root.
   *
   * Not named `pkg`: it is not a Go package, and while it was, it sat one line above
   * `model.pkg` — which is one — meaning two different things.
   */
  pkgPrefix?: string;
  /**
   * Write `go.mod` at the Go target's output directory — which is the module root, since
   * that is what `module` names — declaring `module` and a `go` directive and nothing else.
   * The emitted code imports this module and the standard library only.
   *
   * A **scaffold**, like `cgo.init` and `impl.scaffold`: written when absent and left alone
   * from then on, so a `go mod tidy` and every `require` you add survive. Enabled by the key
   * being present, as every Go sub-target is — `mod: {}` is enough.
   *
   * Only for a tree that is its **own** module. Generating into a directory inside an
   * existing module writes a *nested* one, which the parent module then excludes — genffi
   * does not look for a `go.mod` above the output directory, so that is yours to know.
   */
  mod?: GoModCfg;
  model?: GoModelCfg;
  api?: GoPkgCfg;
  impl?: GoImplCfg;
  cgo?: GoCgoCfg;
};

/**
 * The `GenApi`-driven half of the Java target: a `java.lang.foreign` binding to the
 * shared library the CGo wrapper becomes. Independent of the `GenModel` half, which is
 * emitted whenever `java.pkg` is set.
 *
 * Requires **Java 22 or later** on the consuming side — that is where FFM left preview.
 * The model records still compile on 17.
 */
export type JavaApiCfg = {
  /**
   * Defaults to `<java.pkg>.api`, kept apart so the two halves cannot collide (CFG010).
   * Required when there is no `java.pkg` to derive it from (CFG012).
   */
  pkg?: string;
  /** Defaults to `go.cgo.lib`, then to the last segment of `go.module`. */
  lib?: string;
};

export type JavaCfg = GenCfg & {
  /**
   * The package the `GenModel` records declare — and the switch that selects them. Set it
   * and the model half is emitted, exactly as it always was; leave it out and `java`
   * generates the `api` binding alone.
   *
   * It used to be required, which made `GenModel` required too: a definitions file
   * declaring only a `GenApi` reported MDL001 and got an `Identifiers.java` holding
   * nothing. Now that the Java target has a `GenApi` half of its own, that is a
   * configuration genffi can express.
   */
  pkg?: string;
  classSuffixes?: string[];
  additionalClasses?: ClassGenerators;
  hooks?: Hooks;
  api?: JavaApiCfg;
  /**
   * The package the Jackson annotations on a polymorphic base are imported from. Defaults
   * to `com.fasterxml.jackson`, i.e. `com.fasterxml.jackson.annotation.JsonSubTypes`.
   *
   * Set it to reach a **shaded** copy — `shadow.com.fasterxml.jackson`, `org.example.shaded
   * .com.fasterxml.jackson` — which is the only reason this exists: the emitter wrote one
   * project's shading prefix unconditionally, so everyone else got records that did not
   * compile (#18). Only read when a namespace has a `@discriminator` base; a model with no
   * polymorphism imports nothing.
   */
  jacksonPkg?: string;
};

export type Cfg = {
  source: string;
  /**
   * The root every target's `path` is resolved against. Defaults to `.`, so with nothing
   * set at all the targets land in `./schema`, `./ts`, `./java` and `./go`.
   *
   * Like `source`, it is resolved against `process.cwd()` — which is why the CLI rebases
   * both onto the config file's own directory before calling in, so that a config works
   * the same wherever it is invoked from.
   */
  outDir?: string;
  go?: GoCfg;
  java?: JavaCfg;
  ts?: TsCfg;
  schema?: GenCfg;
  verbose?: boolean;
  /**
   * Run every generator and compare against what is on disk, but write nothing. The
   * returned `files` still say which ones *would* have changed.
   */
  dryRun?: boolean;
  /**
   * Abort on the first stage that reports a problem with the input, instead of
   * generating from it anyway.
   *
   * Off by default, and off means exactly what genffi has always done: the input is
   * still checked and the diagnostics are still returned, but nothing is thrown and
   * nothing is printed. That way a new rule can never break an existing build — you
   * opt in when you are ready to act on what it finds. See docs/guide/validation.md.
   */
  strict?: boolean;
};

/**
 * What a config module exports — a `Cfg` whose `source` the CLI can supply.
 *
 * The one difference is deliberate. `generate()` cannot run without a `source`, so `Cfg`
 * requires it. A config *file* can leave it out and mean "this file", which is what
 * single-file mode is: the definitions file exports its own config and would otherwise
 * have to name itself. `resolveCfg()` turns one into the other.
 */
export type Config = Omit<Cfg, "source"> & { source?: string };

export type GeneratedFile = WrittenFile & {
  /** The target that produced it — `schema`, `ts`, `java`, `java.api`, `go.model`, … */
  target: string;
};

export type GenerateResult = {
  /** Everything wrong with the input, whether or not `strict` acted on it. */
  diagnostics: Diagnostic[];
  /**
   * Every file the configured targets produced, in generation order, each marked
   * `written` or `unchanged`. Empty when a stage returned early.
   *
   * `write()` has always computed this — it compares before writing so an unchanged file
   * keeps its mtime — and every caller used to throw the answer away, leaving a driver
   * no way to report what a run did.
   */
  files: GeneratedFile[];
};

/**
 * A target's output directory: its own `path` if it set one, otherwise its key, resolved
 * against `outDir`. `resolve` rather than `join` so that an absolute `path` overrides
 * `outDir` instead of being appended to it.
 */
const basePathOf = (
  cfg: Cfg,
  target: GenCfg | undefined,
  fallback: string,
): string => resolve(cfg.outDir ?? ".", target?.path ?? fallback);

/**
 * Where the emitted `validate.ts` has to look for `schema.json`. The two targets write
 * to independent directories, and the validator used to hard-code `./schema.json` — its
 * own directory, which is where the schema lands in none of the examples (#52). Only
 * `generate()` sees both paths, so only it can resolve them against each other. Posix
 * separators: this is a module specifier, not a filesystem path.
 *
 * The `schemaBase === undefined` arm is a **guard, not a case** (#72). A `ts` target
 * without a `schema` target is CFG009, and `stage()` returns on that unconditionally —
 * with or without `strict` — before any generator runs, so `generate()` never calls this
 * without a schema path. It returns the same `./schema.json` that
 * `generateJsValidators` defaults to, which keeps the fallback consistent for a caller
 * driving the generator directly; that default *is* reachable and is a different question.
 */
/** `to` as a module specifier relative to the directory `from`: posix, and always explicit. */
const specifier = (from: string, to: string): string => {
  const rel = relative(from, to).split(sep).join("/");

  return rel.startsWith(".") ? rel : `./${rel}`;
};

const schemaImportFrom = (tsBase: string, schemaBase?: string): string => {
  if (schemaBase === undefined) {
    return "./schema.json";
  }

  const rel = relative(tsBase, schemaBase).split(sep).join("/");
  const dir = rel === "" ? "." : rel.startsWith(".") ? rel : `./${rel}`;

  return `${dir}/schema.json`;
};

export const generate = (cfg: Cfg): GenerateResult => {
  const {
    source,
    verbose,
    dryRun,
    schema: schemaCfg,
    java,
    go,
    ts,
    strict,
  } = cfg;
  const diagnostics: Diagnostic[] = [];
  const files: GeneratedFile[] = [];

  const emit = (result: Result, basePath: string, target: string) => {
    for (const file of write(result, basePath, { verbose, dryRun })) {
      files.push({ ...file, target });
    }
  };

  // Staged, because each stage's rules assume the previous one held: there is no point
  // reporting an empty `GenApi` when the path does not exist, or an unknown type when
  // the file does not typecheck. Within a stage everything is collected, so a config
  // with four problems reports all four.
  const stage = (found: Diagnostic[], what: string) => {
    diagnostics.push(...found);

    if (strict && found.length > 0) {
      throw new Error(
        `genffi: ${found.length} problem${found.length === 1 ? "" : "s"} with the ${what}\n\n${formatDiagnostics(found)}\n`,
      );
    }

    return found.length > 0;
  };

  if (stage(validateCfg(cfg), "configuration")) {
    return { diagnostics, files };
  }

  // Before the schema pass, not after. `typescript-json-schema` builds its generator
  // with `ignoreErrors` off, so a source that does not typecheck makes it return null
  // and genffi threw `Failed to create schema generator` — no code, no file, no line —
  // before this gate could say which type was unresolved. The stage order *is* the
  // diagnostic: run the compiler's own errors first, and the opaque throw is
  // unreachable.
  const { api, diagnostics: tsDiagnostics } = analyzeSource(source);

  if (stage(validateTsDiagnostics(tsDiagnostics), source)) {
    return { diagnostics, files };
  }

  const schema: SchemaResult = generateJsonSchema(
    schemaCfg?.label || "JSON Schema",
    source,
  );

  stage(
    [...validateApi(api, cfg, schema.obj), ...validateModel(schema, cfg)],
    source,
  );

  if (schemaCfg) {
    emit(schema, basePathOf(cfg, schemaCfg, "schema"), "schema");
  }

  //TODO: do we need dedicated namespaces for consts and enums?
  const dataNs = Array.from(schema.namespaces).filter(
    (ns) => ns !== constsNs && ns !== enumsNs,
  );
  //console.log("Data namespaces:", dataNs);

  // One answer for both bindings, so the Java and the Node side cannot load different files.
  const libraryOf = (own?: string): string =>
    own || go?.cgo?.lib || (go?.module ? libraryName(go.module) : "genffi");

  if (ts) {
    const tsBase = basePathOf(cfg, ts, "ts");

    // Without `schema` the validators have nothing to import, and a `ts` asking for no
    // binding either is CFG009 — so reaching here without one means the binding alone.
    if (schemaCfg || !ts.api) {
      const code: Result = generateJsValidators(
        schema.obj,
        ts.label || "Typescript code",
        undefined,
        schemaImportFrom(
          tsBase,
          schemaCfg && basePathOf(cfg, schemaCfg, "schema"),
        ),
      );

      emit(code, tsBase, "ts");
    }

    if (ts.api) {
      const binding: Result = generateNodeApi(
        ts.label || "Node API",
        api,
        libraryOf(ts.api.lib),
        // The definitions file is valid TypeScript, so the binding names its model types by
        // importing them — type-only, so the file is never loaded at run time.
        specifier(tsBase, resolve(source)),
        schema.obj.definitions,
      );

      emit(binding, tsBase, "ts.api");
    }
  }

  if (java) {
    const javaBase = basePathOf(cfg, java, "java");

    // The model half is selected by `java.pkg`, not by the `java` key alone. Emitting it
    // unconditionally made `GenModel` a requirement of the Java target as a whole: a
    // definitions file with only a `GenApi` still got an `Identifiers.java` holding no
    // consts and no enums, and MDL001 on top of it. `java.api` is now reachable on its
    // own, which is the whole point of it coming from the other extraction pass.
    if (java.pkg) {
      const code: Result = generateJava(
        java.label || "Java code",
        schema.obj,
        java.pkg,
        dataNs,
        java.classSuffixes || [],
        java.additionalClasses || [],
        java.hooks,
        java.jacksonPkg,
      );

      emit(code, javaBase, "java");
    }

    if (java.api) {
      const binding: Result = generateJavaApi(
        java.label || "Java API",
        api,
        // `<java.pkg>.api` only when there is a `java.pkg` to derive it from. The bare
        // `api` is a **guard, not a case**: `java.api` with neither package set is
        // CFG012, and a configuration diagnostic returns from `generate()` before any
        // generator runs, with or without `strict`. It stays for a caller driving
        // `generateJavaApi` through some other path, where a single-segment package at
        // least compiles.
        java.api.pkg || (java.pkg ? `${java.pkg}.api` : "api"),
        libraryOf(java.api.lib),
        // The model half as the binding needs to see it. `java.pkg` is what selects it,
        // and CFG013 reports a `GenApi` naming a model type without one — so an api that
        // needs the records is either given them or has already said why it was not.
        java.pkg
          ? { pkg: java.pkg, classSuffixes: java.classSuffixes || [] }
          : undefined,
        java.jacksonPkg,
      );

      emit(binding, javaBase, "java.api");
    }
  }

  if (go) {
    const goBase = basePathOf(cfg, go, "go");
    const goPkgPrefix = go.pkgPrefix ? `${go.pkgPrefix}/` : "";

    // Ahead of the packages, and outside the `go.api` branch the wrapper and stubs sit in:
    // the module is what every one of them is written *into*, a model-only tree included.
    if (go.mod) {
      emit(
        generateGoMod(go.label || "Go module", go.module, go.mod.version),
        goBase,
        "go.mod",
      );
    }

    // Resolved once, ahead of the sub-targets: the api, the wrapper and the stubs each
    // import the model package when a signature names a `GenModel` type, and each of them
    // deriving the path itself is three chances to derive it differently. `undefined`
    // without a `go.model` target, which is CFG013 for an api that needs one — so what
    // reaches an emitter here is either a package that exists or a run that already
    // reported why it does not.
    const pkgModel = go.model
      ? `${goPkgPrefix}${go.model.pkg || "model"}`
      : undefined;

    if (go.model) {
      const code: Result = generateGoModel(
        go.label || "Go model",
        schema.obj,
        pkgModel as string,
        dataNs,
        go.model.filePrefixes ?? {},
      );

      emit(code, goBase, "go.model");
    }

    if (go.api) {
      const code: Result = generateGoApi(
        go.label || "Go API",
        api,
        `${goPkgPrefix}${go.api.pkg || "api"}`,
        [],
        {},
        pkgModel ? { module: go.module, pkg: pkgModel } : undefined,
      );

      emit(code, goBase, "go.api");

      if (go.cgo) {
        const code: Result = generateCgoWrapper(
          go.label || "Go CGO wrapper",
          api,
          `${goPkgPrefix}${go.cgo.pkg || "internal/clib"}`,
          `${goPkgPrefix}${go.api?.pkg || "api"}`,
          go.module,
          [],
          {},
          go.cgo.lib,
          go.cgo.factory,
          // The scaffolded getters can only name a constructor genffi knows exists, which
          // is the `impl` target's `New<Interface>()` and nothing else. Without that
          // target they `panic` instead, and the file is still worth writing: the shape,
          // the imports and the factory signature are the part that is easy to get wrong.
          go.cgo.init
            ? { pkgImpl: go.impl && `${goPkgPrefix}${go.impl.pkg || "impl"}` }
            : undefined,
          pkgModel,
        );

        emit(code, goBase, "go.cgo");
      }

      if (go.impl) {
        const code: Result = generateGoStubs(
          go.label || "Go implementation stubs",
          api,
          `${goPkgPrefix}${go.impl.pkg || "impl"}`,
          `${goPkgPrefix}${go.api?.pkg || "api"}`,
          go.module,
          [],
          {},
          go.impl.scaffold,
          pkgModel,
        );

        emit(code, goBase, "go.impl");
      }
    }
  }

  return { diagnostics, files };
};
