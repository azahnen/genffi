#!/usr/bin/env node
import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";

import { formatDiagnostics } from "./common/validate.js";
import {
  configFileNames,
  findConfig,
  loadConfig,
  type Overrides,
  resolveCfg,
} from "./config.js";
import { generate } from "./index.js";

const out = (message: string) => {
  // The CLI's whole output is stdout and stderr, so the rule that keeps stray debug
  // prints out of the library does not apply to this file.
  // oxlint-disable-next-line no-console
  console.log(message);
};

const err = (message: string) => {
  // oxlint-disable-next-line no-console
  console.error(message);
};

const argv = await yargs(hideBin(process.argv))
  .scriptName("genffi")
  // yargs localizes its own headings from the environment, which would otherwise put
  // German section titles above English descriptions on this machine.
  .locale("en")
  .usage(
    "$0 [config]\n\nGenerate FFI bindings and model code from a TypeScript definitions file.\n\n" +
      `[config] is the config module to run, and may also be given as --config. It defaults to the first of ${configFileNames.join(", ")} found in the working directory.`,
  )
  .option("config", {
    alias: "c",
    type: "string",
    describe: "Config module to run (same as the positional)",
  })
  .option("source", {
    alias: "s",
    type: "string",
    describe:
      "The .ts file declaring GenApi / GenModel, overriding the config. Defaults to the config module itself.",
  })
  .option("out-dir", {
    alias: "o",
    type: "string",
    describe:
      "Root directory every target is written under, overriding the config",
  })
  .option("verbose", {
    alias: "v",
    type: "boolean",
    describe: "Print a per-file UPDATED / NO CHANGES line under each target",
  })
  .option("strict", {
    type: "boolean",
    describe:
      "Abort on the first problem with the input instead of generating from it. On by default; --no-strict to disable.",
  })
  .option("dry-run", {
    alias: "d",
    type: "boolean",
    describe: "Report what would change without writing anything",
  })
  .example("$0", "generate from ./genffi.config.ts")
  .example(
    "$0 defs.ts",
    "generate from a definitions file that exports its own config",
  )
  .example("$0 --dry-run -v", "show what a run would change")
  .strictOptions()
  .help()
  .alias("help", "h")
  .version()
  .wrap(Math.min(100, process.stdout.columns ?? 100))
  .parseAsync();

// The positional and `--config` are the same argument, so yargs collapses them onto one
// key: whichever form was used lands in `argv.config`.
const named = argv.config ?? (argv._[0] as string | undefined);
const configPath = named ? resolve(named) : findConfig();

if (!configPath) {
  err(
    `genffi: no config found — looked for ${configFileNames.join(", ")} in ${process.cwd()}.\n` +
      `Name one with \`genffi <path>\`, or point it at a definitions file that exports its own config.`,
  );
  process.exit(2);
}

if (!existsSync(configPath)) {
  err(`genffi: config not found: ${configPath}`);
  process.exit(2);
}

const overrides: Overrides = {
  ...(argv.source === undefined ? {} : { source: argv.source }),
  ...(argv.outDir === undefined ? {} : { outDir: argv.outDir }),
  ...(argv.verbose === undefined ? {} : { verbose: argv.verbose }),
  ...(argv.strict === undefined ? {} : { strict: argv.strict }),
  ...(argv.dryRun === undefined ? {} : { dryRun: argv.dryRun }),
};

const show = (path: string) => relative(process.cwd(), path) || ".";

let cfg;

try {
  cfg = resolveCfg(await loadConfig(configPath), configPath, overrides);
} catch (error) {
  err(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

try {
  const { diagnostics, files } = generate(cfg);

  // Only reachable with `--no-strict`: strict threw. The diagnostics are still real, so
  // they go to stderr — but the exit code stays 0, because opting out of strict is
  // opting out of them being fatal, and a build that asked for that should not fail.
  if (diagnostics.length > 0) {
    err(
      `genffi: ${diagnostics.length} problem${diagnostics.length === 1 ? "" : "s"} with the input (--no-strict, generating anyway)\n\n${formatDiagnostics(diagnostics)}\n`,
    );
  }

  const written = files.filter((f) => f.status === "written").length;
  const verb = cfg.dryRun ? "would write" : "wrote";

  // A scaffold that already exists is reported separately from the up-to-date count, since
  // "up to date" is a claim about content and this one was never compared — see
  // `WriteStatus` in `common/io.ts`.
  const skipped = files.filter((f) => f.status === "skipped").length;
  const drifted = files.filter((f) => f.status === "drifted");

  const notes = [
    ...(written === 0 ? ["everything up to date"] : []),
    ...(skipped > 0
      ? [`${skipped} scaffold${skipped === 1 ? "" : "s"} left alone`]
      : []),
    ...(drifted.length > 0 ? [`${drifted.length} drifted — see above`] : []),
  ];

  // On stderr and above the summary, because a drifted scaffold is the one outcome of a
  // successful run that asks the reader to go and do something. Not an error: the file is
  // *theirs*, genffi did exactly what it promised by leaving it alone, and a build that
  // enabled a scaffold did not ask to be failed by one. Hence no exit code of its own —
  // same reasoning as `--no-strict` diagnostics two blocks up.
  if (drifted.length > 0) {
    err(
      `genffi: ${drifted.length} scaffold${drifted.length === 1 ? " has" : "s have"} fallen behind the definitions and ${drifted.length === 1 ? "was" : "were"} left alone:

${drifted.map((f) => `  - ${show(f.path)}`).join("\n")}

Move ${drifted.length === 1 ? "it" : "them"} aside and re-run to get the current version, then merge your code back in.\n`,
    );
  }

  out(
    files.length === 0
      ? "genffi: nothing to generate"
      : `genffi: ${verb} ${written} of ${files.length} file${files.length === 1 ? "" : "s"} to ${show(cfg.outDir as string)}${notes.length > 0 ? ` (${notes.join(", ")})` : ""}`,
  );
} catch (error) {
  err(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
