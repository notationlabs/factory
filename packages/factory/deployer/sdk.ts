/**
 * The packages that an outpost's config can import, each with the SDK module
 * it resolves to. The SDK is built from the `factory-outpost` condition of
 * each package's export, or its default.
 */
export const SDK_PACKAGES = {
  "@notation/factory": "factory",
  "@notation/factory/workflows": "factory-workflows",
  "@notation/factory/steps": "factory-steps",
  "@notation/factory-github/steps": "factory-github-steps",
  "@notation/durable": "durable",
  "@notation/factory-github": "factory-github",
  "@notation/factory-claude": "factory-claude",
  "@notation/factory-codex": "factory-codex",
  "@notation/factory-cursor": "factory-cursor",
  "@notation/factory-droid": "factory-droid",
  "@notation/factory-slack": "factory-slack",
} as const;

/** The SDK module that runs a config and collects its outpost config. */
export const SDK_COLLECT = "collect";

/** The SDK module that runs a job's durable workflow. */
export const SDK_SANDBOX = "sandbox";

/** The directory that SDK modules are under, among the modules evaluated. */
export const SDK_DIR = "sdk";
