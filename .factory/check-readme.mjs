import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";

const range = [process.env.FACTORY_BASE_SHA, "HEAD"];
const changes = execFileSync("git", ["diff", "--no-renames", "--name-status", "-z", ...range], { encoding: "utf8" });
const readme = lstatSync("README.md", { throwIfNoEntry: false });
const check = (name, passed) => ({ name, status: passed ? "passed" : "failed" });

console.log(JSON.stringify([
  check("Only README.md was modified", changes === "M\0README.md\0"),
  check("README.md is a nonempty, non-executable file", readme?.isFile() && readme.size > 0 && !(readme.mode & 0o111)),
  check("git diff --check", spawnSync("git", ["diff", "--check", ...range]).status === 0),
]));
