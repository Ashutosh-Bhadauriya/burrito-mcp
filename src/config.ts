export const MCP_PORT = 4100;
export const GYG_PORT = 4101;
export const STAND_IN_PORT = 4102;
export const GYG_APP_PORT = 4103;

// The URL tokens must be issued for. Clients send it as the RFC 8707 `resource`
// parameter and it must come back as the access token's `aud`.
//
// PUBLIC_URL is the tunnel's address, for clients that can't reach localhost.
export const LOCAL_URL = `http://localhost:${MCP_PORT}`;
export const MCP_URL = new URL("/mcp", process.env.PUBLIC_URL || LOCAL_URL);
export const GYG_URL = `http://localhost:${GYG_PORT}`;
export const STAND_IN_URL = `http://localhost:${STAND_IN_PORT}`;
export const GYG_APP_URL = `http://localhost:${GYG_APP_PORT}`;

// Point this at Authsignal. Left unset, the local stand-in is used.
export const AUTH_ISSUER = process.env.AUTH_ISSUER || STAND_IN_URL;
if (process.env.PUBLIC_URL && AUTH_ISSUER === STAND_IN_URL) {
  throw new Error("PUBLIC_URL is set without AUTH_ISSUER. The stand-in accepts any password, so it must not go public.");
}

// The `aud` to accept. Unless the app client has an audience of its own, Authsignal uses the client ID.
export const TOKEN_AUDIENCE = process.env.TOKEN_AUDIENCE || MCP_URL.href;

// The scopes clients are told to ask for. Authsignal refuses a request without `openid`.
// They aren't checked on the way back in: `aud` is what limits a token to this server.
export const SCOPES = ["openid", "burrito:order"];

// Each client is set up ahead of time. The stand-in
// knows this one. These are the MCP Inspector's callbacks.
export const DEMO_CLIENT_ID = "burrito-demo";
export const DEMO_REDIRECT_URIS = [
  "http://127.0.0.1:6274/oauth/callback",
  "http://localhost:6274/oauth/callback",
  "http://127.0.0.1:6276/oauth/callback",
];

// Authsignal decides which tool calls need approval. Without a secret key, the stand-in does.
export const USE_STAND_IN_API = !process.env.AUTHSIGNAL_SECRET_KEY;
export const AUTHSIGNAL_SECRET_KEY = process.env.AUTHSIGNAL_SECRET_KEY || "stand-in";
export const AUTHSIGNAL_API_URL = USE_STAND_IN_API
  ? `${STAND_IN_URL}/v1`
  : process.env.AUTHSIGNAL_API_URL || "https://api.authsignal.com/v1";

// For demos: acts as if the user last verified this many hours ago.
export const PRETEND_HOURS_SINCE_VERIFIED = Number(process.env.PRETEND_HOURS_SINCE_VERIFIED) || 0;

// Websites whose requests to accept. Some MCP clients send their own site as the origin.
const list = (value = "") => value.split(",").map((item) => item.trim()).filter(Boolean);
export const ALLOWED_ORIGINS = list(process.env.ALLOWED_ORIGINS);

// Grok's app client, and where it may send users after they sign in. Left unset, Grok can't connect.
export const GROK_CLIENT_ID = process.env.GROK_CLIENT_ID || "";
export const GROK_REDIRECT_URLS = list(process.env.GROK_REDIRECT_URLS);
export const GROK_ISSUER = new URL("/grok", MCP_URL).href;
export const GROK_MCP_URL = new URL("/grok/mcp", MCP_URL);

// The Authsignal user whose phone the pretend GYG app is. Left unset, the app doesn't start.
export const GYG_APP_USER = process.env.GYG_APP_USER || "";

// To show Authsignal's approval pages inside the chat: where those pages are, and the address the MCP client should
// load our own page from. They need cookies, which they only get if that address is always the same.
export const AUTHSIGNAL_UI_ORIGIN = process.env.AUTHSIGNAL_UI_ORIGIN || "";
export const MENU_VIEW_DOMAIN = process.env.MENU_VIEW_DOMAIN || "";
// Logs which of those the client allows, to find out why they aren't shown.
export const LOG_VIEW = process.env.LOG_VIEW === "true";

// The MCP server's own credential for the GYG backend. The user's access token is
// only valid at the MCP server and is never forwarded.
export const GYG_API_KEY = process.env.GYG_API_KEY || "local-gyg-key";
