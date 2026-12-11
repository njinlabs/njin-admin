type Field = { key: string; required?: boolean; localized?: boolean };
type Values = Record<string, unknown>;

const isEmpty = (value: unknown) =>
  value === undefined || value === null || value === "";

const asMap = (value: unknown) => (value ?? {}) as Values;

// The server keeps what an update leaves out, so a value that was saved and has been emptied
// since is sent as `null`. `input` is what is about to be sent, `values` what the form holds and
// `saved` the record or group as it was read; there is none for a new record.
export const withCleared = (
  fields: readonly Field[],
  input: Values,
  values: Values,
  saved?: Values,
) => {
  const result = { ...input };

  for (const { key, required, localized } of fields) {
    if (!saved) {
      // Nothing to clear yet: a file picked and removed again is simply not sent.
      if (!localized && !required && result[key] === null) delete result[key];
    } else if (localized) {
      // A language that is not in the form at all (one just removed) is left alone. A required
      // field is sent too, for the server to refuse under its input.
      const held = asMap(values[key]);
      const cleared = Object.entries(asMap(saved[key])).filter(
        ([code, before]) =>
          !isEmpty(before) && code in held && isEmpty(held[code]),
      );

      if (cleared.length > 0) {
        result[key] = {
          ...asMap(result[key]),
          ...Object.fromEntries(cleared.map(([code]) => [code, null])),
        };
      }
    } else if (!required && !isEmpty(saved[key]) && isEmpty(result[key])) {
      result[key] = null;
    }
  }

  return result;
};
