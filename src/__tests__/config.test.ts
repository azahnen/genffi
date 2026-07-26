import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { configFileNames, findConfig, resolveCfg } from "../config.ts";
import type { Config } from "../index.ts";

const dir = mkdtempSync(join(tmpdir(), "genffi-config-"));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const write = (name: string, content: string) => {
  const path = join(dir, name);
  writeFileSync(path, content);

  return path;
};

describe("findConfig", () => {
  it("should find nothing in an empty directory", () => {
    expect(findConfig(dir)).toBeUndefined();
  });

  // `.ts` first: it is the form the docs lead with, and the only one that can hold the
  // function-valued fields.
  it("should prefer the earlier candidate when several exist", () => {
    write("genffi.config.js", "export default {}");
    write("genffi.config.ts", "export default {}");

    expect(findConfig(dir)).toBe(join(dir, "genffi.config.ts"));
    expect(configFileNames[0]).toBe("genffi.config.ts");
  });
});

// Two directories are in play — the config's own and the working directory — and which
// one a path belongs to depends on where it was typed. Getting this backwards is
// invisible until someone runs the same config from somewhere else.
describe("resolveCfg", () => {
  const configPath = "/project/config/genffi.config.ts";
  const cwd = "/somewhere/else";
  const cfg: Config = { source: "../defs.ts", outDir: "./out" };

  it("should resolve config paths against the config's own directory", () => {
    const resolved = resolveCfg(cfg, configPath, {}, cwd);

    expect(resolved.source).toBe(resolve("/project/defs.ts"));
    expect(resolved.outDir).toBe(resolve("/project/config/out"));
  });

  // The other half of the same rule: a flag was typed at a shell, in the working
  // directory, and completed by that shell against the working directory.
  it("should resolve overrides against the working directory", () => {
    const resolved = resolveCfg(
      cfg,
      configPath,
      { source: "./other.ts", outDir: "./gen" },
      cwd,
    );

    expect(resolved.source).toBe(resolve("/somewhere/else/other.ts"));
    expect(resolved.outDir).toBe(resolve("/somewhere/else/gen"));
  });

  // Single-file mode: the definitions file exports its own config, and naming itself is
  // the one line it should not have to write.
  it("should default source to the config module itself", () => {
    expect(resolveCfg({ outDir: "." }, configPath, {}, cwd).source).toBe(
      configPath,
    );
  });

  it("should default outDir to the config's directory", () => {
    expect(resolveCfg({ source: "d.ts" }, configPath, {}, cwd).outDir).toBe(
      resolve("/project/config"),
    );
  });

  // A flag that was not passed is `undefined` and leaves the config alone; `--no-strict`
  // is `false` and has to beat a config that asked for strict.
  describe("flag precedence", () => {
    it.each([
      ["unset in both", {}, {}, true],
      ["set by the config", { strict: false }, {}, false],
      ["overridden by --strict", { strict: false }, { strict: true }, true],
      ["overridden by --no-strict", { strict: true }, { strict: false }, false],
    ])("should be %s", (_what, configured, overrides, expected) => {
      expect(
        resolveCfg(
          { source: "d.ts", ...configured },
          configPath,
          overrides,
          cwd,
        ).strict,
      ).toBe(expected);
    });

    // The library defaults `strict` off so that a new rule cannot break an existing
    // build. The CLI is a new surface with no such history, so it defaults on.
    it("should default strict on, unlike generate()", () => {
      expect(resolveCfg({ source: "d.ts" }, configPath, {}, cwd).strict).toBe(
        true,
      );
    });
  });
});

// Run in a real `node`, not in vitest: vite transforms TypeScript itself, so an
// in-process test would pass without ever exercising the loader hook that makes this
// work — and the hook is the whole point. Node's own type stripping rejects `namespace`
// and `enum` outright, which every genffi definitions file is made of.
describe("loadConfig under node", () => {
  const run = (script: string) =>
    execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: resolve("."),
      encoding: "utf8",
    }).trim();

  it("should import a definitions file that declares namespaces and enums", () => {
    const output = run(`
      import { loadConfig } from "./src/config.ts";
      const cfg = await loadConfig("${resolve("examples/fold-model.ts")}");
      console.log(JSON.stringify(cfg));
    `);

    expect(JSON.parse(output)).toMatchObject({
      outDir: "./gen-fold",
      go: { module: "github.com/example/blobstore", path: "." },
    });
  });

  // The failure this guards against: without the hook, node reports
  // ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX and the CLI cannot read its own examples.
  it("should be what makes that possible, not node itself", () => {
    expect(() =>
      run(`await import("${resolve("examples/fold-model.ts")}");`),
    ).toThrow(/namespace|ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/);
  });

  it("should accept a named config export and a function", () => {
    const object = write(
      "named.config.ts",
      `export const config = { source: "./a.ts", outDir: "./x" };`,
    );
    const thunk = write(
      "thunk.config.ts",
      `export default () => ({ source: "./b.ts", outDir: "./y" });`,
    );

    for (const [path, source] of [
      [object, "./a.ts"],
      [thunk, "./b.ts"],
    ]) {
      const output = run(`
        import { loadConfig } from "./src/config.ts";
        console.log(JSON.stringify(await loadConfig(${JSON.stringify(path)})));
      `);

      expect(JSON.parse(output).source).toBe(source);
    }
  });

  it("should say so when a module exports no config", () => {
    const empty = write("empty.config.ts", `export const unrelated = 1;`);

    expect(() =>
      run(`
        import { loadConfig } from "./src/config.ts";
        await loadConfig(${JSON.stringify(empty)});
      `),
    ).toThrow(/exports no configuration/);
  });
});
