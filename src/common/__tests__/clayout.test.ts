import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { generateApi, type StructType, type VarType } from "../api.ts";
import { layoutOf, layoutsOf, widthOf } from "../clayout.ts";
import { enumToC, structToC } from "../../go/cgo.ts";

const struct = (name: string, ...properties: VarType[]): StructType => ({
  name,
  properties,
});

const p = (name: string, type: string): VarType => ({
  name,
  type: type as VarType["type"],
});

/** `{ offset, size }` per member, padding included, for a readable assertion. */
const shape = (
  s: StructType,
  structs: StructType[] = [],
  enums: StructType[] = [],
) => {
  const layout = layoutOf(s, [s, ...structs], enums);

  return {
    size: layout.size,
    align: layout.align,
    members: layout.members.map((m) =>
      m.kind === "padding"
        ? `pad ${m.size} @${m.offset}`
        : `${m.name} @${m.offset}`,
    ),
  };
};

describe("layoutOf", () => {
  it("should pad a struct of mixed widths the way a C compiler does", () => {
    expect(
      shape(
        struct(
          "Mixed",
          p("a", "boolean"),
          p("b", "string"),
          p("c", "int"),
          p("d", "bigint"),
        ),
      ),
    ).toEqual({
      size: 32,
      align: 8,
      members: ["a @0", "pad 6 @2", "b @8", "c @16", "pad 4 @20", "d @24"],
    });
  });

  it("should round the size up to the alignment, so an array of them strides right", () => {
    // short + double + int is 20 bytes of payload with 8-byte alignment, hence 24.
    expect(
      shape(
        struct(
          "StoreStatus",
          p("ready", "boolean"),
          p("progress", "number"),
          p("pending", "int"),
        ),
      ),
    ).toEqual({
      size: 24,
      align: 8,
      members: [
        "ready @0",
        "pad 6 @2",
        "progress @8",
        "pending @16",
        "pad 4 @20",
      ],
    });
  });

  it("should need no padding when the fields already pack", () => {
    expect(
      shape(
        struct(
          "StoreSource",
          p("src", "string"),
          p("typ", "SourceType"),
          p("content", "SourceType"),
        ),
        [],
        [struct("SourceType", p("FS", "string"))],
      ),
    ).toEqual({
      size: 16,
      align: 8,
      members: ["src @0", "typ @8", "content @12"],
    });
  });

  it("should place a length companion immediately after its field", () => {
    expect(
      shape(struct("Blob", p("data", "Uint8Array"), p("flag", "boolean"))),
    ).toEqual({
      size: 24,
      align: 8,
      members: ["data @0", "data_length @8", "flag @16", "pad 6 @18"],
    });
  });

  it("should treat every array as a pointer plus a length", () => {
    expect(
      shape(struct("Cfg", p("sources", "Source[]")), [
        struct("Source", p("s", "string")),
      ]),
    ).toEqual({
      size: 16,
      align: 8,
      members: ["sources @0", "sources_length @8"],
    });
  });

  it("should size an enum as an int", () => {
    expect(
      shape(
        struct("Tagged", p("a", "boolean"), p("t", "Kind")),
        [],
        [struct("Kind", p("A", "string"))],
      ),
    ).toEqual({
      size: 8,
      align: 4,
      members: ["a @0", "pad 2 @2", "t @4"],
    });
  });

  it("should inline a nested struct by value and inherit its alignment", () => {
    const inner = struct("Inner", p("x", "boolean"), p("y", "bigint"));

    expect(
      shape(struct("Outer", p("i", "Inner"), p("b", "boolean")), [inner]),
    ).toEqual({
      size: 24,
      align: 8,
      members: ["i @0", "b @16", "pad 6 @18"],
    });
  });

  it("should name the path through a struct cycle rather than overflow the stack", () => {
    const a = struct("A", p("b", "B"));
    const b = struct("B", p("a", "A"));

    expect(() => layoutOf(a, [a, b], [])).toThrow("Struct cycle: A -> B -> A");
  });

  it("should reject a type nothing declares", () => {
    expect(() => widthOf("Nope" as never, [], [])).toThrow(
      "Unknown type: Nope",
    );
  });

  it("should have no members and no extent when the struct is empty", () => {
    expect(shape(struct("Empty"))).toEqual({ size: 0, align: 1, members: [] });
  });
});

/**
 * The arithmetic above is a model of what a C compiler does. This checks it against one.
 *
 * `structToC` already emits the typedefs the CGo wrapper compiles, so the same text is
 * fed to `cc` inside a program that prints `sizeof`, `_Alignof` and `offsetof` for every
 * field — and any disagreement is a struct the Java binding would have read at the wrong
 * offsets. Skips where there is no compiler; `GENFFI_REQUIRE_COMPILERS=1` makes that a
 * failure instead, as the other two toolchain suites do.
 */
const cc = (() => {
  for (const candidate of [process.env.CC, "cc", "gcc", "clang"].filter(
    Boolean,
  )) {
    try {
      execFileSync(candidate as string, ["--version"], { stdio: "pipe" });
      return candidate as string;
    } catch {
      // next
    }
  }
  return undefined;
})();

const required = process.env.GENFFI_REQUIRE_COMPILERS === "1";

it.runIf(required)("should find a C compiler", () => {
  expect(
    cc,
    "GENFFI_REQUIRE_COMPILERS is set but no cc/gcc/clang was found",
  ).toBeDefined();
});

describe.skipIf(!cc)("against the C compiler", () => {
  const root = mkdtempSync(join(tmpdir(), "genffi-clayout-"));

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const sources = [
    "examples/model.ts",
    "src/go/__tests__/nested.fixtures.ts",
    "src/go/__tests__/arrays.fixtures.ts",
    "src/go/__tests__/int.fixtures.ts",
  ];

  it.each(sources)(
    "should agree with cc about every struct in %s",
    (source) => {
      const api = generateApi(source);
      const layouts = layoutsOf(api.structs, api.enums);

      if (api.structs.length === 0) {
        return;
      }

      const prints = Object.values(layouts).flatMap((layout) => [
        `printf("${layout.name} %zu %zu\\n", sizeof(${layout.name}), _Alignof(${layout.name}));`,
        ...layout.members
          .filter((m) => m.kind !== "padding")
          .map(
            (m) =>
              `printf("${layout.name}.${(m as { name: string }).name} %zu\\n", offsetof(${layout.name}, ${(m as { name: string }).name}));`,
          ),
      ]);

      const program = `#include <stdio.h>
#include <stddef.h>
${api.enums.map(enumToC).join("\n")}
${api.structs.map(structToC).join("\n")}
int main(void) {
  ${prints.join("\n  ")}
  return 0;
}
`;

      const name = source.replaceAll(/[^a-z0-9]/gi, "_");
      const src = join(root, `${name}.c`);
      const bin = join(root, name);

      writeFileSync(src, program);
      execFileSync(cc as string, [src, "-o", bin], { stdio: "pipe" });

      const observed = Object.fromEntries(
        execFileSync(bin, { encoding: "utf8" })
          .trim()
          .split("\n")
          .map((line) => {
            const [key, ...rest] = line.split(" ");
            return [key, rest.map(Number)];
          }),
      );

      for (const layout of Object.values(layouts)) {
        expect(observed[layout.name], `sizeof/alignof ${layout.name}`).toEqual([
          layout.size,
          layout.align,
        ]);

        for (const m of layout.members) {
          if (m.kind === "padding") {
            continue;
          }

          expect(
            observed[`${layout.name}.${m.name}`],
            `${layout.name}.${m.name}`,
          ).toEqual([m.offset]);
        }
      }
    },
  );
});
