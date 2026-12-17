import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import { Volume } from "memfs";
import type { ContainerSource } from "./outpost-resources.ts";

type Fs = Parameters<typeof git.init>[0]["fs"] & {
  mkdirSync(path: string, options: { recursive: true }): void;
  writeFileSync(path: string, content: string): void;
  chmodSync(path: string, mode: number): void;
};

/**
 * Commits `files` to a new repo in memory, on branch `main`. The files at
 * `executables` get mode 100755, since isomorphic-git takes modes from the
 * file system.
 */
export const commitSource = async (files: Record<string, string>, executables: string[], message: string) => {
  const fs = Volume.fromJSON({}) as unknown as Fs;
  const dir = "/repo";
  const executable = new Set(executables);
  await git.init({ fs, dir, defaultBranch: "main" });
  for (const [path, content] of Object.entries(files)) {
    const full = `${dir}/${path}`;
    fs.mkdirSync(full.slice(0, full.lastIndexOf("/")), { recursive: true });
    fs.writeFileSync(full, content);
    if (executable.has(path)) fs.chmodSync(full, 0o755);
    await git.add({ fs, dir, filepath: path });
  }
  const commit = await git.commit({
    fs,
    dir,
    message,
    author: { name: "Notation Factory", email: "notation-factory@users.noreply.github.com" },
  });
  return { fs, dir, commit };
};

/** Commits the source as a root commit, force-pushes it to `main` of `remote`, and returns the commit. */
export const pushSource = async (remote: string, token: string, { container, files, executables }: ContainerSource) => {
  const { fs, dir, commit } = await commitSource(files, executables, `Container ${container}`);
  const result = await git.push({
    fs,
    http,
    dir,
    url: remote,
    ref: "main",
    force: true,
    headers: { authorization: `Bearer ${token}` },
  });
  if (!result.ok) throw new Error(`The push to the outpost's Artifacts repo failed: ${result.error ?? "no reason given"}`);
  return commit;
};
