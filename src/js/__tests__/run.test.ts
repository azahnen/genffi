import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import { generate } from "../../index.ts";

/**
 * Runs the emitted `validate.ts`.
 *
 * Every other target has a rung above string comparison — Go is built and round-tripped,
 * the Java binding is compiled and executed, struct layouts are checked against `cc`. The
 * validator target had none: `index.test.ts` parses it and `generate.test.ts` checks that
 * the paths it imports exist, and neither can see a file that resolves, typechecks, and
 * then does the wrong thing.
 *
 * It saw exactly that. The emitted file declared genffi's own annotations with
 * `addKeyword({type: "boolean"})`, which tells ajv the keyword applies to *boolean data*
 * rather than describing the value it carries — so compiling any object schema wearing
 * one printed `strict mode: missing type "boolean" for keyword "interface" at "#"
 * (strictTypes)`. A warning under the default logger, an exception under
 * `new Ajv({strict: true})`. Hence the empty-stderr assertion below.
 *
 * Run in a child `node`, not imported here: that is how a consumer loads it, and it is
 * what makes stderr observable at all.
 */

// Under the repository's own `node_modules`, so the emitted file's bare `import { Ajv }
// from "ajv"` resolves the way it will for a consumer — Node walks up from the importing
// file. A directory under `os.tmpdir()` has no `node_modules` above it, and the import
// would fail there for a reason that has nothing to do with what is under test.
const cache = join(process.cwd(), "node_modules", ".cache");
mkdirSync(cache, { recursive: true });

const root = mkdtempSync(join(cache, "genffi-validators-"));

afterAll(() => rmSync(root, { recursive: true, force: true }));

// The two targets write to *different* directories on purpose: the emitted import has to
// be `../schema/schema.json`, which is the resolution `generate()` derives and #52 got
// wrong. Running the file is what proves the path it derived actually resolves.
generate({
  source: "src/js/__tests__/validators.fixtures.ts",
  schema: { basePath: join(root, "schema") },
  ts: { basePath: join(root, "ts") },
});

writeFileSync(join(root, "package.json"), `{ "type": "module" }\n`);

writeFileSync(
  join(root, "ts", "validate.js"),
  ts.transpileModule(readFileSync(join(root, "ts", "validate.ts"), "utf8"), {
    // ESNext rather than NodeNext: `transpileModule` has no file on disk to infer the
    // module format from, and would emit `require` for a NodeNext build — taking the
    // import attribute with it.
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ESNext,
    },
  }).outputText,
);

/**
 * Exercises both halves of the generated module: the per-type validators and the
 * `validateCommand` dispatcher, on their passing and their failing branch each.
 */
const main = `
import * as validators from "./validate.js";

let checks = 0;

const has = (name) => {
  if (typeof validators[name] !== "function") {
    throw new Error(\`no \${name} export\`);
  }
  checks++;
};

const accepts = (what, body) => {
  body();
  checks++;
};

const rejects = (what, body, message) => {
  try {
    body();
  } catch (error) {
    if (!String(error.message).includes(message)) {
      throw new Error(\`\${what}: threw "\${error.message}", want "\${message}"\`);
    }
    checks++;
    return;
  }
  throw new Error(\`\${what}: nothing thrown\`);
};

//=== the per-type validators ===
has("validateConfigStoreConfig");
has("validateCommandOpenStore");
// Documented limitation: the reserved namespaces are not filtered out of this target, so
// a validator for an enum is emitted alongside the data ones. Pinned, not endorsed.
has("validateEnumsLogLevel");

accepts("a valid StoreConfig", () =>
  validators.validateConfigStoreConfig({ src: "/data", level: "DEBUG" }));

rejects("a wrongly typed property", () =>
  validators.validateConfigStoreConfig({ src: 1, level: "DEBUG" }),
  "not a valid Config.StoreConfig");

rejects("a missing required property", () =>
  validators.validateConfigStoreConfig({ src: "/data" }),
  "not a valid Config.StoreConfig");

// \`noExtraProps\` is set on the schema, and the emitted error helper has a branch that
// names the offending property rather than dumping the raw ajv error.
try {
  validators.validateConfigStoreConfig({ src: "/data", level: "DEBUG", nope: 1 });
  throw new Error("an extra property was accepted");
} catch (error) {
  const cause = (error.cause || []).join(" ");
  if (!cause.includes("unexpected property 'nope'")) {
    throw new Error(\`extra property: cause was \${JSON.stringify(error.cause)}\`);
  }
  checks++;
}

//=== the Command dispatcher ===
has("validateCommand");

accepts("a dispatched OpenStore", () =>
  validators.validateCommand({ kind: "OpenStore", src: "/data" }));

accepts("a dispatched CloseStore", () =>
  validators.validateCommand({ kind: "CloseStore", id: 7 }));

rejects("a dispatched command with a bad payload", () =>
  validators.validateCommand({ kind: "OpenStore", src: 5 }),
  "not a valid Command.OpenStore");

rejects("an unknown discriminator", () =>
  validators.validateCommand({ kind: "Nope" }),
  "invalid Command");

console.log(\`\${checks} checks passed\`);
`;

writeFileSync(join(root, "ts", "main.js"), main);

describe("the emitted validate.ts", () => {
  const ran = spawnSync(process.execPath, ["ts/main.js"], {
    cwd: root,
    encoding: "utf8",
  });

  it("should validate, dispatch and reject when actually executed", () => {
    expect(ran.stderr, "node ts/main.js").toBe("");
    expect(ran.status, `node ts/main.js:\n${ran.stdout}${ran.stderr}`).toBe(0);
  });

  // A floor rather than a pattern, as `ffm-build.test.ts` does: `\d+ checks passed` is
  // satisfied just as well by a driver that lost half its assertions.
  it("should have run every check in the driver", () => {
    expect(
      Number(ran.stdout.match(/(\d+) checks passed/)?.[1]),
      `stdout was:\n${ran.stdout}`,
    ).toBeGreaterThanOrEqual(12);
  });

  // The regression that motivated this file. Ajv's default logger is `console`, so a
  // strict-mode complaint is a warning on stderr and nothing else — invisible to every
  // other test, and printed into every consumer's build output.
  it("should declare genffi's annotations so ajv accepts them silently", () => {
    expect(ran.stderr).not.toMatch(/strictTypes|strict mode/);

    const emitted = readFileSync(join(root, "ts", "validate.ts"), "utf8");

    // A `type` here would constrain the *data* the keyword applies to, which is what
    // produced the warnings. Nothing about these annotations belongs to ajv.
    expect(emitted).toContain(`ajv.addKeyword({keyword: "interface"});`);
    expect(emitted).not.toMatch(/addKeyword\([^)]*type:/);
    expect(emitted.indexOf("addKeyword")).toBeLessThan(
      emitted.indexOf("addSchema"),
    );
  });
});
