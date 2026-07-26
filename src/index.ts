import { relative, sep } from "node:path";

import { analyzeSource } from "./common/api.js";
import { type Result, write } from "./common/io.js";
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
export { type File, type Result, write } from "./common/io.js";
export type { Diagnostic } from "./common/validate.js";
export { generateJavaApi } from "./java/api.js";
export type {
  ClassGenerator,
  ClassGenerators,
  Hooks,
  OnClass,
  OnNamespace,
} from "./java/index.js";

export type GenCfg = {
  basePath: string;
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

export type GoCfg = GenLangCfg & {
  module: string;
  filePrefixes: Record<string, string>;
  model?: GoPkgCfg;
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
  go?: GoCfg;
  java?: JavaCfg;
  ts?: GenCfg;
  schema?: GenCfg;
  verbose?: boolean;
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

export type GenerateResult = {
  /** Everything wrong with the input, whether or not `strict` acted on it. */
  diagnostics: Diagnostic[];
};

/**
 * Where the emitted `validate.ts` has to look for `schema.json`. The two targets write
 * to independent `basePath`s, and the validator used to hard-code `./schema.json` — its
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
  const { source, verbose, schema: schemaCfg, java, go, ts, strict } = cfg;
  const diagnostics: Diagnostic[] = [];

  // Staged, because each stage's rules assume the previous one held: there is no point
  // reporting an empty `GenApi` when the path does not exist, or an unknown type when
  // the file does not typecheck. Within a stage everything is collected, so a config
  // with four missing `basePath`s reports all four.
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
    return { diagnostics };
  }

  // Before the schema pass, not after. `typescript-json-schema` builds its generator
  // with `ignoreErrors` off, so a source that does not typecheck makes it return null
  // and genffi threw `Failed to create schema generator` — no code, no file, no line —
  // before this gate could say which type was unresolved. The stage order *is* the
  // diagnostic: run the compiler's own errors first, and the opaque throw is
  // unreachable.
  const { api, diagnostics: tsDiagnostics } = analyzeSource(source);

  if (stage(validateTsDiagnostics(tsDiagnostics), source)) {
    return { diagnostics };
  }

  const schema: SchemaResult = generateJsonSchema(
    schemaCfg?.label || "JSON Schema",
    source,
  );

  stage([...validateApi(api, cfg), ...validateModel(schema, cfg)], source);

  if (schemaCfg) {
    write(schema, schemaCfg.basePath, verbose);
  }

  //TODO: do we need dedicated namespaces for consts and enums?
  const dataNs = Array.from(schema.namespaces).filter(
    (ns) => ns !== constsNs && ns !== enumsNs,
  );
  //console.log("Data namespaces:", dataNs);

  if (ts) {
    const code: Result = generateJsValidators(
      schema.obj,
      ts.label || "Typescript code",
      undefined,
      schemaImportFrom(ts.basePath, schemaCfg?.basePath),
    );

    write(code, ts.basePath, verbose);
  }

  if (java) {
    const code: Result = generateJava(
      java.label || "Java code",
      schema.obj,
      java.pkg,
      dataNs,
      java.classSuffixes || [],
      java.additionalClasses || [],
      java.hooks,
    );

    write(code, java.basePath, verbose);

    if (java.api) {
      const binding: Result = generateJavaApi(
        java.label || "Java API",
        api,
        java.api.pkg || `${java.pkg}.api`,
        java.api.lib ||
          go?.cgo?.lib ||
          (go?.module ? libraryName(go.module) : "genffi"),
      );

      write(binding, java.basePath, verbose);
    }
  }

  if (go) {
    const goPkgPrefix = go.pkg ? `${go.pkg}/` : "";

    if (go.model) {
      const code: Result = generateGoModel(
        go.label || "Go model",
        schema.obj,
        `${goPkgPrefix}${go.model.pkg || "model"}`,
        dataNs,
        go.filePrefixes,
      );

      write(code, go.basePath, verbose);
    }

    if (go.api) {
      const code: Result = generateGoApi(
        go.label || "Go API",
        api,
        `${goPkgPrefix}${go.api.pkg || "api"}`,
        [],
        {},
      );

      write(code, go.basePath, verbose);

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

        write(code, go.basePath, verbose);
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

        write(code, go.basePath, verbose);
      }
    }
  }

  return { diagnostics };
};
