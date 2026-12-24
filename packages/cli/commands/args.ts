export type ArgSpec = {
  /** Flags that take a value, such as `--repo <owner/name>`. */
  values?: string[];
  /** Flags that take a value and can be given more than once. */
  lists?: string[];
  /** Flags that take no value. */
  switches?: string[];
  /** How many other arguments the command takes at most. */
  positionals?: number;
};

/** Reads a command's arguments. Throws for any that `spec` doesn't name, so that a mistyped flag never runs the command without it. */
export const parseFlags = (args: string[], spec: ArgSpec) => {
  const values: Record<string, string> = {};
  const lists: Record<string, string[]> = {};
  const switches = new Set<string>();
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) {
      rest.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (spec.switches?.includes(name)) {
      switches.add(name);
      continue;
    }
    const isList = spec.lists?.includes(name);
    if (!isList && !spec.values?.includes(name)) throw new Error(`${arg} isn't a flag of this command.`);
    const value = args[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value.`);
    if (isList) {
      (lists[name] ??= []).push(value);
      continue;
    }
    if (name in values) throw new Error(`${arg} is given twice.`);
    values[name] = value;
  }
  const positionals = spec.positionals ?? 0;
  if (rest.length > positionals) throw new Error(`This command doesn't take ${rest.slice(positionals).join(" ")}.`);
  return { values, lists, switches, rest };
};

/** Whether `argv` asks for the usage. What follows `--` belongs to the remote command of `factory container ssh`. */
export const wantsHelp = (argv: string[]) => {
  const split = argv.indexOf("--");
  const own = split === -1 ? argv : argv.slice(0, split);
  return own.includes("--help") || own.includes("-h");
};
