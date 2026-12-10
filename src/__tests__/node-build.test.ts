import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { afterAll, expect, it } from "vitest";
import { generateApi } from "../common/api.ts";
import type { File } from "../common/io.ts";
import {
  generateCgoWrapper,
  generateGoApi,
  generateGoMod,
  generateGoModel,
} from "../go/index.ts";
import { generateNodeApi } from "../js/api.ts";
import { generateJsonSchema } from "../json-schema/index.ts";
import { ffmImpl } from "./ffm-impl.ts";
import { nodeModelImpl } from "./node-model-impl.ts";

/**
 * The Node counterpart of `ffm-build.test.ts`: the same `GenApi`, the same Go
 * implementation and the same shared library, built through the emitted Makefile, with the
 * generated Node binding loaded into a child `node` that round-trips every shape.
 *
 * Beyond the values, it pins what only a running event loop can show: `close()` waiting for
 * the backlog, a `@scoped` async call settling only after its callbacks, a two-way listener
 * calling back into the library without deadlocking, and the child exiting on its own once
 * nothing is in flight. A worker left ref'd fails that last one as a timeout.
 */
const MODULE = "github.com/example/ffm";
const PKG = "example";
const LIB = "ffmtest";

const SOURCE = "src/__tests__/ffm.fixtures.ts";

const tool = (command: string, args: string[]) => {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  } catch {
    return undefined;
  }
};

const go = tool("go", ["version"]);
const make = tool("make", ["--version"])?.split("\n")[0];

// Shared with the other Go suites on purpose: a cold c-shared build is slow.
const cache = process.env.GOCACHE ?? join(tmpdir(), "genffi-go-cache");

const root = mkdtempSync(join(tmpdir(), "genffi-node-run-"));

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

/** The assertions both mains share, written beside each as \`checks.ts\`. */
const checks = `import { isDeepStrictEqual } from "node:util";
import { FfiError } from "./ts/api.ts";

let count = 0;

export const ok = (): void => {
  count++;
};

export const show = (value: unknown): string =>
  value instanceof Uint8Array
    ? \`[\${[...value].join(", ")}]\`
    : typeof value === "object" && value !== null
      ? JSON.stringify(value, (_, v: unknown) => (typeof v === "bigint" ? \`\${v}n\` : v))
      : String(value);

export const eq = (actual: unknown, expected: unknown, what: string): void => {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(\`\${what}: got \${show(actual)}, want \${show(expected)}\`);
  }
  ok();
};

/** \`message\` is matched exactly when a string, by pattern when a RegExp. */
export const fails = async (body: () => unknown, message: string | RegExp, what: string): Promise<void> => {
  try {
    await body();
  } catch (error) {
    if (!(error instanceof FfiError)) {
      throw new Error(\`\${what}: not an FfiError: \${String(error)}\`);
    }
    if (typeof message === "string") {
      eq(error.message, message, what);
    } else if (message.test(error.message)) {
      ok();
    } else {
      throw new Error(\`\${what}: got \${error.message}, want \${message}\`);
    }
    return;
  }
  throw new Error(\`\${what}: did not throw\`);
};

// No process.exit: the run only ends if every worker went back to unref'd.
export const report = (): void => console.log(\`\${count} checks passed\`);
`;

const main = `import { eq, fails, ok, report, show } from "./checks.ts";
import {
  Encoding,
  Events,
  Factory,
  type Bundle,
  type Item,
  type Registration,
} from "./ts/api.ts";

const ms = (began: number): number => performance.now() - began;
const sleep = (n: number) => new Promise((resolve) => setTimeout(resolve, n));

const head: Item = { name: "head", count: 7, ratio: 1.5, big: 9000000000n, on: true, encoding: Encoding.GZIP };
const alpha: Item = { name: "alpha", count: 1, ratio: 0.5, big: 1n, on: false, encoding: Encoding.RAW };
const beta: Item = { name: "beta", count: 2, ratio: 0.25, big: 2n, on: true, encoding: Encoding.GZIP };

// NUL in the middle and at the end: neither may truncate the payload.
const payload = new Uint8Array([1, 0, 2, 0, 3, 0]);
const bundle: Bundle = { label: "bundle", head, items: [alpha, beta], payload };

//=== scalars, one per width ===
eq(Factory.echo("hi"), "echo:hi", "string");
eq(Factory.scale(2.5), 5, "number -> double");
eq(Factory.widen(3), 3000n, "int -> bigint");
eq(Factory.flip(true), false, "boolean -> short");
eq(Factory.encode(Encoding.RAW), Encoding.GZIP, "enum ordinal");
eq(Factory.encode(Encoding.GZIP), Encoding.RAW, "enum ordinal, other way");

//=== bytes, NUL included ===
eq(Factory.roundTrip(payload), payload.map((b) => b ^ 0xff), "bytes survive NUL");
eq(Factory.roundTrip(new Uint8Array()), new Uint8Array(), "empty bytes");

//=== arrays, both directions ===
eq(Factory.names(bundle), ["alpha", "beta"], "string[] return");
eq(Factory.pick(bundle), [alpha, beta], "Item[] return");
eq(Factory.total([1, 2, 3]), 6n, "int[] argument");
eq(Factory.total([]), 0n, "empty int[] argument");

{
  using session = Factory.open(bundle);

  //=== structs by value: nested, arrays and payloads through one round trip ===
  eq(session.bundle(), bundle, "struct round trip");
  eq(session.head(), head, "struct returned by value");

  //=== the fold chain ===
  const reader = session.reader("al");
  eq(reader.lookup("pha"), "alpha", "@optional, present");
  eq(reader.lookup("ien"), undefined, "@optional, absent");
  eq(reader.require("pha"), "alpha", "@throws, success");
  await fails(() => reader.require("ien"), "no such key: alien", "@throws, failure");

  //=== two levels deep ===
  const entry = reader.entry("pha");
  eq(entry.size(), 5n, "folded @optional, present");
  eq(reader.entry("so").size(), undefined, "folded @optional, absent");
  eq(entry.load().length, 11, "folded @throws returns bytes containing NUL");
  eq(entry.load()[5], 0, "the NUL really is in the middle");
  await fails(() => reader.entry("so").load(), "nothing at also", "folded @throws, failure");
}

//=== async: it returns a value, and the right one ===
eq(await Factory.slowEcho("hi"), "slow:hi", "async string round trip");
eq(await Factory.slowRoundTrip(payload), payload.map((b) => b ^ 0xff), "async bytes survive NUL");

//=== async: and it is actually concurrent ===
// Two 150ms operations: 300ms in sequence, a shade over 150 overlapping.
{
  const began = performance.now();
  eq(await Promise.all([Factory.slowEcho("a"), Factory.slowEcho("b")]), ["slow:a", "slow:b"], "two overlapping calls");
  const took = ms(began);
  if (took >= 260) {
    throw new Error(\`two async calls did not overlap: took \${took}ms\`);
  }
  ok();
}

//=== async: the start half does not block ===
{
  const began = performance.now();
  const pending = Factory.slowEcho("c");
  const took = ms(began);
  if (took >= 100) {
    throw new Error(\`the start half blocked for \${took}ms\`);
  }
  ok();
  eq(await pending, "slow:c", "the deferred result still arrives");
}

//=== async: one drain serves every operation in flight ===
// Sixteen 150ms operations. Any per-operation serialization shows up as seconds.
{
  const began = performance.now();
  const many = await Promise.all(Array.from({ length: 16 }, (_, i) => Factory.slowEcho(\`many\${i}\`)));
  eq(many, Array.from({ length: 16 }, (_, i) => \`slow:many\${i}\`), "sixteen overlapping results");
  const took = ms(began);
  if (took >= 600) {
    throw new Error(\`16 operations in flight took \${took}ms\`);
  }
  ok();
}

//=== async: an async factory hands back a usable handle ===
{
  using slowly = await Factory.openSlowly(bundle);
  eq(slowly.head(), head, "handle from an async factory");

  using one = await Factory.openSlowly(bundle);
  using two = await Factory.openSlowly(bundle);
  eq([one.head(), two.head()], [head, head], "two handles from overlapping async factories");
}

//=== async: optional and throws, two levels down a fold ===
{
  using session = Factory.open(bundle);
  const reader = session.reader("al");

  const loaded = await reader.entry("pha").slowLoad();
  eq(loaded?.length, 11, "async folded optional, present");
  eq(loaded?.[5], 0, "async NUL survives the await");
  eq(await session.reader("no").entry("pe").slowLoad(), undefined, "async folded optional, absent");
  await fails(() => session.reader("").entry("boom").slowLoad(), "exploded on purpose", "async @throws rejects with an FfiError");
}

//=== callbacks: the boundary run the other way ===
const seen: string[] = [];
let self: Registration<Events> | undefined;
let present = false;

const listener: Events = {
  onScalars: (count, ratio, big, on) => void seen.push(\`scalars:\${count},\${ratio},\${big},\${on}\`),
  onBlob: (name, blob) => void seen.push(\`blob:\${name}:\${show(blob)}\`),
  onItem: (item, encoding) =>
    void seen.push(\`item:\${item.name},\${item.count},\${item.big},\${item.encoding},\${encoding}\`),
  onNames: (names) => void seen.push(\`names:\${names.join(",")}\`),
  onDone: () => void seen.push("done"),
  check: async (label) => {
    if (label === "outer") {
      // Back into the library from inside a callback the library is parked on. The nested
      // Check can only be answered by this same thread, so this deadlocks unless answering
      // leaves the event loop free.
      return (await Factory.ask("inner", self!)) + 1;
    }
    if (label === "boom") {
      throw new Error("the listener objected");
    }
    return 41;
  },
  resolve: () => (present ? "value" : undefined),
};

{
  await using registration = Events.register(listener);
  self = registration;

  eq(await Factory.emit(bundle, registration), 5, "the library posted every callback");

  // No latch and no sleep: close() resolves only once the backlog has been delivered.
  await registration.close();

  eq(seen, [
    "scalars:7,1.5,9000000000,true",
    "blob:a.bin:[1, 0, 2]",
    "item:head,7,9000000000,1,1",
    "names:alpha,beta",
    "done",
  ], "close() waited for every callback, delivered in order");
}

{
  await using registration = Events.register(listener);
  self = registration;

  //=== two-way callbacks: the library asks, and waits for the answer ===
  eq(await Factory.ask("plain", registration), 41, "the listener's answer reached Go");
  eq(await Factory.ask("outer", registration), 42, "a listener may call back into the library");
  await fails(() => Factory.ask("boom", registration), "the listener objected", "a throwing listener reaches the caller as a failure");

  present = true;
  eq(await Factory.ask("optional", registration), 5, "an @optional answer that was present");
  present = false;
  eq(await Factory.ask("optional", registration), -1, "an @optional answer that was absent");
}

// A two-way callback with nobody left to answer it: refused, never parked.
{
  const unanswerable = Events.register(listener);
  await unanswerable.close();

  await fails(
    () => Factory.ask("plain", unanswerable),
    "callback Check was not delivered: the listener is closed, or the callback queue has been shut down",
    "a closed registration answers with a failure rather than hanging",
  );
}

{
  const stale = Events.register(listener);
  await stale.close();
  await stale.close();

  const before = seen.length;
  await Factory.emit(bundle, stale);
  await sleep(200);
  eq(seen.length, before, "a closed registration receives nothing");
}

//=== @scoped: the overload that takes the listener itself ===
{
  const ticks: number[] = [];
  eq(await Factory.count(bundle, { onTick: (index) => void ticks.push(index) }), 2, "the scoped overload reached the library");
  // No sleep: the promise settles only after the release, which waits for the backlog.
  eq(ticks, [0, 1], "the scoped listener received every tick, in order, before the call settled");
}

//=== @scoped + async: the registration belongs to the promise, not to the call ===
{
  const ticks: number[] = [];
  const pending = Factory.countSlowly(bundle, { onTick: (index) => void ticks.push(index) });

  eq(ticks, [], "the async scoped call did not block");
  eq(await pending, 2, "the async scoped overload reached the library");
  eq(ticks, [100, 101], "settling implies every callback was already delivered");
}

//=== handle lifecycle ===
{
  const closed = Factory.open(bundle);
  closed.close();
  closed.close();

  try {
    closed.head();
    throw new Error("a closed handle was used");
  } catch (error) {
    eq((error as Error).message, "Session is closed", "a closed handle throws");
  }
}

report();
`;

const run = (
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
  timeout?: number,
) => {
  try {
    return {
      ok: true,
      output: execFileSync(command, args, {
        cwd,
        encoding: "utf8",
        stdio: "pipe",
        env: { ...process.env, GOCACHE: cache, ...env },
        timeout,
        // SIGKILL, so a regression of the binding's signal guard cannot hang the suite.
        killSignal: "SIGKILL",
      }),
    };
  } catch (error) {
    const { stdout, stderr, signal } = error as {
      stdout?: string;
      stderr?: string;
      signal?: string;
    };
    const killed = signal
      ? `\n(killed by ${signal}: it did not exit on its own)`
      : "";

    return {
      ok: false,
      output: `${stdout ?? ""}${stderr ?? ""}`.trim() + killed,
    };
  }
};

const libraryFile = (dir: string, lib: string) =>
  join(dir, process.platform === "darwin" ? `lib${lib}.dylib` : `lib${lib}.so`);

/**
 * Generates both sides of `source` into `dir`, builds the library through the emitted
 * Makefile and returns its path. With `model`, the Go model package too, and the
 * definitions file copied to `model.ts`, which the binding imports its types from.
 */
const build = (
  dir: string,
  options: {
    source: string;
    lib: string;
    impl: string;
    main: string;
    model?: boolean;
  },
): string => {
  const { source, lib, impl, model } = options;
  const api = generateApi(source);
  const clib = `${PKG}/internal/clib`;
  const pkgModel = model ? `${PKG}/model` : undefined;
  const schema = model ? generateJsonSchema("schema", source) : undefined;

  write(dir, [
    ...generateGoApi(
      "api",
      api,
      `${PKG}/api`,
      [],
      {},
      pkgModel ? { module: MODULE, pkg: pkgModel } : undefined,
    ).files,
    ...generateCgoWrapper(
      "cgo",
      api,
      clib,
      `${PKG}/api`,
      MODULE,
      [],
      {},
      lib,
      undefined,
      { pkgImpl: `${PKG}/impl` },
      pkgModel,
    ).files,
    ...(schema && pkgModel
      ? generateGoModel(
          "model",
          schema.obj,
          pkgModel,
          schema.namespaces.filter((ns) => ns !== "Consts" && ns !== "Enums"),
          {},
        ).files
      : []),
    ...generateGoMod("mod", MODULE).files,
    { path: `${PKG}/impl/impl.go`, content: impl },
    ...generateNodeApi(
      "ts",
      api,
      lib,
      model ? "../model.ts" : undefined,
    ).files.map((f) => ({ ...f, path: `ts/${f.path}` })),
    { path: "main.ts", content: options.main },
    { path: "checks.ts", content: checks },
    // Node strips types only outside node_modules, so the binding runs from here, with
    // koffi linked in rather than installed.
    { path: "package.json", content: '{ "type": "module" }\n' },
  ]);
  if (model) {
    copyFileSync(source, join(dir, "model.ts"));
  }
  mkdirSync(join(dir, "node_modules"));
  symlinkSync(resolve("node_modules/koffi"), join(dir, "node_modules/koffi"));

  const built = run("make", ["shared", `OUT=${dir}`], join(dir, clib, "main"));
  expect(built.ok, `make shared:\n${built.output}`).toBe(true);

  return libraryFile(dir, lib);
};

const required = process.env.GENFFI_REQUIRE_COMPILERS === "1";

it.runIf(required)("should find go and make", () => {
  expect(
    go,
    "GENFFI_REQUIRE_COMPILERS is set but `go` is not on PATH",
  ).toBeDefined();
  expect(
    make,
    "GENFFI_REQUIRE_COMPILERS is set but `make` is not on PATH",
  ).toBeDefined();
});

/**
 * Compiles every TypeScript file of a run to JavaScript under \`outDir\`, the way a consumer
 * ships the binding. ES2022, because that is what a package supporting Node 22 targets: it
 * lowers \`using\`, which Node only runs natively from 24.
 */
const compileTo = (dir: string, outDir: string): void => {
  const sources = (readdirSync(dir, { recursive: true }) as string[]).filter(
    (f) => f.endsWith(".ts") && !/^(node_modules|dist|es2022)\//.test(f),
  );

  for (const source of sources) {
    const { outputText } = ts.transpileModule(
      readFileSync(join(dir, source), "utf8"),
      {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          rewriteRelativeImportExtensions: true,
          verbatimModuleSyntax: true,
        },
      },
    );
    write(dir, [
      {
        path: join(outDir, source.replace(/\.ts$/, ".js")),
        content: outputText,
      },
    ]);
  }
};

/**
 * The test programs use \`using\`, which is syntax Node 22 rejects even though the binding
 * itself supports 22. There the program runs compiled instead, so every check still runs.
 */
const runMain = (dir: string, env: NodeJS.ProcessEnv) => {
  if (Number(process.versions.node.split(".")[0]) >= 24) {
    return run(process.execPath, ["main.ts"], dir, env, 60_000);
  }

  compileTo(dir, "es2022");

  return run(process.execPath, ["es2022/main.js"], dir, env, 60_000);
};

it.skipIf(!go || !make)(
  "should round-trip every supported shape through the built shared library",
  () => {
    const library = build(root, {
      source: SOURCE,
      lib: LIB,
      impl: ffmImpl(MODULE, PKG),
      main,
    });
    const ran = runMain(root, { GENFFI_LIBRARY_FFMTEST: library });

    expect(ran.ok, `node:\n${ran.output}`).toBe(true);

    // A floor, not just a pattern: a main.ts that lost half its assertions still prints
    // the line. Raise it when you add checks.
    expect(
      Number(ran.output.match(/(\d+) checks passed/)?.[1]),
      "fewer checks ran than this suite is supposed to contain",
    ).toBeGreaterThanOrEqual(52);
  },
  300_000,
);

/**
 * The same run, compiled to JavaScript the way a consumer ships it. The runtime names the
 * worker by its own extension, and an extension inside a string is not rewritten the way an
 * import is, so this is the only run that reaches \`worker.js\`.
 */
it.skipIf(!go || !make)(
  "should run the same way compiled to JavaScript",
  () => {
    compileTo(root, "dist");

    const ran = run(
      process.execPath,
      ["dist/main.js"],
      root,
      { GENFFI_LIBRARY_FFMTEST: libraryFile(root, LIB) },
      60_000,
    );

    expect(ran.ok, `node:\n${ran.output}`).toBe(true);
    expect(
      Number(ran.output.match(/(\d+) checks passed/)?.[1]),
    ).toBeGreaterThanOrEqual(52);
  },
  60_000,
);

/**
 * The Go runtime swallows SIGINT and SIGTERM once loaded, and the binding installs a listener
 * before the load that restores Node's default exit. Without it, Ctrl-C does nothing.
 */
const exitOn = (signal: "SIGINT" | "SIGTERM", library: string) =>
  new Promise<number | null>((resolveExit, reject) => {
    const child = spawn(process.execPath, ["idle.ts"], {
      cwd: root,
      env: { ...process.env, GENFFI_LIBRARY_FFMTEST: library },
    });
    const deadline = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${signal} did not end the process`));
    }, 10_000);

    child.stdout.on("data", () => child.kill(signal));
    child.on("exit", (code) => {
      clearTimeout(deadline);
      resolveExit(code);
    });
  });

it.skipIf(!go || !make)(
  "should still exit on SIGINT and SIGTERM with the library loaded",
  async () => {
    write(root, [
      {
        path: "idle.ts",
        content: `import { Factory } from "./ts/api.ts";\n\nFactory.echo("loaded");\nsetInterval(() => {}, 1000);\nconsole.log("ready");\n`,
      },
    ]);
    expect(await exitOn("SIGTERM", libraryFile(root, LIB))).toBe(143);
    expect(await exitOn("SIGINT", libraryFile(root, LIB))).toBe(130);
  },
  30_000,
);
/**
 * The model leg: every position a `GenModel` value crosses, through the JSON path the
 * structs never take. Its own library, because `ffm.fixtures.ts` has no model types.
 */
const MODEL_SOURCE = "src/__tests__/node-model.fixtures.ts";
const MODEL_LIB = "lab";

const modelMain = `import { eq, fails, report } from "./checks.ts";
import type { GenModel } from "./model.ts";
import { Lab, Oracle } from "./ts/api.ts";

type Circle = GenModel.Shape.Circle;
type Rect = GenModel.Shape.Rect;
type Doc = GenModel.Paper.Doc;

const circle: Circle = { kind: "Circle", radius: 2 };
const rect: Rect = { kind: "Rect", w: 2, h: 5 };
// Not a subtype the Go side knows: its decode fails before the implementation is reached.
const hexagon = { kind: "Hexagon" } as GenModel.Shape.Base;

// 2^60 + 1: a double would round it to 2^60.
const BIG = 2n ** 60n + 1n;

const doc: Doc = {
  title: "doc",
  tags: ["t"],
  grid: [[1, 2], []],
  meta: { key: "m", value: 1 },
  parts: [{ key: "p", value: 0.5 }],
  big: 41n,
};

//=== param and return, polymorphic: the subtype comes back discriminated ===
eq(Lab.scale(circle, 3), { kind: "Circle", radius: 6 }, "a Circle through the base");
eq(Lab.scale(rect, 2), { kind: "Rect", w: 10, h: 4 }, "a Rect through the base");

// Without @throws a decode failure is a recovered panic and a zero return. It must surface
// as an FfiError, not as the SyntaxError of parsing zero bytes.
await fails(() => Lab.scale(hexagon, 1), /panicked/, "a decode failure without @throws");
await fails(
  () => Lab.bigText({ ...doc, title: 42 } as unknown as GenModel.Paper.Doc),
  /panicked/,
  "a decode failure without @throws, returning a string",
);

//=== a plain model type: nested arrays, an object, an array of objects ===
const grown = Lab.grow(doc);
eq(
  { ...grown, big: undefined },
  {
    title: "doc+",
    tags: ["t", "grown"],
    grid: [[1, 2], [], [2]],
    meta: { key: "m", value: 2 },
    parts: [{ key: "p", value: 0.5 }, { key: "added", value: 1 }],
    big: undefined,
  },
  "a nested model type, every field changed by Go",
);

//=== bigint: sent exactly, received as a number ===
eq(Lab.bigText({ ...doc, big: BIG }), "1152921504606846977", "a bigint above 2^53 reaches Go exactly");
// Pins the known limitation "A \\\`bigint\\\` inside a model type comes back as a \\\`number\\\`"
// (docs/guide/known-limitations.md). When receiving is fixed this flips to \\\`42n\\\`.
eq(grown.big as unknown, 42, "a bigint field comes back as a number (known limitation)");

//=== @optional, both branches ===
eq(
  Lab.find("present"),
  { title: "found", tags: ["a"], grid: [[1, 2], []], meta: { key: "k", value: 1 }, parts: [], big: 7 },
  "@optional model, present",
);
eq(Lab.find("absent"), undefined, "@optional model, absent");

//=== @throws, both branches, and a decode failure on the Go side ===
eq(Lab.area({ kind: "Circle", radius: 1 } satisfies Circle), Math.PI, "@throws with a model parameter, success");
await fails(() => Lab.area({ kind: "Rect", w: -1, h: 1 } satisfies Rect), "negative width", "@throws, the implementation failed");
await fails(() => Lab.area(hexagon), /Hexagon/, "an unknown discriminator fails the Go decode as an FfiError");

//=== a handle made from a model, async, and a fold carrying a model ===
{
  using book = Lab.open(doc);

  eq(await book.later(circle), { kind: "Circle", radius: 6 }, "async model return");
  await fails(() => book.later({ kind: "Rect", w: 0, h: 1 } satisfies Rect), "flat", "async @throws with a model parameter");
  await fails(() => book.later(hexagon), /Hexagon/, "an async decode failure rejects with an FfiError");

  const section = book.section({ ...doc, title: "filter" });
  eq(section.heading("!"), "filter/doc!", "a model parameter replayed through the fold chain");
  eq(section.heading("?"), "filter/doc?", "and replayed again on the next call");
}

//=== a model type as a listener argument ===
{
  const shapes: unknown[] = [];
  const docs: unknown[] = [];

  eq(
    await Lab.watch(rect, { onShape: (shape) => void shapes.push(shape), onDoc: (d) => void docs.push(d) }),
    2,
    "the scoped call with model arguments reached the library",
  );
  eq(shapes, [{ kind: "Rect", w: 10, h: 4 }], "a polymorphic model as a callback argument");
  eq(
    docs,
    [{ title: "watched", tags: ["x", "y"], grid: [[3]], meta: { key: "w", value: 2 }, parts: [{ key: "p", value: 3 }], big: 9000000000 }],
    "a plain model as a callback argument",
  );
}

//=== a model type answered back by a listener ===
{
  let refuse = false;
  await using oracle = Oracle.register({
    pick: async (d) => {
      if (refuse) {
        throw new Error("no pick");
      }
      return { kind: "Rect", w: d.tags.length, h: 1 } satisfies Rect;
    },
    maybe: (title) => {
      if (title === "boom") {
        throw new Error("no maybe");
      }
      return title === "some" ? ({ kind: "Circle", radius: 4 } satisfies Circle) : undefined;
    },
  });

  eq(await Lab.consult(doc, oracle), { kind: "Rect", w: 10, h: 10 }, "a model answer from a listener, decoded by Go");
  refuse = true;
  await fails(() => Lab.consult(doc, oracle), "no pick", "a listener failing instead of answering with a model");

  eq(await Lab.ponder("some", oracle), "circle 4", "an @optional model answer, present");
  eq(await Lab.ponder("none", oracle), "nothing", "an @optional model answer, absent");
  await fails(() => Lab.ponder("boom", oracle), "no maybe", "an @optional model answer, failed");
}

report();
`;

it.skipIf(!go || !make)(
  "should round-trip GenModel values in every position they cross",
  () => {
    const dir = join(root, "model");
    const library = build(dir, {
      source: MODEL_SOURCE,
      lib: MODEL_LIB,
      impl: nodeModelImpl(MODULE, PKG),
      main: modelMain,
      model: true,
    });
    const ran = runMain(dir, { GENFFI_LIBRARY_LAB: library });

    expect(ran.ok, `node:\n${ran.output}`).toBe(true);
    expect(
      Number(ran.output.match(/(\d+) checks passed/)?.[1]),
      "fewer checks ran than this suite is supposed to contain",
    ).toBeGreaterThanOrEqual(25);
  },
  300_000,
);
