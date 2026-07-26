import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as ts from "typescript";

import type { Cfg, Config } from "./index.js";

/**
 * Looked for in the working directory, in order, when no config is named. `.ts` comes
 * first because that is the form the docs lead with: the config shares its types with
 * `generate()`, and `java.hooks` / `java.additionalClasses` are functions, so a JSON or
 * YAML config could only ever express a subset of what the object supports.
 */
export const configFileNames = [
  "genffi.config.ts",
  "genffi.config.mts",
  "genffi.config.js",
  "genffi.config.mjs",
];

export const findConfig = (cwd: string = process.cwd()): string | undefined =>
  configFileNames.map((name) => resolve(cwd, name)).find((p) => existsSync(p));

let hooked = false;

/**
 * Teaches `import()` to read TypeScript.
 *
 * Node's own type stripping is not enough, and this is not a version problem that will
 * age out: strip-only mode rejects `namespace` and `enum` outright, and both are
 * everywhere in a genffi definitions file — `namespace GenApi` is the whole point of
 * one. Node 22 through 25 could have transformed them behind
 * `--experimental-transform-types`, but Node 26 removed that flag, so the ceiling is
 * permanent rather than temporary.
 *
 * `registerHooks` runs the hook synchronously and in-process, so the config keeps its
 * own directory for module resolution — a relative import next to it resolves the way it
 * reads, which is the part a transpile-to-a-temp-file approach gets wrong.
 */
const registerTypeScript = () => {
  if (hooked) {
    return;
  }
  hooked = true;

  registerHooks({
    load(url, context, nextLoad) {
      if (!url.startsWith("file:") || !/\.m?ts$/.test(url)) {
        return nextLoad(url, context);
      }

      const fileName = fileURLToPath(url);
      const { outputText } = ts.transpileModule(
        readFileSync(fileName, "utf8"),
        {
          fileName,
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
          },
        },
      );

      return { format: "module", shortCircuit: true, source: outputText };
    },
  });
};

/**
 * The config a module exports. `default` is the documented form; a named `config` export
 * is accepted too, because in single-file mode the export sits among the declarations
 * rather than being the file's whole purpose, and `export const config` reads better
 * there than `export default`.
 */
const configFrom = (module: Record<string, unknown>): unknown =>
  module.default ?? module.config;

export const loadConfig = async (configPath: string): Promise<Config> => {
  registerTypeScript();

  const module = (await import(pathToFileURL(configPath).href)) as Record<
    string,
    unknown
  >;

  const exported = configFrom(module);

  if (typeof exported === "function") {
    return (await exported()) as Config;
  }

  if (!exported || typeof exported !== "object") {
    throw new Error(
      `genffi: ${configPath} exports no configuration — add \`export default { … }\` (or \`export const config = { … }\`) returning the object \`generate()\` takes.`,
    );
  }

  return exported as Config;
};

export type Overrides = Partial<
  Pick<Cfg, "source" | "outDir" | "verbose" | "strict" | "dryRun">
>;

/**
 * Turns what the config file said into what `generate()` needs.
 *
 * The interesting part is that paths from two sources are resolved against two
 * different directories, because the two were typed in different places:
 *
 *  - A path **in the config** is relative to the config's own directory. `generate()`
 *    resolves against the working directory, which is right for a library call in a
 *    build script and wrong for a CLI — `genffi sub/genffi.config.ts` would otherwise
 *    write somewhere else than running the same config from `sub/`. Every target's
 *    `path` hangs off `outDir`, so rebasing that one value rebases all of them.
 *  - A path **on the command line** is relative to the working directory, because that
 *    is where it was typed and what the shell completed it against.
 *
 * `source` also defaults to the config module itself, which is what makes single-file
 * mode work: a definitions file that exports its own config would otherwise have to name
 * itself, and naming yourself is exactly the line nobody should have to write.
 */
export const resolveCfg = (
  cfg: Config,
  configPath: string,
  overrides: Overrides = {},
  cwd: string = process.cwd(),
): Cfg => {
  const base = dirname(configPath);

  const source = overrides.source
    ? resolve(cwd, overrides.source)
    : cfg.source
      ? resolve(base, cfg.source)
      : configPath;

  return {
    ...cfg,
    source,
    outDir: overrides.outDir
      ? resolve(cwd, overrides.outDir)
      : resolve(base, cfg.outDir ?? "."),
    // A flag that was not passed is `undefined`, so the config keeps its say; `--no-strict`
    // is `false` and has to win over a config that set it. `strict` then defaults *on*,
    // unlike the library, where off is what keeps a new rule from breaking an old build.
    // The CLI has no such history to protect.
    verbose: overrides.verbose ?? cfg.verbose ?? false,
    strict: overrides.strict ?? cfg.strict ?? true,
    dryRun: overrides.dryRun ?? cfg.dryRun ?? false,
  };
};
