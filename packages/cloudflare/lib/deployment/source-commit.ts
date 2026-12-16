import git from "isomorphic-git";
import http from "isomorphic-git/http/node";
import { Volume } from "memfs";
import type { Source } from "./protocol.ts";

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
export const commitSource = async (
  files: Record<string, string>,
  executables: string[],
  message: string,
  timestamp = Math.floor(Date.now() / 1000),
) => {
  const fs = Volume.fromJSON({}) as unknown as Fs;
  const dir = "/repo";
  const executable = new Set(executables);
  await git.init({ fs, dir, defaultBranch: "main" });
  for (const [path, content] of Object.entries(files)) {
    if (path.includes("\\") || path.includes("\0") ||
      path.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
      throw new Error("Invalid path in the outpost build source.");
    }
    const full = `${dir}/${path}`;
    fs.mkdirSync(full.slice(0, full.lastIndexOf("/")), { recursive: true });
    fs.writeFileSync(full, content);
    if (executable.has(path)) fs.chmodSync(full, 0o755);
    await git.add({ fs, dir, filepath: path, force: true });
  }
  const commit = await git.commit({
    fs,
    dir,
    message,
    author: { name: "Notation Factory", email: "notation-factory@users.noreply.github.com", timestamp, timezoneOffset: 0 },
  });
  return { fs, dir, commit };
};

export type GitRemote = {
  head(): Promise<string | null>;
  prepare(source: Source, nonce: string, timestamp: number): Promise<{ commit: string; push(): Promise<void> }>;
};

export const gitRemote = (url: string, token: string): GitRemote => {
  const remote = { url, http, headers: { authorization: `Bearer ${token}` } };
  return {
    async head() {
      const refs = await git.listServerRefs({ ...remote, prefix: "refs/heads/main" });
      return refs.find((ref) => ref.ref === "refs/heads/main")?.oid ?? null;
    },
    async prepare(source, nonce, timestamp) {
      const { fs, dir, commit } = await commitSource(
        source.files, source.executables, `Factory build ${source.worker} ${nonce}`, timestamp,
      );
      return {
        commit,
        async push() {
          const result = await git.push({ ...remote, fs, dir, ref: "main", force: true });
          if (!result.ok) throw new Error(`Artifacts refused the push to ${source.worker}.`);
        },
      };
    },
  };
};
