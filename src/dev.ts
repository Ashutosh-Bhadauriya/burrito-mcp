import { AUTH_ISSUER, GYG_APP_USER, STAND_IN_URL, USE_STAND_IN_API } from "./config.ts";
import { startGygApi } from "./gyg-api.ts";
import { startGygApp } from "./gyg-app.ts";
import { startMcpServer } from "./mcp-server.ts";

await startGygApi();
// Only start the stand-in if something still needs it. oidc-provider is a dev dependency.
if (AUTH_ISSUER === STAND_IN_URL || USE_STAND_IN_API) {
  const { startStandIn } = await import("./stand-in.ts");
  await startStandIn();
}
// The stand-in has a phone of its own.
const gygApp = GYG_APP_USER && !USE_STAND_IN_API ? await startGygApp(GYG_APP_USER) : undefined;
await startMcpServer(gygApp);
