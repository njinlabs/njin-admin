import z from "zod";

export type Form = {
  key: string;
  label: string;
  type:
    | "array"
    | "datepicker"
    | "numeric"
    | "object"
    | "select"
    | "file"
    | "multi_file"
    | "relation"
    | "multi_relation"
    | "text"
    | "email"
    | "richtext"
    | "boolean";
  members?: Form[];
  element?: Omit<Form, "key">;
  options?: Readonly<Record<string, unknown>>;
  model?: string;
  labelKey?: string;
  unique?: boolean;
  // The server will refuse the field left empty: not optional, not nullable and with no default.
  required?: boolean;
  // The field may be null: an empty one is sent as null rather than left out.
  nullable?: boolean;
  // How many elements an array may hold (`minItems`/`maxItems` of the JSON schema).
  minItems?: number;
  maxItems?: number;
  // A field of a model with i18n that has a value per language. `type` and the rest describe the
  // value of one language; the field itself is a map of locale to that value.
  localized?: boolean;
  // Set by the server's `plugin(type, [name, options])`: the input is drawn by the renderer a
  // plugin registered under `name` ("reports:slugify"). `type` stays the base type's, so the
  // schema and the validation are the base type's too, and it is what draws the field when no
  // renderer is registered under that name.
  plugin?: { name: string; options?: unknown };
};

// `plugin` travels as a pair, [name, options], because that is how the meta is written on the server.
const pluginOf = (meta: object): Form["plugin"] => {
  const { plugin } = meta as { plugin?: unknown };

  return Array.isArray(plugin) && typeof plugin[0] === "string"
    ? { name: plugin[0], options: plugin[1] }
    : undefined;
};

// `z.fromJSONSchema` reads `anyOf: [X, { type: "null" }]`, which is how a nullable field is written,
// as a union rather than a ZodNullable. This is the X of such a union, if the type is one.
const nullableInner = (value: z.ZodType): z.ZodType | undefined => {
  if (!(value instanceof z.ZodUnion)) return undefined;

  const options = value.options as z.ZodType[];
  const rest = options.filter((option) => !(option instanceof z.ZodNull));

  return options.length === 2 && rest.length === 1 ? rest[0] : undefined;
};

const unwrap = (value: z.ZodType) => {
  let currentType = value;
  let isOptional = false;
  let isNullable = false;

  while (
    currentType instanceof z.ZodOptional ||
    currentType instanceof z.ZodNullable ||
    nullableInner(currentType)
  ) {
    if (currentType instanceof z.ZodOptional) {
      currentType = currentType.unwrap() as z.ZodType;
      isOptional = true;
    } else if (currentType instanceof z.ZodNullable) {
      currentType = currentType.unwrap() as z.ZodType;
      isNullable = true;
    } else {
      currentType = nullableInner(currentType) as z.ZodType;
      isNullable = true;
    }
  }

  // `withMeta` is where `z.fromJSONSchema` actually registers metadata (it wraps
  // a field with `.default()` *before* attaching meta), so `.meta()` must be
  // called there. `type` peels that default wrapper too, for structural checks
  // like `.type === "enum"` / `instanceof z.ZodObject`.
  const withMeta = currentType;
  const type =
    withMeta instanceof z.ZodDefault
      ? (withMeta.unwrap() as z.ZodType)
      : withMeta;

  return { type, withMeta, isOptional, isNullable };
};

const textTypes = ["text", "email", "richtext", "datepicker"];

// What `Form.required` says, read from the wrappers around a field.
const isRequired = (value: z.ZodType) => {
  const { withMeta, isOptional, isNullable } = unwrap(value);

  return !isOptional && !isNullable && !(withMeta instanceof z.ZodDefault);
};

const extractId = (val: unknown): unknown => {
  // Ids are plain strings (a UUID, or what the adapter makes). A picked record comes back as
  // an object with an id, and a link is written as just that id.
  if (
    val &&
    typeof val === "object" &&
    "id" in (val as Record<string, unknown>) &&
    (val as Record<string, unknown>).id != null
  ) {
    return String((val as Record<string, unknown>).id);
  }

  return val;
};

const rewrap = (
  schema: z.ZodType,
  withMeta: z.ZodType,
  isNullable: boolean,
  isOptional: boolean,
  // Relation/file fields flatten their original value shape down to a plain id string
  // (see transformSchema below) — their own `.default()` value needs the same treatment,
  // so callers pass `extractId`-shaped mappers here instead of forwarding it as-is.
  mapDefault: (val: unknown) => unknown = (val) => val,
): z.ZodType => {
  let result = schema;

  if (withMeta instanceof z.ZodDefault) {
    const defaultValue = mapDefault((withMeta as any)._zod.def.defaultValue);
    // `.default()` returns a brand-new ZodDefault instance — zod's `.meta()` registry
    // is keyed by schema identity, not inherited through wrapping, so the meta already
    // attached to `schema` (by transformType/transformSchema, right before calling here)
    // would otherwise vanish. `withMeta` is the pre-transform node, which `unwrap()`
    // guarantees already carries the correct meta (see its own comment) — re-read it
    // and re-attach after wrapping so toForm()/getDefaultValues() can still find it.
    const meta = (withMeta as any).meta?.();
    result = result.default(defaultValue);
    if (meta) result = result.meta(meta);
  }

  if (isNullable) result = result.nullable();
  if (isOptional) result = result.optional();

  return result;
};

// Recurses into plain `object`/`array` fields so relation/file fields nested inside
// them (e.g. an array-of-objects member, per `ArrayForm`) also get their ids extracted
// before submit — `transformSchema`'s own loop only walks the top-level shape. Each
// field's own meta (label/renderAs) is re-attached since rebuilding the schema drops it.
// What an array was told about its length (.min(), .max()). A rebuilt array starts without it,
// so it is carried over, or the rebuilt one would accept what the server refuses.
const checksOf = (schema: z.ZodType) => (schema as any)._zod.def.checks ?? [];

const lengthLimits = (schema: z.ZodType) => {
  const limits: { minItems?: number; maxItems?: number } = {};

  for (const check of checksOf(schema)) {
    const { check: kind, minimum, maximum } = check._zod.def;
    if (kind === "min_length") limits.minItems = minimum;
    if (kind === "max_length") limits.maxItems = maximum;
  }

  return limits;
};

const transformType = (type: z.ZodType): z.ZodType => {
  const { type: inner, withMeta, isOptional, isNullable } = unwrap(type);
  const meta = (withMeta as any).meta?.();

  if (inner instanceof z.ZodObject) {
    const transformed = meta
      ? transformSchema(inner).meta(meta)
      : transformSchema(inner);
    return rewrap(transformed, withMeta, isNullable, isOptional);
  }

  if (inner instanceof z.ZodArray) {
    const elementTransformed = transformType(inner.element as z.ZodType);
    const rebuilt = z.array(elementTransformed).check(...checksOf(inner));
    const arrayTransformed = meta ? rebuilt.meta(meta) : rebuilt;
    return rewrap(arrayTransformed, withMeta, isNullable, isOptional);
  }

  return type;
};

// What a localized field is: a map of locale to the value of one language. z.fromJSONSchema reads
// it as an object whose catchall is the schema of one language, and the rebuilt one (below) as a
// record; either way this is the schema of one language.
const perLocaleOf = (value: z.ZodType): z.ZodType | undefined =>
  value instanceof z.ZodRecord
    ? (value.valueType as z.ZodType)
    : (value as any)._zod.def.out?._zod.def.catchall;

// `perLocale`: the value of one language of a localized field. A language left empty is dropped
// before it is sent, so it is not held to the field being required.
const transformField = (value: z.ZodType, perLocale = false): z.ZodType => {
  const { type: original, withMeta, isOptional, isNullable } = unwrap(value);

  const meta = (withMeta as any).meta?.();

  // Each language is a field of its own, so a file picked in one is reduced to its id like any
  // other, and the map is rebuilt around that.
  const ofLocale = meta?.localized && perLocaleOf(original);
  if (ofLocale) {
    const language = transformField(ofLocale, true);
    // The form is validated before the empty languages are dropped, and an input nothing was
    // written in holds undefined (null once cleared). A field nobody has to fill takes both.
    return rewrap(
      z
        .record(z.string(), isRequired(value) ? language : language.nullish())
        .meta(meta),
      withMeta,
      isNullable,
      isOptional,
    );
  }

  if (meta?.renderAs === "relation" || meta?.renderAs === "file") {
    // The submitted value must always end up a plain id string regardless of how the
    // backend declared the field (nested object vs. already a string) — `z.preprocess`
    // coerces the raw picked value *before* validating it against the final target type,
    // unlike `.transform()` which validates the raw input against the original type first.
    const finalField: z.ZodType = z
      .preprocess((val) => (val ? extractId(val) : val), z.string())
      .meta(meta);

    // Clearing an optional link sends null, since leaving it out would keep the old one.
    return rewrap(
      finalField,
      withMeta,
      isNullable || isOptional,
      isOptional,
      extractId,
    );
  }

  if (meta?.renderAs === "multi_relation" || meta?.renderAs === "multi_file") {
    const finalField: z.ZodType = z
      .preprocess(
        (val) => (Array.isArray(val) ? val.map(extractId) : val),
        z.array(z.string()).check(...checksOf(original)),
      )
      .meta(meta);

    return rewrap(finalField, withMeta, isNullable, isOptional, (val) =>
      Array.isArray(val) ? val.map(extractId) : val,
    );
  }

  // An emptied number or date input holds null: react-hook-form takes undefined as "never set"
  // and would show the saved value again.
  if (meta?.renderAs === "numeric" || meta?.renderAs === "datepicker") {
    const filled =
      meta.renderAs === "datepicker" && !perLocale && isRequired(value)
        ? (original as z.ZodString).min(1, "Required")
        : original;
    const field = z
      .preprocess(
        (val) => (val === null ? undefined : val),
        isOptional ? filled.optional() : filled,
      )
      .meta(meta);

    return rewrap(field, withMeta, isNullable, isOptional);
  }

  // A text the server needs must not be left empty: "" is not a value for it.
  if (
    !perLocale &&
    original instanceof z.ZodString &&
    textTypes.includes(meta?.renderAs) &&
    isRequired(value)
  ) {
    return original.min(1, "Required").meta(meta);
  }

  return transformType(value);
};

export const transformSchema = (
  existingSchema: z.ZodObject<any>,
): z.ZodObject<any> =>
  z.object(
    Object.fromEntries(
      Object.entries(existingSchema.shape).map(([key, value]) => [
        key,
        transformField(value as z.ZodType),
      ]),
    ),
  );

const parseArray = (input: z.ZodArray) => {
  const { type: elementType, withMeta } = unwrap(input.element as z.ZodType);
  const meta: { label: string; renderAs: Form["type"] } = (
    withMeta as any
  ).meta() as any;
  const form: Form["element"] = {
    type: meta.renderAs,
    label: meta.label,
  };

  if (elementType.type === "array") {
    form.element = parseArray(elementType as z.ZodArray);
    Object.assign(form, lengthLimits(elementType));
  } else if (elementType.type === "object") {
    form.members = toForm(elementType as z.ZodObject);
  }

  return form;
};

// What one language of a localized field holds when nothing was written in it: its own default, or
// undefined. A settings group is read with every language filled in this way, so a language only
// has something of its own when its value differs from this.
export const localizedDefault = (
  input: z.ZodObject<any>,
  key: string,
): unknown => {
  const raw = input.shape[key] as z.ZodType | undefined;
  const perLocale = raw && perLocaleOf(unwrap(raw).type);
  const parsed = perLocale?.safeParse(undefined);

  return parsed?.success ? parsed.data : undefined;
};

export const getDefaultValues = (
  input: z.ZodObject<any>,
): Record<string, unknown> => {
  const defaults: Record<string, unknown> = {};

  for (const [key, rawValue] of Object.entries(input.shape)) {
    const { type, withMeta } = unwrap(rawValue as z.ZodType);

    if (withMeta instanceof z.ZodDefault) {
      const defaultValue = (withMeta as any)._zod.def.defaultValue;
      defaults[key] =
        typeof defaultValue === "function" ? defaultValue() : defaultValue;
    } else if (type.type === "object") {
      const nested = getDefaultValues(type as z.ZodObject<any>);
      if (Object.keys(nested).length) defaults[key] = nested;
    }
  }

  return defaults;
};

const toField = (key: string, rawValue: z.ZodType): Form => {
  const { type: value, withMeta } = unwrap(rawValue);
  const required = isRequired(rawValue);
  const nullable = unwrap(rawValue).isNullable;
  const meta: {
    label: string;
    renderAs: Form["type"];
    model?: string;
    labelKey?: string;
    unique?: boolean;
  } = (withMeta as any).meta() as any;

  // A localized field is a map of locale to value (`{ id: "...", en: "..." }`). z.fromJSONSchema
  // reads it as an object whose catchall is the schema of one language: that schema says how to
  // draw a language, the map only names the field.
  const perLocale =
    (meta as { localized?: boolean }).localized && perLocaleOf(value);
  if (perLocale) {
    return {
      ...toField(key, perLocale),
      label: meta.label,
      localized: true,
      required,
      nullable,
      plugin: pluginOf(meta) ?? toField(key, perLocale).plugin,
    };
  }

  const form: Form = {
    type: meta.renderAs,
    label: meta.label,
    key,
    unique: meta.unique,
    required,
    nullable,
    plugin: pluginOf(meta),
  };

  if (
    value.type === "object" &&
    form.type !== "relation" &&
    form.type !== "file"
  ) {
    form.members = toForm(value as z.ZodObject);
  } else if (
    value.type === "array" &&
    meta.renderAs !== "multi_relation" &&
    meta.renderAs !== "multi_file"
  ) {
    form.element = parseArray(value as z.ZodArray);
    Object.assign(form, lengthLimits(value));
  } else if (value.type === "enum") {
    form.options = (value as z.ZodEnum).enum;
  } else if (form.type === "relation" || form.type === "multi_relation") {
    form.model = meta.model;
    form.labelKey = meta.labelKey;
  }

  return form;
};

export const toForm = <const T extends Readonly<{ [x: string]: z.ZodType }>>(
  input: z.ZodObject<T>,
) =>
  Object.entries(input.shape).map(([key, rawValue]) =>
    toField(key, rawValue as z.ZodType),
  );

// What is sent for the values of a form: a text left empty is not "" but nothing (or null where the
// field may be null, which also clears it on the server). A field with a value per language is
// left to its own caller, which drops the languages that are empty.
export const toInput = (
  form: readonly Pick<
    Form,
    "key" | "type" | "nullable" | "members" | "localized" | "element"
  >[],
  values: Record<string, unknown>,
): Record<string, unknown> => {
  const result = { ...values };

  for (const item of form) {
    const value = result[item.key];
    if (item.localized || value === undefined) continue;

    if (textTypes.includes(item.type) && value === "") {
      if (item.nullable) result[item.key] = null;
      else delete result[item.key];
    } else if (item.type === "object" && item.members && isRecord(value)) {
      result[item.key] = toInput(item.members, value);
    } else if (item.type === "array" && Array.isArray(value)) {
      result[item.key] = value.map((element) =>
        cleanElement(item.element, element),
      );
    }
  }

  return result;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

// An array element has no key to drop, so an empty text stays what it is; only the objects inside
// are cleaned.
const cleanElement = (
  element: Omit<Form, "key"> | undefined,
  value: unknown,
): unknown => {
  if (element?.type === "object" && element.members && isRecord(value)) {
    return toInput(element.members, value);
  }
  if (element?.type === "array" && Array.isArray(value)) {
    return value.map((inner) => cleanElement(element.element, inner));
  }

  return value;
};
