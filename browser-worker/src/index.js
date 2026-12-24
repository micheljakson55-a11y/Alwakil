// Fateen browser runtime — Worker entry point (wrangler.toml: main).
//
// Thin wrapper: all behaviour lives in core.js (tested with mocks in
// tests/browser-worker.test.mjs). Here we only inject the real Browser
// Run session API from @cloudflare/playwright:
//   acquire(binding, { keep_alive })  -> { sessionId }
//   connect(binding, sessionId)       -> Browser
//   sessions(binding)                 -> [{ sessionId, startTime, connectionId? }]
// NOTE: reconstructed in the Phase 1 hardening PR because the deployed
// entry file was never committed. Compare with the deployed Worker
// (Cloudflare dashboard -> Workers -> fateen-browser -> Edit code)
// before redeploying.
import { acquire, connect, sessions } from "@cloudflare/playwright";
import { createHandler } from "./core.js";

const handle = createHandler({ acquire, connect, sessions });

export default {
  fetch(request, env) {
    return handle(request, env);
  },
};
