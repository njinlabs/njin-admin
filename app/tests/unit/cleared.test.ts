import { describe, expect, test } from "bun:test";
import { toForm, toInput, transformSchema } from "@njinlabs/njin-admin/sdk";
import z from "zod";
import { withCleared } from "../../src/lib/cleared";
import { withoutEmpty } from "../../src/lib/localized";

const one = (renderAs: string, extra: object = {}) => ({
  renderAs,
  label: renderAs,
  type: "string",
  ...extra,
});
const perLanguage = (renderAs: string) => ({
  type: "object",
  propertyNames: { type: "string" },
  additionalProperties: one(renderAs, { localized: true }),
  localized: true,
  label: renderAs,
});

const schema = transformSchema(
  z.fromJSONSchema({
    type: "object",
    properties: {
      cover: one("file"),
      note: one("text"),
      thumbnail: perLanguage("file"),
      title: perLanguage("text"),
    },
    required: ["title"],
  } as never) as z.ZodObject,
);
const form = toForm(schema);

// The same steps as the content form takes before it sends.
const send = (values: object, saved?: Record<string, unknown>) => {
  const parsed = schema.parse(values) as Record<string, unknown>;
  const input = toInput(form, {
    ...parsed,
    thumbnail: withoutEmpty(parsed.thumbnail),
    title: withoutEmpty(parsed.title),
  });

  return withCleared(form, input, parsed, saved);
};

const saved = {
  cover: { id: "f1" },
  note: "catatan",
  thumbnail: { id: { id: "f1" }, en: { id: "f2" } },
  title: { id: "Halo", en: "Hello" },
};

describe("what is sent for an emptied field", () => {
  test("is null, per language too", () => {
    const sent = send(
      {
        cover: null,
        note: "",
        thumbnail: { id: { id: "f1" }, en: null },
        title: { id: "Halo", en: "Hello" },
      },
      saved,
    );

    expect(sent.cover).toBeNull();
    expect(sent.note).toBeNull();
    expect(sent.thumbnail).toEqual({ id: "f1", en: null });
    expect(sent.title).toEqual({ id: "Halo", en: "Hello" });
  });

  test("includes a required text of one language, for the server to refuse", () => {
    const sent = send({ ...saved, title: { id: "Halo", en: "" } }, saved);

    expect(sent.title).toEqual({ id: "Halo", en: null });
  });

  test("is nothing for a language that is no longer in the form", () => {
    const sent = send(
      { ...saved, thumbnail: { id: { id: "f1" } }, title: { id: "Halo" } },
      saved,
    );

    expect(sent.thumbnail).toEqual({ id: "f1" });
    expect(sent.title).toEqual({ id: "Halo" });
  });

  test("is nothing for what was never filled in", () => {
    const sent = send(
      { note: "", thumbnail: { en: undefined }, title: { id: "Halo" } },
      { title: { id: "Halo" } },
    );

    expect(sent.note).toBeUndefined();
    expect(sent.thumbnail).toEqual({});
  });

  test("is left out of a new record", () => {
    const sent = send({ cover: null, title: { id: "Halo" } });

    expect("cover" in sent).toBe(false);
  });
});
