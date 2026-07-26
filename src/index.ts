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
export { generateJavaApi } from "./java/api.js";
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

export type GoPkgCfg = {
  pkg?: string;
};

export type GoApiCfg = GoPkgCfg & {
  cgo?: boolean;
  cgoPkg?: string;
};

export type GoCgoCfg = GoPkgCfg & {
  /**
   * The shared library's name, without the platform's `lib` prefix or extension — what a
   * foreign caller passes to `System.loadLibrary` or `dlopen`. Defaults to the last
   * segment of `module`, and is what the emitted `Makefile` builds.
   */
  lib?: string;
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
  model?: GoModelCfg;
  api?: GoPkgCfg;
  impl?: GoPkgCfg;
  cgo?: GoCgoCfg;
};

/**
 * The `GenApi`-driven half of the Java target: a `java.lang.foreign` binding to the
 * shared library the CGo wrapper becomes. Independent of the `GenModel` half above, which
 * is emitted whenever `java` is set at all.
 *
 * Requires **Java 22 or later** on the consuming side — that is where FFM left preview.
 * The model records still compile on 17.
 */
export type JavaApiCfg = {
  /** Defaults to `<java.pkg>.api`, kept apart so the two halves cannot collide (CFG010). */
  pkg?: string;
  /** Defaults to `go.cgo.lib`, then to the last segment of `go.module`. */
  lib?: string;
};

export type JavaCfg = GenLangCfg & {
  classSuffixes?: string[];
  additionalClasses?: ClassGenerators;
  hooks?: Hooks;
  api?: JavaApiCfg;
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
  ts?: GenCfg;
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
   * opt in when you are ready to act on what it finds. See docs/validation.md.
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
 */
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

  stage([...validateApi(api, cfg), ...validateModel(schema, cfg)], source);

  if (schemaCfg) {
    emit(schema, basePathOf(cfg, schemaCfg, "schema"), "schema");
  }

  //TODO: do we need dedicated namespaces for consts and enums?
  const dataNs = Array.from(schema.namespaces).filter(
    (ns) => ns !== constsNs && ns !== enumsNs,
  );
  //console.log("Data namespaces:", dataNs);

  if (ts) {
    const tsBase = basePathOf(cfg, ts, "ts");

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

  if (java) {
    const javaBase = basePathOf(cfg, java, "java");

    const code: Result = generateJava(
      java.label || "Java code",
      schema.obj,
      java.pkg,
      dataNs,
      java.classSuffixes || [],
      java.additionalClasses || [],
      java.hooks,
    );

    emit(code, javaBase, "java");

    if (java.api) {
      const binding: Result = generateJavaApi(
        java.label || "Java API",
        api,
        java.api.pkg || `${java.pkg}.api`,
        java.api.lib ||
          go?.cgo?.lib ||
          (go?.module ? libraryName(go.module) : "genffi"),
      );

      emit(binding, javaBase, "java.api");
    }
  }

  if (go) {
    const goBase = basePathOf(cfg, go, "go");
    const goPkgPrefix = go.pkgPrefix ? `${go.pkgPrefix}/` : "";

    if (go.model) {
      const code: Result = generateGoModel(
        go.label || "Go model",
        schema.obj,
        `${goPkgPrefix}${go.model.pkg || "model"}`,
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
        );

        emit(code, goBase, "go.impl");
      }
    }
  }

  return { diagnostics, files };
};
