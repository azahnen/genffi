import type { File } from "../common/io.ts";

/**
 * Jackson, stubbed to the declared shape of what the generated Java touches — enough to
 * compile it, which is what is under test. No consumer of this repository has the real jar
 * on a classpath.
 *
 * The *package* is the point: it is `java.jacksonPkg` (#18), and both halves of the Java
 * target read the same setting — the records for `@JsonSubTypes`, the binding for
 * `ObjectMapper`. A case whose stub package and configured package disagreed would fail to
 * compile, which is exactly the assertion.
 *
 * Shared by `java-compile.test.ts` (the records) and `ffm-compile.test.ts` (the binding),
 * because a second copy is how the two would come to stub different shapes.
 */
export const jacksonStubs = (jacksonPkg: string): File[] => {
  const annotations = `${jacksonPkg.replaceAll(".", "/")}/annotation`;
  const databind = `${jacksonPkg.replaceAll(".", "/")}/databind`;
  const jdk8 = `${jacksonPkg.replaceAll(".", "/")}/datatype/jdk8`;

  return [
    {
      path: `${annotations}/JsonTypeInfo.java`,
      content: `package ${jacksonPkg}.annotation;

public @interface JsonTypeInfo {
  enum Id { NAME }
  enum As { EXISTING_PROPERTY }
  Id use();
  As include();
  String property();
  boolean visible() default false;
}
`,
    },
    {
      path: `${annotations}/JsonSubTypes.java`,
      content: `package ${jacksonPkg}.annotation;

public @interface JsonSubTypes {
  @interface Type {
    Class<?> value();
    String name();
  }
  Type[] value();
}
`,
    },
    {
      path: `${annotations}/JsonInclude.java`,
      content: `package ${jacksonPkg}.annotation;

public @interface JsonInclude {
  enum Include { NON_ABSENT }
}
`,
    },
    {
      path: `${databind}/Module.java`,
      content: `package ${jacksonPkg}.databind;

public abstract class Module {}
`,
    },
    {
      path: `${jdk8}/Jdk8Module.java`,
      content: `package ${jacksonPkg}.datatype.jdk8;

public class Jdk8Module extends ${jacksonPkg}.databind.Module {}
`,
    },
    {
      // The three setters `Ffi.JSON` chains at construction, returning the mapper as the
      // real ones do. Then only the two methods `Ffi.json$write` / `json$read` call, both
      // declared to throw — the generated code catches `Exception`, and a stub that threw nothing
      // would make `catch (Exception e)` unreachable and the binding fail to compile
      // under `-Xlint:all -Werror`. The real `writeValueAsBytes` throws
      // `JsonProcessingException` and `readValue` adds `IOException`; `Exception` covers
      // both without stubbing the hierarchy.
      path: `${databind}/ObjectMapper.java`,
      content: `package ${jacksonPkg}.databind;

public class ObjectMapper {
  public ObjectMapper setSerializationInclusion(
      ${jacksonPkg}.annotation.JsonInclude.Include include) {
    return this;
  }

  public ObjectMapper registerModule(Module module) {
    return this;
  }

  public ObjectMapper setDefaultMergeable(Boolean mergeable) {
    return this;
  }

  public byte[] writeValueAsBytes(Object value) throws Exception {
    throw new UnsupportedOperationException("stub");
  }

  public <T> T readValue(byte[] src, Class<T> type) throws Exception {
    throw new UnsupportedOperationException("stub");
  }
}
`,
    },
  ];
};
