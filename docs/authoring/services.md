# Services

A service is a Worker that the hub runs for its containers. Every container on the hub reaches each service at `http://<name>.factory`, with no credential. The service gets each request with headers that name the repo, the container and the conversation that sent it. The hub sets these headers, and the container can't.

Factory ships no services, so each hub declares its own. This page uses a service named `drafts` as its example. Agents upload web pages to `drafts`, and the service stores them in an R2 bucket.

## Declaring a service

The hub declares the service's Worker with Notation, and passes it to `cloudflare.Service` with the router:

```ts [factory.infra.ts]
import { bundle } from "@notation/build/resources";
import { r2 } from "@notation/cloudflare/resources";
import { worker } from "@notation/cloudflare/workers";
import * as cloudflare from "@notation/factory-cloudflare";

const bucket = new r2.R2Bucket("drafts", {
  config: { BucketName: "drafts", Jurisdiction: "default", StorageClass: "Standard" },
});
const drafts = worker({
  id: "drafts",
  compatibilityDate: "2026-10-12",
  code: bundle({ id: "drafts", platform: "workerd", entry: "./workers/drafts.ts" }),
  bindings: () => ({ BUCKET: bucket }),
  url: false, // <-- no public URL, which cloudflare.Service requires
});

new cloudflare.Service("drafts", { router, worker: drafts });
```

The service's id is its name, and containers reach it at `drafts.factory`. `cloudflare.Service` binds the Worker to the router Worker as `SERVICE_DRAFTS`. Outposts don't declare services, and containers don't list them. Every container on the hub can reach every service.

A service's name must be a lowercase DNS label: letters, digits and hyphens, at most 63 characters, and not starting or ending with a hyphen. It can't be `state` or `runner`, since the outpost already serves `state.factory` and `runner.factory`. `isServiceName` in `@notation/factory` checks a name. `cloudflare.Service` throws on a name that fails the check.

## Writing the service's Worker

The service's Worker is a plain fetch handler. It reads the sender from the headers in `SERVICE_HEADERS`:

```ts [workers/drafts.ts]
import { SERVICE_HEADERS } from "@notation/factory/router";

export default {
  async fetch(request: Request, env: { BUCKET: R2Bucket }) {
    const repo = request.headers.get(SERVICE_HEADERS.repo); // <-- such as "acme/app"
    const container = request.headers.get(SERVICE_HEADERS.container); // <-- such as "dev"
    if (!repo || !container) return new Response("bad request", { status: 400 });
    const key = new URL(request.url).pathname.slice(1);
    // R2 refuses a stream of unknown length, so the Worker buffers the body.
    await env.BUCKET.put(key, await request.arrayBuffer(), {
      httpMetadata: { contentType: request.headers.get("content-type") ?? undefined },
      customMetadata: { repo, container },
    });
    return new Response(null, { status: 204 });
  },
};
```

The Worker gets the request at the URL that the container used, so a container's `PUT http://drafts.factory/a1b2/index.html` arrives with the pathname `/a1b2/index.html`.

| Header | `SERVICE_HEADERS` | Value |
| :--- | :--- | :--- |
| `x-factory-repo` | `repo` | The repo, such as `acme/app` |
| `x-factory-container` | `container` | The container's id in the outpost |
| `x-factory-conversation` | `conversation` | The conversation whose run sent the request, such as `github:acme/app#42` |

A request that no run sent, such as one from `factory container ssh`, has no `x-factory-conversation`. So a service must also handle a request without it.

**These headers are the only proof of who sent a request.** A service that keeps data per repo, or limits what a repo may do, should read them on every request.

The headers can be trusted only if nothing else can reach the Worker. For this reason, the `drafts` Worker sets `url: false`, so it has no workers.dev URL, and only Workers that bind it, such as the router, reach it. `cloudflare.Service`'s type rejects a Worker that has a URL. A service that also serves the public, such as one that publishes the drafts, should do so from a second Worker with a URL.

## Learning when a conversation ends

A service that keeps files for an issue may want to delete them when the issue closes. Set `events` to have the router tell the service:

```ts [factory.infra.ts]
new cloudflare.Service("drafts", { router, worker: drafts, events: true });
```

The router then sends a signed `POST` request to the service for each issue or pull request that ends. `readServiceEvent` checks the signature and returns the event, or `undefined` for any other request, so call it first:

```ts [workers/drafts.ts]
import { readServiceEvent } from "@notation/factory/router";

const event = await readServiceEvent(request, env.FACTORY_EVENTS_KEY); // <-- cloudflare.Service binds the key
if (event?.type === "conversation.ended") {
  await deleteDrafts(event.conversation); // <-- the same id as x-factory-conversation
  return new Response(null, { status: 204 });
}
```

| Field | Value |
| :--- | :--- |
| `id` | The delivery's id, which stays the same when the router sends the event again |
| `type` | `conversation.ended` |
| `repo` | The conversation's repo |
| `conversation` | The conversation's id |

A conversation ends when its issue or pull request closes, or when its issue is deleted or moved to another repo. Someone can reopen the issue, and the conversation then goes on.

If the service doesn't answer with a 2xx status within 30 seconds, the router sends the event again. It tries 7 times over about a day, and then gives up. A service that must not keep files forever should also delete them after a fixed age.

The router sends events only for repos that have an outpost. GitHub sends the `pull_request` event only if the App subscribes to it. `factory infra up` opens the App's settings page if it doesn't.

## Calling the service from a container

A script or an agent in the container calls the service by its host:

```js [.factory/bin/publish-draft]
await fetch(`http://drafts.factory/${prefix}/index.html`, {
  method: "PUT",
  headers: { "content-type": "text/html" },
  body,
});
```

The URL must use `http`. The outpost intercepts the container's plain HTTP requests only, and `drafts.factory` has no DNS record, so an `https` request to it fails.

## How a request reaches the service

A request from a container passes through the outpost Worker and the router before it reaches the service:

```mermaid [A request to drafts.factory]
flowchart LR
  C["Container"] -->|"PUT http://drafts.factory/..."| O["Outpost Worker"]
  O -->|"SERVICES binding"| R["Router's ServiceGateway"]
  R -->|"SERVICE_DRAFTS binding"| S["drafts Worker"]
```

The steps are:

1. The outpost Worker's container class registers a handler for `*.factory` in `outboundByHost` from `@cloudflare/containers`. The handlers for `state.factory` and `runner.factory` match first, since exact hosts win over the glob.
2. The handler drops every header whose name starts with `x-factory-`. It sets `x-factory-repo` and `x-factory-container` from the Worker's `REPO` and `CONTAINER` vars. To set `x-factory-conversation`, it asks the runner which run has the worktree, and looks up the conversation of the run with that id among the runs that the instance took. Each outpost Worker runs one repo's container, and the deployer sets the vars when it builds the Worker.
3. The handler forwards the request over the outpost Worker's `SERVICES` binding, which reaches the router Worker's `ServiceGateway` entrypoint. Only a binding reaches that entrypoint. The router's public URL doesn't.
4. `ServiceGateway` takes the name from the host, and forwards the request without changes over the router Worker's binding `SERVICE_<name>`. A host that names no service gets a 404.

The outpost intercepts only the container's plain HTTP requests to `*.factory`, `state.factory` and `runner.factory`. Other requests go to the internet as before.

A service that `factory infra up` adds or removes takes effect when the router Worker deploys. The outpost Workers don't change. Upgrading to a Factory version with services rebuilds every outpost. The outpost Worker's `wrangler.json` gains the `REPO` and `CONTAINER` vars and the `SERVICES` binding, so each outpost's source changes. `factory infra up` deploys every repo at the end of each deploy, which rebuilds it.

## Services on other providers

The `Service` contract in `packages/factory/contracts/hub.ts` has only `name`. A provider decides how a service runs, and must do the following:

- Make `<name>.factory` reach the service from each container, with `SERVICE_HEADERS` set to the container's repo and id, and to the conversation of the run in progress. The runner's `GET /status` answers the ids of the runs in progress as `running`.
- Drop every `x-factory-*` header that the container sent.
- For a service that takes events, generate a key, give it to both the router and the service, and add the service to `services` in the router's config. The router's store then answers `service(entry)` with a way to send a request to the service, and the key. The event is a plain HTTP request with a signature, so the service can run anywhere that the router can reach.

Only the Cloudflare provider has services. `@notation/factory-railway` doesn't have them yet.
