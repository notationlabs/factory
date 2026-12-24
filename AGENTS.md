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
