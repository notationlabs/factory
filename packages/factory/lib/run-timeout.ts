const UNITS = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000 };

const MIN_MS = UNITS.m;

/** A run's reply and token tickets last 24 hours from its dispatch, so this leaves time for the run to wait in the queue. */
const MAX_MS = 12 * UNITS.h;

/** The milliseconds of a container's `runTimeout`, such as `"45m"` or `"4h"`, or undefined if it isn't one from 1 minute to 12 hours. */
export const parseRunTimeout = (value: string): number | undefined => {
  const match = /^([1-9]\d*)([smh])$/.exec(value);
  if (!match) return undefined;
  const ms = Number(match[1]) * UNITS[match[2] as keyof typeof UNITS];
  return ms >= MIN_MS && ms <= MAX_MS ? ms : undefined;
};
