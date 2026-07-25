import ts from "typescript";
import { describe, expect, it } from "vitest";
import { generateJsonSchema } from "../../json-schema/index.ts";
import { generateJsValidators } from "../index.ts";

// resolved against the repo root, which is vitest's root
const fixture = "src/js/__tests__/validators.fixtures.ts";

const schema = generateJsonSchema("test", fixture).obj;
const result = generateJsValidators(schema, "test");
const validator = result.files[0];

const parse = (content: string) =>
  ts.createSourceFile(
    "validate.ts",
    content,
    ts.ScriptTarget.ESNext,
    /* setParentNodes */ true,
  );

describe("generateJsValidators", () => {
  it("should emit a single validator file", () => {
    expect(result.files.map((file) => file.path)).toEqual(["validate.ts"]);
  });

  it("should emit both the per-type validators and the Command dispatcher", () => {
    expect(validator.content).toMatchSnapshot();
  });

  it("should emit a parseable module", () => {
    const { diagnostics } = ts.transpileModule(validator.content, {
      compilerOptions: {
        module: ts.ModuleKind.NodeNext,
        target: ts.ScriptTarget.ESNext,
      },
      reportDiagnostics: true,
    });

    expect(
      (diagnostics || []).map((diagnostic) =>
        ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
      ),
    ).toEqual([]);
  });

  // import *assertions* were replaced by import *attributes*, and the old `assert`
  // spelling is gone from Node — a generated file carrying it dies with
  // `SyntaxError: Unexpected identifier 'assert'` before anything runs. Neither
  // `transpileModule` above nor `node --check` rejects it (only the TS checker and
  // actual evaluation do), so the keyword has to be asserted off the AST.
  it("should import the schema with an import attribute, not an assertion", () => {
    const attributes = parse(validator.content)
      .statements.filter((statement) => ts.isImportDeclaration(statement))
      .map((statement) => statement.attributes)
      .filter((clause) => clause !== undefined);

    expect(attributes).toHaveLength(1);
    expect(attributes.map((clause) => ts.tokenToString(clause.token))).toEqual([
      "with",
    ]);
  });
});
