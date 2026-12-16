# Security & Tickets

Notation Factory derives every internal signing secret from a single hub `RandomKey` (`FACTORY_ROOT_KEY`) using purpose-scoped HMAC-SHA256 keys, while deploy authentication uses a separate `RecordedKey` (`FACTORY_SYNC_KEY`). Outpost containers receive short-lived tickets and per-run repo tokens. A separate stage-specific credential protects the outpost deployment store.

## Purpose-derived keys

`deriveKey(rootKey, purpose)` computes `hmacHex(rootKey, purpose)` using Web Crypto HMAC-SHA256 in `packages/factory/router/keys.ts`, and `timingSafeEqual` compares signatures in constant time for equal-length digests:

| Purpose string | Used to sign and verify |
| :--- | :--- |
| `router:relay` | `ReplyTicket` payloads for `/relay`, `/messages` and `/heartbeat` |
| `router:message` | `ReplyMessage` IDs bound to a specific ticket signature |
| `router:tokens` | `TokenTicket` payloads for `/tokens` refresh requests |
| `router:builds` | `BuildReport` payloads from `BuildWatch` to `/builds` |
| `publish:<worker>` | Build-only credential for `POST /_factory/publish` |
| `router:restart` | Restart links for lost runs |
| `operator:session` | Signed CLI bearer tokens returned by `/admin/session` |
| `outpost:<worker>` | Outpost `POST /runs` requests from deployer to outpost Worker |
| `github:webhook:<appId>` | Webhook `X-Hub-Signature-256` secret configured on GitHub |

## Sync authentication

Unlike `FACTORY_ROOT_KEY`, which stays unrecorded as a Notation credential, `FACTORY_SYNC_KEY` uses `RecordedKey` so every deployment signs `POST /sync` without rotating the root key.

The `RouterSync` resource signs requests with the `x-factory-sync` header, formatted as `<timestampMs>.<hmacHex>` over `sync:<timestampMs>:<origin>`.

The router rejects timestamps outside the 5-minute `SYNC_MAX_SKEW_MS` window or signatures targeting a different origin.

The Cloudflare cleanup resource also uses the sync key for `POST /_factory/outposts`. Its signature covers the JSON array `["outposts", origin, action, prefix, timestampMs]`. Both the router and the deployer verify it. A sync signature cannot authorize teardown.

## Signed run tickets

Because a run may wait behind an image build or in a worktree queue before starting, dispatch mints two 24-hour (`REPLY_TTL_MS`) HMAC-signed tickets:

| Ticket | Route and scope |
| :--- | :--- |
| `ReplyTicket` | `POST /relay` and `POST /messages` to read threads and post or edit replies; `POST /heartbeat` for heartbeats |
| `TokenTicket` | `POST /tokens` to mint 1-hour installation tokens matching container policies |

The `ReplyTicket` names its delivery and run. The router uses them to match a heartbeat to its run, and to refuse replies from a lost run. It also names the run's session ID, container and instance, so a run's report can only change its own session's record, and only while the record still has the run's container and instance.

The router also signs each posted reply's comment ID with `router:message` over `[ticketSignature, messageId]`, preventing a compromised ticket or container from overwriting arbitrary comments on an issue.

## Run delivery and build report signatures

When posting a run to an outpost Worker, the deployer signs `${timestamp}.${body}` with the `outpost:<worker>` key and sends `x-factory-timestamp` and `x-factory-signature`.

The outpost Worker rejects payloads older than 5 minutes (`RUN_MAX_AGE_MS`) and delegates verification to `DEPLOYER.verifyRun` over RPC so it never holds `FACTORY_ROOT_KEY`.

The deployer's other requests to an outpost Worker, `POST /instances`, `POST /shell` and `POST /release`, are signed with the `outpost-access:<worker>` key over `${timestamp}.${path}.${body}`. The outpost Worker checks them with `DEPLOYER.verifyRequest`.

Workers Builds gets a secret scoped to one Worker. The deploy command sends it with the current Git commit and build UUID to `POST /_factory/publish`. The deployer verifies the credential and `BuildWatch` grants a version tag to one UUID for the current commit. The command discards the secret before starting Wrangler. The credential cannot sign build reports or authorize cleanup.

`BuildWatch` signs each `BuildReport` with `router:builds` and sends it to `POST /builds`. The report expires after five minutes.

## Service requests

A request from a container to a hub service at `<name>.factory` carries no key or ticket. The router's `ServiceGateway` entrypoint and the services' Workers have no public URL, so only a service binding reaches them. The outpost Worker sets the sender headers, so the router and the services trust them. See [Services](../authoring/services.md).

## Admin sessions

People authenticate through `/admin/sign-in` and `/admin/session` using GitHub OAuth. After resolving the user's login and numeric ID, the channel immediately revokes the OAuth access token.

The router signs a 4-hour session token for anyone who signs in, formatted as `<login>.<id>.<expires>.<sig>` using `SESSION_TTL_MS`. The session alone allows nothing.

Every `/admin/*` call verifies that signature, and then checks the person against the roles in the current router config (`operators.roles`, which `github.Access` and `github.OperatorAuth` contribute):

1. The router keeps the roles whose `can` includes the route's permission, such as `deploys:read` for `GET /admin/repos`.
2. For each of those roles, it calls the channel's `matchRole(who, person, repos)`. `repos` are the repos that the request is about, inside the role's `repos`. The channel answers `all` for a match that doesn't depend on the repo, such as a user or a team member, and the subset of `repos` where a repo-dependent match holds, such as write access for `collaborators()`.
3. A role whose check fails is skipped, so another role can still allow the person. The check fails only if no role allowed any repo and some role's check failed. A route on one repo answers 403 if no role matches. A route that lists deploys or deliveries answers only those of the repos that the matching roles cover, which may be none, and a replay skips the deliveries of other repos. `allowedRepos` in `packages/factory/router/access.ts` does this check.

Removing a person from a role revokes their access on the next request. The GitHub channel caches write access and team membership for up to one minute (`MEMBERSHIP_TTL_MS` in `packages/github/router/membership.ts`). It uses one installation token per installation for these checks, and keeps it until 5 minutes before it expires (`installationToken` in `packages/github/router/repos.ts`).

Routes that act on one repo call `authorize(request, store, permission, repo)` in `packages/factory/router/handle.ts`. It resolves to the signed-in `Operator`, or to a 401, 403 or 502 response. `granted(operators, permission, repo)` in `access.ts` answers whether any role grants a permission on a repo, from the config alone. The reply footer's resume row uses it.

## Restart links

A lost run's notice is a public comment, so anyone can open its restart link. The link alone doesn't restart anything.

The token is the ticket `{ connection, delivery, run, expires }` as base64url JSON, then a dot, then the ticket's signature with `router:restart`. A token can restart only the run it names, only while that run is lost, and only for 7 days.

The person signs in with GitHub through the connection's App. The router checks the token again on the callback, so it needs no session or cookie. It then checks the person against the trigger's `from`, and revokes their GitHub token as it does for operators.
