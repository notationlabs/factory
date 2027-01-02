import * as v from "valibot";

const UNITS = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000 };

const MIN_MS = UNITS.m;

/** The milliseconds of a timeout, such as `"45m"` or `"100h"`, or undefined if `value` isn't a timeout or is shorter than a minute. */
export const parseTimeout = (value: string): number | undefined => {
  const match = /^([1-9]\d*)([smh])$/.exec(value);
  if (!match) return undefined;
  const ms = Number(match[1]) * UNITS[match[2] as keyof typeof UNITS];
  return ms >= MIN_MS && Number.isSafeInteger(ms) ? ms : undefined;
};

/** The schema of a timeout option, which turns it into milliseconds. Its error starts with `name`. */
export const timeoutOption = (name: string) =>
  v.pipe(
    v.string(),
    v.transform(parseTimeout),
    v.number(`${name} is a number of seconds, minutes or hours, of at least 1 minute, such as "45m" or "48h".`),
  );
