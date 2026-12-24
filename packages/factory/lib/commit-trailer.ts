import * as v from "valibot";

/** An agent's `commitTrailer`: the trailer that ends each commit it makes, such as `Co-authored-by: Acme Bot <bot@acme.com>`. */
export const commitTrailerSchema = v.pipe(
  v.string(),
  v.regex(/^[A-Za-z0-9][A-Za-z0-9-]*: \S.*$/, 'commitTrailer is one line, as "Key: value", such as "Co-authored-by: Acme Bot <bot@acme.com>".'),
);
