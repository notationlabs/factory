import { BuildJournal } from "../build-journal.ts";
import type { KVNamespace } from "../types.ts";

export const memoryJournal = () => {
  const values = new Map<string, unknown>();
  let alarm: number | null = null;
  const journal = new BuildJournal({
    get: async (key) => values.get(key),
    put: async (key, value) => void values.set(key, structuredClone(value)),
    delete: async (key) => values.delete(key),
    list: async (options) => new Map([...values].filter(([k]) => k.startsWith(options?.prefix ?? ""))),
    setAlarm: async (time) => void (alarm = time),
    getAlarm: async () => alarm,
  }, { delete: async () => {} } as unknown as KVNamespace);
  return { journal, values };
};
