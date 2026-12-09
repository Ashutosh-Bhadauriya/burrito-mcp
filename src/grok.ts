// Lets Grok connect. It will only use a server it can register with, and Authsignal's app clients are set up by hand, so
// this answers for it: every registration gets the one app client set up for Grok. The sign-in itself is still Authsignal's.
//
// It has its own address because it needs its own sign-in metadata, and so that a token for one app isn't good for another.
import express, { type Router } from "express";
import { GROK_CLIENT_ID, GROK_ISSUER, GROK_MCP_URL, GROK_REDIRECT_URLS, SCOPES } from "./config.ts";
import type { Metadata } from "./discovery.ts";

export function grokSignIn(metadata: Metadata): Router {
  const router = express.Router();

  const resource = {
    resource: GROK_MCP_URL.href,
    authorization_servers: [GROK_ISSUER],
    scopes_supported: SCOPES,
    resource_name: "Burrito ordering (mock)",
  };
  router.get(`/.well-known/oauth-protected-resource${GROK_MCP_URL.pathname}`, (_req, res) => void res.json(resource));

  const server = {
    ...metadata,
    issuer: GROK_ISSUER,
    registration_endpoint: `${GROK_ISSUER}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
  };
  // Where a client looks depends on which spec it follows.
  const { pathname } = new URL(GROK_ISSUER);
  const places = [
    `/.well-known/oauth-authorization-server${pathname}`,
    `/.well-known/openid-configuration${pathname}`,
    `${pathname}/.well-known/openid-configuration`,
  ];
  router.get(places, (_req, res) => void res.json(server));

  router.post(`${pathname}/register`, express.json(), (req, res) => {
    const asked: unknown[] = Array.isArray(req.body?.redirect_uris) ? req.body.redirect_uris : [];
    const allowed = GROK_REDIRECT_URLS.filter((url) => asked.includes(url));
    console.log(`Registration: ${JSON.stringify({ asked, allowed }).slice(0, 1000)}`);
    if (!allowed.length) {
      return void res.status(400).json({ error: "invalid_redirect_uri", error_description: "None of those redirect URLs are allowed." });
    }
    res.status(201).json({
      client_id: GROK_CLIENT_ID,
      client_name: "Grok",
      redirect_uris: allowed,
      grant_types: server.grant_types_supported,
      response_types: server.response_types_supported,
      token_endpoint_auth_method: "none",
    });
  });
  return router;
}
