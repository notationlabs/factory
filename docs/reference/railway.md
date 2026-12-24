# `@notation/factory-railway`

Declares Notation Factory hub wiring targeting Railway projects, services, volumes, and sealed shared variables.

## Status

`@notation/factory-railway` can create a hub's infrastructure, but the hub can't run yet:

- The project, project token, services, volumes, domains and sealed variables are created through Railway's API. They are tested against a fake of the API, and haven't been deployed to a Railway account.
- The router and deployer services have no code to run, so `Router.channel(...)` and `Router.tokenProvider(...)` throw.
- `OutpostSecret` binding and `OperatorAuth` are not implemented for Railway.
- Railway has no hub services, which `cloudflare.Service` provides on Cloudflare.

Use [`@notation/factory-cloudflare`](./cloudflare.md) for live deployments.

## Exported classes and options

```ts [@notation/factory-railway]
new railway.Vault(id: string);
new railway.Router(id: string, options: { vault: Vault });
new railway.Deployer(id: string, options: { router: Router; vault: Vault; accounts?: Account[] });
```

| Export | Description |
| :--- | :--- |
| `Vault` | Sealed variable tracker with `provider` set to `"railway"`, bound by `railway.Router` |
| `Router` | Declares project, 32-byte `RandomKey`, `/data` volume, and the config, which the service reads as `FACTORY_CONFIG` |
| `Deployer` | Declares project token, sleeping deployer service, `RAILWAY_TOKEN`, and account secrets |

## Environment variables

| Variable | Description |
| :--- | :--- |
| `RAILWAY_API_TOKEN` | Account or workspace token that creates the resources. A project token can't create a project |
| `RAILWAY_WORKSPACE_ID` | Optional. The workspace to create the project in, instead of the token's default workspace |

## Vault secrets

Each secret is a sealed shared variable, which a service reads through a reference such as `${{shared.NAME}}`. Railway's `variableUpsert` can't seal a variable, so Factory writes the value and seals it with one `environmentPatchCommit`, and then waits until Railway reports the variable as sealed. A new value reaches a service at its next deploy.
