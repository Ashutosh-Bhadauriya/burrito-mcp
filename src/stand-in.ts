// Local stand-in for Authsignal: an OpenID provider, the Server API calls the MCP server makes,
// and a fake phone for approvals.
// Development only. Any username and password signs in.
//
// It copies two Authsignal behaviours that clients trip over: sign-in is refused without the
// `openid` scope, and access tokens carry no `scope` claim. It is more generous in two ways:
// clients can register themselves, and `resource` sets the token's `aud`.
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import express from "express";
import Provider from "oidc-provider";
import { AUTHSIGNAL_SECRET_KEY, DEMO_CLIENT_ID, DEMO_REDIRECT_URIS, SCOPES, STAND_IN_PORT, STAND_IN_URL } from "./config.ts";

interface Action {
  userId: string;
  code: string;
  terms: string;
  state: "CHALLENGE_REQUIRED" | "CHALLENGE_SUCCEEDED" | "CHALLENGE_FAILED";
  pushed: boolean;
}

// The same rules go in the burrito-order flow in the Authsignal portal. See the README.
function needsApproval(code: string, { orderTotal = 0, itemsThisHour = 0, hoursSinceVerified = 0 }) {
  return code === "burrito-order" && (orderTotal >= 20 || itemsThisHour > 3 || hoursSinceVerified >= 48);
}

// Sign in with one of these prefixes to see how other users are treated.
function enrolledMethods(userId: string) {
  if (userId.startsWith("unenrolled")) return [];
  if (userId.startsWith("emailonly")) return ["EMAIL_OTP"];
  if (userId.startsWith("passkey")) return ["PASSKEY", "EMAIL_OTP"];
  return ["PUSH", "EMAIL_OTP"];
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function createProvider() {
  return new Provider(STAND_IN_URL, {
    scopes: ["offline_access", ...SCOPES],
    clients: [
      {
        client_id: DEMO_CLIENT_ID,
        client_name: "Demo agent",
        application_type: "native",
        token_endpoint_auth_method: "none",
        redirect_uris: DEMO_REDIRECT_URIS,
      },
    ],
    formats: {
      customizers: {
        jwt: (_ctx, _token, parts) => {
          delete parts.payload.scope;
        },
      },
    },
    clientBasedCORS: () => true,
    features: {
      devInteractions: { enabled: true },
      registration: { enabled: true },
      resourceIndicators: {
        enabled: true,
        useGrantedResource: () => true,
        getResourceServerInfo: (_ctx, resource) => ({
          scope: SCOPES.filter((scope) => scope !== "openid").join(" "),
          audience: resource,
          accessTokenFormat: "jwt",
          accessTokenTTL: 60 * 60,
        }),
      },
    },
  });
}

export function startStandIn(): Promise<Server> {
  const actions = new Map<string, Action>();
  const app = express();

  app.use(["/v1/users", "/v1/flows"], express.json(), (req, res, next) => {
    const expected = `Basic ${Buffer.from(`${AUTHSIGNAL_SECRET_KEY}:`).toString("base64")}`;
    if (req.get("authorization") !== expected) return void res.status(401).json({ error: "unauthorized" });
    if (req.body?.user?.userId?.startsWith("outage")) return void res.status(400).json({ error: "pretend_outage" });
    next();
  });
  app.post("/v1/flows", (req, res) => {
    const { actionCode, user, attributes } = req.body;
    const custom = attributes.custom ?? {};
    const id = randomUUID();
    const state = needsApproval(actionCode, custom) ? "CHALLENGE_REQUIRED" : "CHALLENGE_SUCCEEDED";
    actions.set(id, { userId: user.userId, code: actionCode, terms: String(custom.terms), state, pushed: false });
    res.json({
      action: { state },
      challengeId: id,
      challengeToken: id,
      challengeUrl: `${STAND_IN_URL}/phone/${id}`,
      user: {
        userId: user.userId,
        authenticators: enrolledMethods(user.userId).map((verificationMethod) => ({ verificationMethod })),
      },
    });
  });
  app.get("/v1/users/:userId", (_req, res) => void res.json({ custom: {} }));
  app.get("/v1/users/:userId/authenticators", (req, res) => {
    const { userId } = req.params;
    const hoursAgo = userId.startsWith("stale") ? 72 : 0;
    const lastVerifiedAt = new Date(Date.now() - hoursAgo * 60 * 60 * 1000).toISOString();
    res.json(enrolledMethods(userId).map((verificationMethod) => ({ verificationMethod, lastVerifiedAt })));
  });
  app.get("/v1/users/:userId/actions/:code/:key", (req, res) => {
    const action = actions.get(req.params.key);
    if (!action || action.userId !== req.params.userId || action.code !== req.params.code) {
      return void res.status(404).json({ error: "not_found" });
    }
    // As with Authsignal, refusing a push doesn't end the flow.
    res.json({ state: action.pushed && action.state === "CHALLENGE_FAILED" ? "CHALLENGE_REQUIRED" : action.state });
  });
  app.use("/v1/client/flows", (req, res, next) => {
    res.locals.action = actions.get(req.get("x-authsignal-challenge-token") ?? "");
    if (!res.locals.action) return void res.status(401).json({ error: "unauthorized" });
    next();
  });
  app.post("/v1/client/flows/challenge/push", (_req, res) => {
    res.locals.action.pushed = true;
    res.json({});
  });
  app.post("/v1/client/flows/verify/push", (_req, res) => {
    const action: Action = res.locals.action;
    res.json({ status: { CHALLENGE_REQUIRED: "PENDING", CHALLENGE_SUCCEEDED: "APPROVED", CHALLENGE_FAILED: "REJECTED" }[action.state] });
  });

  const phonePage = (shown: [string, Action][], refresh: boolean) => {
    const cards = shown
      .filter(([, action]) => action.state === "CHALLENGE_REQUIRED")
      .map(
        ([key, action]) => `<form method="post" action="/phone/${key}">
          <small>${escapeHtml(action.userId)}</small>
          <p>An agent wants to order<br><b>${escapeHtml(action.terms)}</b></p>
          <button name="answer" value="approve">Approve</button>
          <button name="answer" value="deny">Deny</button>
        </form>`,
      );
    return `<!doctype html><meta name="viewport" content="width=device-width">
      ${refresh ? '<meta http-equiv="refresh" content="2">' : ""}<title>Stand-in phone</title>
      <style>
        body { font: 16px system-ui; max-width: 340px; margin: 40px auto; padding: 0 16px; color: #1c1c1e; background: #f2f2f7 }
        form { background: #fff; border-radius: 16px; padding: 16px; margin-bottom: 12px }
        small, h1 + p { color: #636366 }
        button { font: inherit; padding: 10px 16px; border: 0; border-radius: 10px; background: #e5e5ea; cursor: pointer }
        button[value=approve] { background: #1c7c3c; color: #fff }
      </style>
      <h1>Stand-in phone</h1>${cards.join("") || "<p>Nothing to approve.</p>"}`;
  };
  app.get("/phone", (_req, res) => void res.send(phonePage([...actions].filter(([, a]) => a.pushed), true)));
  app.get("/phone/:key", (req, res) => void res.send(phonePage([...actions].filter(([key]) => key === req.params.key), false)));
  app.post("/phone/:key", express.urlencoded(), (req, res) => {
    const action = actions.get(req.params.key);
    if (action?.state === "CHALLENGE_REQUIRED") {
      action.state = req.body.answer === "approve" ? "CHALLENGE_SUCCEEDED" : "CHALLENGE_FAILED";
    }
    res.redirect(303, "/phone");
  });

  // Clients on the older MCP spec don't say they're native apps, and the provider then
  // refuses their http://localhost callback.
  app.post("/reg", express.json(), (req, _res, next) => {
    const uris: string[] = req.body?.redirect_uris ?? [];
    const loopback = (uri: string) => /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(uri);
    if (uris.every(loopback)) req.body.application_type ??= "native";
    next();
  });

  app.get("/auth", (req, res, next) => {
    if (String(req.query.scope).split(" ").includes("openid")) return next();
    res.status(400).json({ error: "invalid_request", error_description: "scope must include openid" });
  });

  app.use(createProvider().callback());

  return new Promise((resolve) => {
    const server = app.listen(STAND_IN_PORT, "127.0.0.1", () => resolve(server));
  });
}
