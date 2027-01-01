# Notation Factory

Notation Factory runs coding agents in remote containers. See `README.md` for the hub and outpost model, and `docs/` for how each part works.

## Layout

- `packages/factory`: the contracts, the router, the deployer's SDK and the runner that runs in containers.
- `packages/<plugin>`: each plugin's implementation of the contracts, such as `cloudflare`, `github`, `claude` and `droid`.
- `packages/cli`: the `factory` CLI.
- `docs/`: the docs site. `core` and `reference` are for users, `authoring` is for plugin authors, and `internals` describes how Factory works.
- `examples/`: a test hub and outpost.
- `.factory/`: this repo's own outpost.
- `ROADMAP.md`: the work that's left.

The packages import each other's TypeScript source. The only builds are the SDK and the outpost Worker, which `pnpm test` runs first.

A release publishes each package as JavaScript with type declarations. `pnpm build` compiles them to `packages/*/dist`, then packs them and loads the example hub from the packed copies. When you add a file to a package's `exports` or `bin`, add its `dist` path to `publishConfig` too. Run `pnpm build` when you change either, or when a module reads a file next to it.

## Checks

Run both before you open a pull request, and say in the pull request if either fails:

```bash
pnpm install --filter '!@notation/factory-docs-site'
pnpm typecheck
pnpm test
```

`pnpm test` includes `e2e/hub.test.ts`, which runs a hub and an outpost on your machine with fakes for GitHub, Cloudflare and Claude. When a channel or the runner starts to call something new, add it to the fake in `e2e/fakes/`.

`pnpm test:e2e` tests outposts on a real Cloudflare account. Run it when you change how outposts are deployed. [Cloudflare builds](docs/internals/cloudflare-builds.md#end-to-end-tests) says what it needs.

The docs site depends on a private repo over SSH, which outpost containers can't clone, and neither check needs it.

Tests use `node:test` and sit next to the code they test, as `*.test.ts`.

## Conventions

- Match the code around your change. Keep comments for the reasons the code can't show.
- When a change alters behaviour that the docs describe, update the pages in `docs/` that describe it in the same pull request.
- Write docs and commit messages in short, plain sentences. A commit message states the new behaviour, such as "Droid's runtime setup installs procps when the image has no ps".
- Don't edit `ROADMAP.md`'s Done section unless you finished one of its items.

## Release a new version

Release only when the user asks for it. GitHub Actions publishes the packages to npm, so you don't need an npm login. You need push access and a signed-in `gh`.

1. Start from an up-to-date `main` with no uncommitted changes.
2. Check that `.changeset/` has a file for each change that users will notice. Write a missing one by hand, because `pok changeset` needs a terminal:

   ```md [.changeset/short-name.md]
   ---
   "@notation/factory": minor
   ---

   Say what changed for someone who uses the package.
   ```

   All of the packages share a version.

   Commit and push what you add.
3. Run the [checks](#checks), because no workflow tests `main`.
4. Run `pnpm exec pok version`. It sets the new versions, writes the changelogs, and pushes the commit and its tags to `main`.
5. Run `pnpm exec pok publish --yes`. It moves the `release` branch to that commit, and waits while GitHub publishes every version that npm doesn't have.

If the publish fails, fix the cause and run step 5 again. It skips the versions that npm already has. Don't push to `release` yourself, because every push to it publishes.

npm can't trust GitHub to publish a package that doesn't exist yet. For a new package, ask the user to run `pnpm exec pok publish --local` once, and then `pnpm exec pok trust --only <name>`. Both need their npm login.

## Update the Notation dependencies

Run `pnpm exec pok update` to move the dependencies on Notation's own packages to their latest versions. It commits the result, but doesn't push it. Add `--dry-run` to list the updates first.
