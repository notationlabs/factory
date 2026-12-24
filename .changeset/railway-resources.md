---
"@notation/factory-railway": minor
---

The Railway resources call Railway's API, with `RAILWAY_API_TOKEN` and an optional `RAILWAY_WORKSPACE_ID`. They create the hub's project, project token, services, volumes, domains and sealed variables. The router reads its config from the variable `FACTORY_CONFIG`. The router and deployer still have no code to run on Railway.
