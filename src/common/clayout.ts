import type { BasicType, StructType, Type } from "./api.ts";
import { needsLength } from "./lang.ts";

/**
 * Where every field of a generated C struct actually sits.
 *
 * The CGo wrapper never has to know this — it writes `C.StoreCfg{…}` and lets the C
 * compiler place the fields. Anything reading the same struct from outside C does have to
 * know it, and Java's `MemoryLayout.structLayout` places members **back to back with no
 * padding at all**: hand it the field list from `structToC` and a struct with mixed widths
 * reads garbage from the second field onwards, silently and only at runtime.
 *
 * So the padding the C compiler inserts is computed here and emitted explicitly.
 *
 * The rules are the same on every platform genffi supports — System V AMD64, AArch64
 * AAPCS and Windows x64 agree on all of them:
 *
 * - a member sits at the next offset that is a multiple of its own alignment
 * - the struct's alignment is the largest of its members'
 * - the struct's size is rounded up to that alignment, so an array of them stays aligned
 *
 * 32-bit targets are **not** covered: pointers and `size_t` are assumed to be 8 bytes.
 * See `docs/guide/known-limitations.md`.
 */

type Width = { size: number; align: number };

const POINTER: Width = { size: 8, align: 8 };

/** `size_t`, as emitted by `propToC` for a length companion. */
const SIZE_T: Width = { size: 8, align: 8 };

/**
 * Matches `cTypeMapping` in `c.ts`: `short`, `double`, `long long`, `int`, `char*`.
 * A `boolean` is a `short` rather than a `_Bool`, so it is two bytes, not one.
 */
const scalars: Record<BasicType, Width> = {
  boolean: { size: 2, align: 2 },
  number: { size: 8, align: 8 },
  bigint: { size: 8, align: 8 },
  int: { size: 4, align: 4 },
  string: POINTER,
  Uint8Array: POINTER,
  void: { size: 0, align: 1 },
};

/**
 * A C `enum` with no explicit width is `int` on GCC, Clang and MSVC alike, absent
 * `-fshort-enums`. genffi never emits an enumerator that would widen one.
 */
const ENUM: Width = { size: 4, align: 4 };

export type Member =
  /** A declared property. */
  | {
      kind: "field";
      name: string;
      type: Type;
      offset: number;
      size: number;
      align: number;
    }
  /** The `<name>_length` companion a length-carrying property drags along. */
  | {
      kind: "length";
      name: string;
      offset: number;
      size: number;
      align: number;
    }
  /** Alignment fill. Never appears in the source; has to appear in the Java layout. */
  | { kind: "padding"; offset: number; size: number };

export type Layout = {
  name: string;
  size: number;
  align: number;
  /** In C order, padding included, so the list can be emitted verbatim. */
  members: Member[];
};

const align = (offset: number, to: number): number =>
  to <= 1 ? offset : Math.ceil(offset / to) * to;

/** The size and alignment of one C field of `type`. Arrays and strings are pointers. */
export const widthOf = (
  type: Type,
  structs: StructType[],
  enums: StructType[],
  seen: string[] = [],
): Width => {
  if (type.endsWith("[]")) {
    return POINTER;
  }

  if (Object.hasOwn(scalars, type)) {
    return scalars[type as BasicType];
  }

  if (enums.some((e) => e.name === type)) {
    return ENUM;
  }

  const struct = structs.find((s) => s.name === type);

  if (!struct) {
    throw new Error(`Unknown type: ${type}`);
  }

  // Nested structs cross by value, so their extent is part of ours. A cycle would be
  // infinite in C too — `struct A { struct A a; }` does not compile — but it reaches here
  // as a stack overflow with no clue in it, so name the path instead.
  if (seen.includes(type)) {
    throw new Error(`Struct cycle: ${[...seen, type].join(" -> ")}`);
  }

  const inner = layoutOf(struct, structs, enums, [...seen, type]);

  return { size: inner.size, align: inner.align };
};

export const layoutOf = (
  struct: StructType,
  structs: StructType[],
  enums: StructType[],
  seen: string[] = [struct.name],
): Layout => {
  const members: Member[] = [];
  let offset = 0;
  let worst = 1;

  const place = (member: (at: number) => Member, width: Width) => {
    const at = align(offset, width.align);

    if (at > offset) {
      members.push({ kind: "padding", offset, size: at - offset });
    }

    members.push(member(at));
    offset = at + width.size;
    worst = Math.max(worst, width.align);
  };

  for (const p of struct.properties) {
    const width = widthOf(p.type, structs, enums, seen);

    place(
      (at) => ({
        kind: "field",
        name: p.name,
        type: p.type,
        offset: at,
        size: width.size,
        align: width.align,
      }),
      width,
    );

    // `propToC` writes `T x; size_t x_length` as one property, so the layout has to too.
    if (needsLength(p.type)) {
      place(
        (at) => ({
          kind: "length",
          name: `${p.name}_length`,
          offset: at,
          size: SIZE_T.size,
          align: SIZE_T.align,
        }),
        SIZE_T,
      );
    }
  }

  // Tail padding, so `sizeof` is a multiple of the alignment and `T[]` strides correctly.
  const size = align(offset, worst);

  if (size > offset) {
    members.push({ kind: "padding", offset, size: size - offset });
  }

  return { name: struct.name, size, align: worst, members };
};

/** Every struct's layout, keyed by name — what an emitter walking `api.structs` wants. */
export const layoutsOf = (
  structs: StructType[],
  enums: StructType[],
): Record<string, Layout> =>
  Object.fromEntries(structs.map((s) => [s.name, layoutOf(s, structs, enums)]));

/**
 * Structs ordered so that a by-value member is always declared before the struct holding
 * it. Java initializes `static final` fields in textual order, so a `GroupLayout` naming
 * another one that has not run yet reads `null` — a `NullPointerException` during class
 * initialization, with nothing in the message about layouts. Source order is whatever the
 * definitions file happened to use, so it cannot be relied on.
 */
export const containmentOrder = (structs: StructType[]): StructType[] => {
  const byName = new Map(structs.map((s) => [s.name, s]));
  const ordered: StructType[] = [];
  const done = new Set<string>();

  const visit = (s: StructType, seen: string[]) => {
    if (done.has(s.name)) {
      return;
    }
    if (seen.includes(s.name)) {
      throw new Error(`Struct cycle: ${[...seen, s.name].join(" -> ")}`);
    }

    // Only a *by-value* member forces an order. An array field is a pointer, so it needs
    // no layout of its own and cannot create a dependency.
    for (const p of s.properties) {
      const inner = p.type.endsWith("[]") ? undefined : byName.get(p.type);

      if (inner) {
        visit(inner, [...seen, s.name]);
      }
    }

    done.add(s.name);
    ordered.push(s);
  };

  for (const s of structs) {
    visit(s, []);
  }

  return ordered;
};
