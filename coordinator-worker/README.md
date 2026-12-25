# Fteen provider coordinator

Durable Object Worker for cross-isolate provider capacity coordination.
Pages Functions cannot host Durable Object classes, so this Worker is
deployed separately (owner action; not deployed by the scalability
branch) and bound into Pages as `FTEEN_PROVIDER_COORDINATOR` with
`class_name = "ProviderCoordinator"` and
`script_name = "fteen-provider-coordinator"`.

One DO instance per provider+model route owns leases, the bounded
fair queue, circuit state, and outcome counters. Without the binding,
Fteen falls back to the existing per-isolate queue unchanged.
