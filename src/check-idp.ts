// Reports whether an identity provider's metadata has what MCP clients need.
// Usage: npm run check-idp -- https://issuer.example.com
import { AUTH_ISSUER } from "./config.ts";
import { discover } from "./discovery.ts";

const issuer = process.argv[2] ?? AUTH_ISSUER;
let blocked = false;

function report(ok: boolean, needed: "must" | "should", text: string) {
  if (!ok && needed === "must") blocked = true;
  console.log(`${ok ? "PASS" : needed === "must" ? "FAIL" : "WARN"}  ${text}`);
}
const has = (value: unknown, entry: string) => Array.isArray(value) && value.includes(entry);

try {
  const { url, metadata: m } = await discover(issuer);
  console.log(`Metadata: ${url}\n`);
  report(m.issuer === issuer, "must", `issuer is exactly "${issuer}" (got "${m.issuer}")`);
  report(!!m.authorization_endpoint && !!m.token_endpoint, "must", "authorization and token endpoints are listed");
  report(!!m.jwks_uri, "must", "jwks_uri is listed (this server validates JWT access tokens)");
  report(has(m.code_challenge_methods_supported, "S256"), "must", "code_challenge_methods_supported includes S256");
  report(has(m.token_endpoint_auth_methods_supported, "none"), "should", "public clients are allowed (token auth method: none)");
  report(
    m.client_id_metadata_document_supported === true || !!m.registration_endpoint,
    "should",
    "clients can register themselves. If not, create one in the portal and give the client its ID",
  );
  report(m.authorization_response_iss_parameter_supported === true, "should", "returns iss in authorization responses");
  console.log("\nNot visible in metadata, so test by signing in: the token's aud, and the consent screen.");
} catch (error) {
  report(false, "must", error instanceof Error ? error.message : String(error));
}
process.exitCode = blocked ? 1 : 0;
