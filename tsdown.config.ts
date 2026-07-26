import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["./src/index.ts", "./src/cli.ts"],
  outDir: "./build",
  format: "esm",
  platform: "node",
  // Keep in sync with `engines.node` in package.json.
  target: "node22",
  sourcemap: true,
  clean: true,
  // Emit `.js`/`.d.ts` rather than `.mjs`/`.d.mts`; the package is already ESM.
  fixedExtension: false,
  // Leave runtime dependencies as imports, mirroring esbuild's `packages: "external"`.
  deps: { neverBundle: true },
  // Roll the declarations up into a single build/index.d.ts, as api-extractor did.
  //
  // Known tsdown wart: `sourcemap: true` also appends a `sourceMappingURL` to
  // index.d.ts, but no `index.d.ts.map` is emitted. `dts.sourcemap` is ignored,
  // so the only way to drop the stale reference is to disable sourcemaps
  // entirely. TypeScript ignores the missing map, so the JS sourcemap wins.
  dts: true,

  // Validate what a consumer would actually install: package.json/exports sanity
  // (publint) and whether the emitted types resolve (attw). Both shell out to
  // `npm pack`, which is slow and needs cache access — it fails outright in a
  // sandbox — so they are `ci-only`. Local `npm run build` stays fast, and the
  // checks still gate the release, which is the only place they matter.
  publint: "ci-only",
  // `esm-only` matches this package: `"type": "module"` with no CJS build, so
  // missing CJS entry points are not reported as problems.
  attw: { enabled: "ci-only", level: "warn", profile: "esm-only" },

  // Flags dependencies that are declared but never imported. Cheap and offline,
  // so it runs on every build. Caveat: it reads the emitted bundle, and genffi
  // *generates* code containing import statements — the `from "ajv"` inside a
  // template literal in src/js/index.ts reads as a real import, so `ajv` is not
  // reported even though nothing in genffi imports it. See the ajv item in TODO.md.
  unused: { level: "error" },
});
