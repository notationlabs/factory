import { BuildJournal } from "../build-journal.ts";
import type { KVNamespace } from "../types.ts";

export const memoryJournal = () => {
  const values = new Map<string, unknown>();
  const kv = new Map<string, string>();
  let alarm: number | null = null;
  const journal = new BuildJournal({
    get: async (key) => structuredClone(values.get(key)),
    put: async (key, value) => void values.set(key, structuredClone(value)),
    delete: async (key) => values.delete(key),
    list: async (options) => structuredClone(new Map([...values].filter(([k]) => k.startsWith(options?.prefix ?? "")))),
    setAlarm: async (time) => void (alarm = time),
    getAlarm: async () => alarm,
  }, { get: async (key: string) => kv.get(key), delete: async (key: string) => kv.delete(key) } as unknown as KVNamespace);
  const fire = async (watch: { alarm(): Promise<void> }) => {
    if (alarm === null || alarm > Date.now()) throw new Error("No alarm due");
    alarm = null;
    await watch.alarm();
  };
  return { journal, values, kv, fire };
};
