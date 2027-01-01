import assert from "node:assert/strict";
import { test } from "node:test";
import { contextFiles } from "./build-context.ts";

const PATHS = [".dockerignore", "Dockerfile", "infra.ts", "prompts/build.md", "scripts/a.sh", "scripts/b/c.sh", "scripts-old/d.sh"];
const read = (...lines: string[]) => contextFiles(["FROM debian", ...lines].join("\n"), PATHS);
const SCRIPTS = [".dockerignore", "scripts/a.sh", "scripts/b/c.sh"];

test("a Dockerfile that copies nothing from its context depends on no files", () => {
  assert.deepEqual(read("# COPY . .", "RUN echo COPY . ."), []);
  assert.deepEqual(read("COPY --from=build --chown=me /out /out", "RUN --mount=type=cache,target=/root/.npm npm ci"), []);
  assert.deepEqual(read("RUN --mount=type=bind,from=build,source=/out,target=/out ls"), []);
  assert.deepEqual(read("ADD https://example.com/a?b=c /a", "ADD git@github.com:acme/api.git /api", "COPY <<EOF /etc/motd", "hello", "EOF"), []);
});

test("a copied file or directory is the only thing that the image depends on", () => {
  assert.deepEqual(read("COPY scripts/a.sh /a"), [".dockerignore", "scripts/a.sh"]);
  for (const line of [
    "COPY scripts /s", "copy ./scripts/ /s", "ADD /scripts//. /s", "COPY --chown=me:me --chmod=755 scripts /s",
    `COPY ["scripts", "/s"]`, "ONBUILD COPY scripts /s", "COPY scripts/*.sh /s/", "COPY scripts/$NAME /s/",
  ]) assert.deepEqual(read(line), SCRIPTS, line);
  assert.deepEqual(read("COPY infra.ts scripts/a.sh /s/"), [".dockerignore", "infra.ts", "scripts/a.sh"]);
});

test("an instruction can continue over comments, empty lines and Windows line endings", () => {
  assert.deepEqual(read("COPY \\", "  # the scripts \\", "", "  scripts \\  ", "  /s"), SCRIPTS);
  assert.deepEqual(read("COPY \\\r", "  scripts /s\r"), SCRIPTS);
});

test("the image depends on every file when the Dockerfile doesn't say which ones it reads", () => {
  for (const line of [
    "COPY . .", "COPY *.sh /s/", "COPY $DIR /s", "COPY scripts/../prompts /p", `COPY "my file" /s`, "COPY [bad /s",
    "RUN --mount=type=bind,source=scripts,target=/s ls /s", "RUN --mount=target=/s ls /s",
  ]) assert.deepEqual(read(line), PATHS, line);
  assert.deepEqual(contextFiles("# escape=`\nFROM debian", PATHS), PATHS);
  assert.deepEqual(contextFiles("# syntax=acme/frontend\nFROM debian", PATHS), PATHS);
  assert.deepEqual(contextFiles("# syntax=docker/dockerfile:1\nFROM debian", PATHS), []);
});
