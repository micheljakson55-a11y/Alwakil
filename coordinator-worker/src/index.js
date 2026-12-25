import {
  coordinatorAcquire, coordinatorCancel, coordinatorPoll,
  coordinatorRelease, coordinatorRenew, coordinatorReport,
  coordinatorSnapshot, createCoordinatorState, nextCoordinatorAlarm,
} from "./core.js";

// Separate Worker because Pages Functions cannot host Durable Object
// classes. Bind FTEEN_PROVIDER_COORDINATOR in Pages to this Worker's
// ProviderCoordinator class (script_name = "fteen-provider-coordinator").
// One DO instance per provider+model route (idFromName(routeKey)).
export class ProviderCoordinator {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.state = null;
  }
  async load() {
    if (!this.state) {
      this.state = await this.ctx.storage.get("state") ||
        createCoordinatorState();
    }
    return this.state;
  }
  async save() {
    await this.ctx.storage.put("state", this.state);
    const alarm = nextCoordinatorAlarm(this.state);
    if (alarm) await this.ctx.storage.setAlarm(alarm);
    else await this.ctx.storage.deleteAlarm();
  }
  async alarm() {
    await this.load();
    const { state } = coordinatorSnapshot(this.state);
    this.state = state;
    await this.save();
  }
  async fetch(request) {
    const { pathname } = new URL(request.url);
    let body = {};
    try { body = await request.json(); } catch { /* empty */ }
    await this.load();
    const now = Date.now();
    const ops = {
      "/acquire": coordinatorAcquire,
      "/poll": coordinatorPoll,
      "/cancel": coordinatorCancel,
      "/renew": coordinatorRenew,
      "/report": coordinatorReport,
      "/release": coordinatorRelease,
    };
    let outcome;
    if (pathname === "/snapshot") outcome = coordinatorSnapshot(this.state, now);
    else if (ops[pathname]) outcome = ops[pathname](this.state, body, now);
    else return Response.json({ error: { code: "not_found" } }, { status: 404 });
    this.state = outcome.state;
    await this.save();
    return Response.json(outcome.result);
  }
}

export default {
  async fetch() {
    // No public HTTP surface: reachable only through the DO binding.
    return Response.json({ ok: true, service: "fteen-provider-coordinator" });
  },
};
