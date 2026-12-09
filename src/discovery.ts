// Finds an authorization server's metadata the way MCP clients do (spec 2026-07-28).
import { type OAuthMetadata } from "@modelcontextprotocol/server";

export type Metadata = OAuthMetadata & Record<string, unknown> & { jwks_uri: string };

export function discoveryUrls(issuer: string): string[] {
  const { origin, pathname } = new URL(issuer);
  const path = pathname.replace(/\/$/, "");
  const urls = [
    `${origin}/.well-known/oauth-authorization-server${path}`,
    `${origin}/.well-known/openid-configuration${path}`,
  ];
  if (path) urls.push(`${origin}${path}/.well-known/openid-configuration`);
  return urls;
}

export async function discover(issuer: string): Promise<{ url: string; metadata: Metadata }> {
  const tried: string[] = [];
  for (const url of discoveryUrls(issuer)) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) return { url, metadata: (await res.json()) as Metadata };
      tried.push(`${url} -> ${res.status}`);
    } catch (error) {
      tried.push(`${url} -> ${error instanceof Error ? error.message : error}`);
    }
  }
  throw new Error(`No metadata document found for ${issuer}:\n  ${tried.join("\n  ")}`);
}
