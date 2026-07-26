import { describe, expect, it } from "vitest";
import { constsNs, enumsNs } from "../../common/schema.ts";
import { generateJsonSchema } from "../../json-schema/index.ts";
import {
  type ClassGenerator,
  type ClassGenerators,
  generateJava,
  type Hooks,
} from "../index.ts";

// resolved against the repo root, which is vitest's root
const schema = generateJsonSchema(
  "test",
  "src/java/__tests__/records.fixtures.ts",
);

const pkg = "com.example.model";

// what `generate()` passes: every namespace except the two reserved ones
const dataNs = schema.namespaces.filter(
  (ns) => ns !== constsNs && ns !== enumsNs,
);

const run = (
  suffixNs: string[] = ["Config"],
  additionalClasses: ClassGenerators = [],
  hooks?: Hooks,
) =>
  generateJava(
    "java",
    schema.obj,
    pkg,
    dataNs,
    suffixNs,
    additionalClasses,
    hooks,
  );

const result = run();
const fileOf = (name: string) =>
  result.files.find((file) => file.path === `com/example/model/${name}.java`)
    ?.content as string;

/** The parameter list of a `record X(…)` header, whitespace collapsed. */
const componentsOf = (name: string) =>
  fileOf(name)
    .match(/public record \w+\(([^)]*)\)/)?.[1]
    .replace(/\s+/g, " ")
    .trim();

describe("generateJava", () => {
  it("should emit one file per data type plus Identifiers, under the package path", () => {
    expect(result.name).toBe("java");
    expect(result.files.map((file) => file.path)).toEqual([
      "com/example/model/OpenStore.java",
      "com/example/model/CloseStore.java",
      "com/example/model/Ping.java",
      "com/example/model/Base.java",
      "com/example/model/StoreConfig.java",
      "com/example/model/DaemonConfig.java",
      "com/example/model/Identifiers.java",
    ]);
  });

  // `Consts` and `Enums` are rendered into `Identifiers`, never as records of their own.
  it("should not emit a class for a member of a reserved namespace", () => {
    expect(fileOf("Version")).toBeUndefined();
    expect(fileOf("LogLevel")).toBeUndefined();
  });

  // The whole point of `classSuffixes`: `Config.Store` is `StoreConfig` in Java, and the
  // suffix has to follow the type through every `$ref` that names it, not just its own
  // declaration. `Base` shows the `name !== ns` guard — `Command.Base` in a suffixed
  // `Command` would stay `Base`, never `BaseCommand`.
  it("should suffix a class with its namespace when asked", () => {
    expect(fileOf("StoreConfig")).toContain("public record StoreConfig(");
    expect(componentsOf("DaemonConfig")).toContain("StoreConfig primary");
    expect(componentsOf("DaemonConfig")).toContain(
      "java.util.List<StoreConfig> stores",
    );
  });

  it("should leave the class unsuffixed when its namespace is not listed", () => {
    const plain = run([]);
    const names = plain.files.map((file) => file.path);

    expect(names).toContain("com/example/model/Store.java");
    expect(names).not.toContain("com/example/model/StoreConfig.java");
  });
});

describe("generateDataRecord", () => {
  it("should map every scalar and container shape", () => {
    expect(componentsOf("DaemonConfig")).toBe(
      "String host, Double port, Integer workers, Long capacity, " +
        "Boolean debug, java.util.List<String> tags, " +
        "java.util.Map<String, Object> labels, StoreConfig primary, " +
        "java.util.List<StoreConfig> stores",
    );
  });

  it("should reference an enum through the Identifiers interface", () => {
    expect(componentsOf("StoreConfig")).toContain("Identifiers.LogLevel level");
  });

  it("should wrap an @optional property in java.util.Optional", () => {
    expect(componentsOf("StoreConfig")).toContain(
      "java.util.Optional<String> label",
    );
    // the `$ref` form takes a different branch of `getType` than the scalar one
    expect(componentsOf("StoreConfig")).toContain(
      "java.util.Optional<Identifiers.LogLevel> fallback",
    );
  });

  // Both are documented model keywords (`docs/model-contract.md`) that nothing exercised
  // before. Each makes the property a const — an accessor rather than a component — but
  // for different reasons: `@hide` by the keyword, `Consts.Version` by where its `$ref`
  // points.
  it("should render @hide as a null accessor", () => {
    expect(componentsOf("StoreConfig")).not.toContain("secret");
    expect(fileOf("StoreConfig")).toContain(
      "public String secret() {\n  return null;\n}",
    );
  });

  it("should render a reference into Consts as an Identifiers accessor", () => {
    expect(componentsOf("StoreConfig")).not.toContain("version");
    expect(fileOf("StoreConfig")).toContain(
      "public String version() {\n  return Identifiers.Version;\n}",
    );
  });

  it("should apply a @default in the canonical constructor, not the header", () => {
    expect(componentsOf("StoreConfig")).toContain("Boolean enabled");
    expect(fileOf("StoreConfig")).toContain(
      "this.enabled = java.util.Objects.requireNonNullElse(enabled,true);",
    );
    expect(fileOf("StoreConfig")).toContain("this.src = src;");
  });

  // A const property is not a constructor parameter: it is a fixed accessor, which is
  // what lets the discriminator be both readable and unforgeable.
  it("should lift a const property out of the components into an accessor", () => {
    expect(componentsOf("OpenStore")).toBe("String src");
    expect(fileOf("OpenStore")).toContain(
      'public String kind() {\n  return "OpenStore";\n}',
    );
  });

  it("should implement the namespace interface when there is one", () => {
    expect(fileOf("OpenStore")).toContain(") implements Base {");
    expect(fileOf("StoreConfig")).not.toContain("implements");
  });
});

describe("generateInterface", () => {
  const base = () => fileOf("Base");

  it("should declare the discriminated union for Jackson", () => {
    expect(base()).toContain(
      "import shadow.com.fasterxml.jackson.annotation.JsonSubTypes;",
    );
    expect(base()).toContain(
      '@JsonTypeInfo(use = JsonTypeInfo.Id.NAME, include = JsonTypeInfo.As.EXISTING_PROPERTY, property = "kind", visible = true)',
    );
  });

  // One entry per implementation, named by that implementation's own const value —
  // which is read off the schema, not off the class name.
  it("should list every subtype with the value of its discriminator", () => {
    for (const [cls, name] of [
      ["OpenStore", "OpenStore"],
      ["CloseStore", "CloseStore"],
      ["Ping", "Ping"],
    ]) {
      expect(base()).toContain(
        `@JsonSubTypes.Type(value = ${cls}.class, name = "${name}"),`,
      );
    }
  });

  it("should declare the interface's own properties as accessors", () => {
    expect(base()).toContain("public interface Base {");
    expect(base()).toContain("String kind();");
  });
});

describe("generateIdentifiersClass", () => {
  it("should render Consts as fields and Enums as nested enums", () => {
    expect(fileOf("Identifiers")).toContain("public interface Identifiers {");
    expect(fileOf("Identifiers")).toContain('String Version = "1";');
    expect(fileOf("Identifiers")).toContain("enum LogLevel { DEBUG, ERROR };");
  });
});

describe("additional classes", () => {
  const extra: ClassGenerator[] = [
    { name: "Raw", pkg: "com.example.extra", codeOrGenerator: "// verbatim" },
    {
      name: "Made",
      pkg: "com.example.extra",
      codeOrGenerator: (name, pkg) => `package ${pkg}; // ${name}`,
    },
  ];

  it("should append both the verbatim and the generated form", () => {
    const files = run(["Config"], extra).files.slice(-2);

    expect(files).toEqual([
      { path: "com/example/extra/Raw.java", content: "// verbatim" },
      {
        path: "com/example/extra/Made.java",
        content: "package com.example.extra; // Made",
      },
    ]);
  });

  // The thunk form exists so a consumer can register classes that depend on what the
  // hooks below collected while the namespaces were walked.
  it("should accept a thunk, called after the model classes are emitted", () => {
    const files = run(["Config"], () => extra).files;

    expect(files.at(-1)?.path).toBe("com/example/extra/Made.java");
  });
});

describe("hooks", () => {
  it("should report each data namespace and its interface, and each class", () => {
    const namespaces: unknown[][] = [];
    const classes: unknown[][] = [];

    run(["Config"], [], {
      onNamespace: (ns, nsInterface) => {
        namespaces.push([ns, nsInterface]);
      },
      onClass: (ns, name) => {
        classes.push([ns, name]);
      },
    });

    // the reserved namespaces short-circuit before the hook
    expect(namespaces).toEqual([
      ["Command", "Base"],
      ["Config", undefined],
    ]);
    expect(classes).toEqual([
      ["Command", "OpenStore"],
      ["Command", "CloseStore"],
      ["Command", "Ping"],
      ["Config", "StoreConfig"],
      ["Config", "DaemonConfig"],
    ]);
  });
});

// Both assertions pin *broken* output. Update them when the emitter is fixed rather
// than adjusting the emitter to them.
describe("known defects (#58, #59)", () => {
  // #58. The comma is decided by `i <= Object.keys(properties).length - 1`, which counts
  // the const properties the loop then skips — so it only lands correctly when every
  // const comes first. `Ping` declares `kind` last and gets `record Ping(String at,)`,
  // which is a syntax error: Java record headers take no trailing comma. Both the header
  // and the canonical constructor are affected.
  it("should emit a trailing comma when a const property is declared last", () => {
    expect(componentsOf("Ping")).toBe("String at,");
    expect(fileOf("Ping")).toContain("public Ping(\n  String at,\n) {");
  });

  // #59, the Java half of #56: the default is emitted as the bare JSON literal, so an
  // `int` literal lands against a `Double` component. `enabled` is fine only because a
  // boolean literal boxes to the component's own type.
  it("should emit a numeric default untyped", () => {
    expect(componentsOf("DaemonConfig")).toContain("Double port");
    expect(fileOf("DaemonConfig")).toContain(
      "this.port = java.util.Objects.requireNonNullElse(port,8080);",
    );
  });
});

describe("the generated package", () => {
  it("should match the snapshot", () => {
    expect(
      result.files
        .map((file) => `----- ${file.path}\n${file.content}`)
        .join(""),
    ).toMatchSnapshot();
  });
});
