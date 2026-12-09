// Runs everything locally and connects with the MCP SDK's own OAuth client, so discovery,
// registration, PKCE, resource indicators and the token exchange are the real thing.
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import type { Server } from "node:http";
import { after, before, test } from "node:test";
import { Client, type OAuthClientProvider, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import { DEMO_CLIENT_ID, DEMO_REDIRECT_URIS, GYG_API_KEY, GYG_URL, MCP_URL, STAND_IN_URL } from "../src/config.ts";
import { startGygApi } from "../src/gyg-api.ts";
import { startMcpServer } from "../src/mcp-server.ts";
import { startStandIn } from "../src/stand-in.ts";

const CALLBACK = DEMO_REDIRECT_URIS[0]!;
const servers: Server[] = [];

before(async () => {
  servers.push(await startGygApi(), await startStandIn());
  servers.push(await startMcpServer());
});
after(() => servers.forEach((s) => (s.closeAllConnections(), s.close())));

/** Plays the user's browser: signs in, accepts the consent screen, returns the callback URL. */
async function signInAndConsent(authorizeUrl: URL, login: string) {
  const cookies = new Map<string, string>();
  const screens: string[] = [];
  let url = authorizeUrl;
  let body: URLSearchParams | undefined;
  for (let hop = 0; hop < 15; hop++) {
    const res = await fetch(url, {
      method: body ? "POST" : "GET",
      body,
      redirect: "manual",
      headers: { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; ") },
    });
    for (const cookie of res.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
      if (value) cookies.set(name!, value);
      else cookies.delete(name!);
    }
    body = undefined;
    const location = res.headers.get("location");
    if (location) {
      url = new URL(location, url);
      if (url.href.startsWith(CALLBACK)) return { callback: url, screens };
      continue;
    }
    const html = await res.text();
    const prompt = /name="prompt" value="(\w+)"/.exec(html)?.[1];
    assert.ok(prompt, `unexpected page at ${url}: ${res.status} ${html.slice(0, 500)}`);
    screens.push(prompt === "consent" ? html : prompt);
    url = new URL(/action="([^"]+)"/.exec(html)![1]!, url);
    body = new URLSearchParams(prompt === "login" ? { prompt, login, password: "x" } : { prompt });
  }
  throw new Error("sign-in did not finish");
}

async function connect(login: string, clientId?: string) {
  const saved: Record<string, any> = clientId ? { client: { client_id: clientId } } : {};
  let authorizeUrl: URL | undefined;
  const provider: OAuthClientProvider = {
    redirectUrl: CALLBACK,
    clientMetadata: {
      client_name: "Test agent",
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    },
    clientInformation: () => saved.client,
    saveClientInformation: (v) => void (saved.client = v),
    tokens: () => saved.tokens,
    saveTokens: (v) => void (saved.tokens = v),
    codeVerifier: () => saved.verifier,
    saveCodeVerifier: (v) => void (saved.verifier = v),
    discoveryState: () => saved.discovery,
    saveDiscoveryState: (v) => void (saved.discovery = v),
    redirectToAuthorization: (url) => void (authorizeUrl = url),
  };

  const first = new StreamableHTTPClientTransport(MCP_URL, { authProvider: provider });
  await assert.rejects(new Client({ name: "test", version: "1" }).connect(first), UnauthorizedError);
  assert.ok(authorizeUrl);
  const { callback, screens } = await signInAndConsent(authorizeUrl, login);
  await first.finishAuth(callback.searchParams);

  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(MCP_URL, { authProvider: provider }));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result: any = await client.callTool({ name, arguments: args });
    const text: string = result.content[0].text;
    return result.isError ? { error: text } : JSON.parse(text);
  };
  return { client, call, authorizeUrl, screens, saved };
}

const order = (itemId: string, quantity: number) => ({ items: [{ itemId, quantity }] });

const kitchen = async (customerId: string): Promise<any[]> =>
  (await fetch(`${GYG_URL}/orders?customerId=${customerId}`, { headers: { "x-api-key": GYG_API_KEY } })).json();

async function phoneFormFor(login: string) {
  const html = await (await fetch(`${STAND_IN_URL}/phone`)).text();
  return html.split("<form").find((f) => f.includes(`<small>${login}</small>`));
}

async function answer(url: string, value: "approve" | "deny") {
  await fetch(url, { method: "POST", body: new URLSearchParams({ answer: value }) });
}

async function answerPhone(login: string, value: "approve" | "deny") {
  const form = await phoneFormFor(login);
  assert.ok(form, `no prompt on the phone for ${login}`);
  await answer(`${STAND_IN_URL}${/action="([^"]+)"/.exec(form)![1]}`, value);
}

const post = (token?: string) =>
  fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

test("without a token, the server says where to get one", async () => {
  const res = await post();
  assert.equal(res.status, 401);
  const metadataUrl = /resource_metadata="([^"]+)"/.exec(res.headers.get("www-authenticate") ?? "")?.[1];
  assert.ok(metadataUrl);
  const metadata: any = await (await fetch(metadataUrl)).json();
  assert.equal(metadata.resource, MCP_URL.href);
  assert.deepEqual(metadata.authorization_servers.map((u: string) => u.replace(/\/$/, "")), [STAND_IN_URL]);
});

test("the user signs in, consents, and the agent acts as that user", async () => {
  const { call, client, authorizeUrl, screens } = await connect("alice");
  assert.equal(authorizeUrl.searchParams.get("resource"), MCP_URL.href);
  assert.equal(authorizeUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(screens[0], "login");
  assert.match(screens[1]!, /burrito:order/);
  assert.deepEqual(authorizeUrl.searchParams.get("scope")?.split(" ").sort(), ["burrito:order", "openid"]);

  assert.deepEqual(
    (await client.listTools()).tools.map((t) => t.name).sort(),
    ["cancel_approval", "check_approval", "get_menu", "list_orders", "place_order", "use_passkey", "whoami"],
  );
  assert.equal((await call("whoami")).userId, "alice");
  assert.ok((await call("get_menu")).length > 0);
});

test("the menu comes with a page that has a picture of every item", async () => {
  const { client } = await connect("olivia");
  const tool = (await client.listTools()).tools.find((t) => t.name === "get_menu")!;
  const uri: string = (tool._meta as any).ui.resourceUri;
  const page: any = (await client.readResource({ uri })).contents[0];
  assert.equal(page.mimeType, "text/html;profile=mcp-app");

  const result: any = await client.callTool({ name: "get_menu", arguments: {} });
  const pictures = await readdir(new URL("../src/menu-view/images/", import.meta.url));
  for (const item of result.structuredContent.items) {
    assert.match(item.price, /^\$\d+\.\d\d$/);
    assert.ok(item.description);
    assert.ok(pictures.includes(`${item.id}.svg`), `no picture of ${item.id}`);
    assert.ok(page.text.includes(item.id), `the page doesn't know ${item.id}`);
  }
});

test("clients on the previous MCP spec work too", async () => {
  const { saved } = await connect("trent");
  const send = async (method: string, params: object) => {
    const res = await fetch(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${saved.tokens.access_token}`,
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    return JSON.parse(text.startsWith("{") ? text : /^data: (.+)$/m.exec(text)![1]!).result;
  };
  const started = await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "old", version: "1" } });
  assert.equal(started.protocolVersion, "2025-06-18");
  const { content } = await send("tools/call", { name: "place_order", arguments: order("burrito", 1) });
  assert.equal(JSON.parse(content[0].text).status, "confirmed");
});

test("tokens that weren't issued for this server are refused", async () => {
  const { saved } = await connect("mallory");
  const token: string = saved.tokens.access_token;
  assert.equal((await post(token)).status, 200);
  assert.equal((await post("nonsense")).status, 401);
  assert.equal((await post(saved.tokens.id_token)).status, 401);
  const [head, payload, signature] = token.split(".");
  const claims = JSON.parse(Buffer.from(payload!, "base64url").toString());
  const forged = Buffer.from(JSON.stringify({ ...claims, sub: "alice" })).toString("base64url");
  assert.equal((await post(`${head}.${forged}.${signature}`)).status, 401);

  // Same user, same client, properly signed, but for a different resource.
  const verifier = "a".repeat(64);
  const { createHash } = await import("node:crypto");
  const url = new URL(`${STAND_IN_URL}/auth`);
  url.search = new URLSearchParams({
    client_id: saved.client.client_id,
    redirect_uri: CALLBACK,
    response_type: "code",
    scope: "openid burrito:order",
    resource: "http://localhost:9999/other",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();
  const { callback } = await signInAndConsent(url, "mallory");
  const other: any = await (
    await fetch(`${STAND_IN_URL}/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: saved.client.client_id,
        code: callback.searchParams.get("code")!,
        redirect_uri: CALLBACK,
        code_verifier: verifier,
      }),
    })
  ).json();
  assert.ok(other.access_token, JSON.stringify(other));
  assert.equal((await post(other.access_token)).status, 401);
});

test("works the way Authsignal does: client set up ahead of time, no scope claim", async () => {
  const { call, saved } = await connect("heidi", DEMO_CLIENT_ID);
  const claims = JSON.parse(Buffer.from(saved.tokens.access_token.split(".")[1], "base64url").toString());
  assert.equal(claims.scope, undefined);
  assert.equal(claims.aud, MCP_URL.href);
  assert.deepEqual(await call("whoami"), { userId: "heidi", clientId: DEMO_CLIENT_ID });
});

test("a small order goes straight through", async () => {
  const { call } = await connect("bob");
  const placed = await call("place_order", order("mini-burrito", 1));
  assert.equal(placed.status, "confirmed");
  assert.equal((await kitchen("bob")).length, 1);
});

test("ten burritos wait for the user, and one approval orders them once", async () => {
  const { call } = await connect("carol");
  const ten = order("burrito", 10);
  const asked = await call("place_order", ten);
  assert.equal(asked.status, "approval_required");
  assert.match(asked.message, /needs the user's approval: 10 x Chicken burrito \(\$149\.00\).*phone/);
  assert.match((await call("place_order", ten)).message, /Still waiting/);
  assert.match((await call("place_order", order("burrito", 9))).error, /hasn't answered an earlier request/);
  assert.equal((await call("get_menu")).length, 6);
  assert.equal((await kitchen("carol")).length, 0);

  await answerPhone("carol", "approve");
  const results = await Promise.all([1, 2, 3].map(() => call("place_order", ten)));
  assert.equal(results.filter((r) => r.status === "confirmed").length, 1);
  assert.equal((await kitchen("carol")).length, 1);
});

test("an approval doesn't cover a different order", async () => {
  const { call } = await connect("ivan");
  await call("place_order", order("burrito", 2));
  await answerPhone("ivan", "approve");
  assert.match((await call("place_order", order("burrito", 20))).message, /needs the user's approval: 20 x/);
  assert.equal((await kitchen("ivan")).length, 0);
});

test("denying cancels the order", async () => {
  const { call } = await connect("dave");
  await call("place_order", order("burrito", 10));
  await answerPhone("dave", "deny");
  assert.match((await call("place_order", order("burrito", 10))).error, /didn't approve/);
  assert.equal((await kitchen("dave")).length, 0);
});

test("someone without push gets a link instead", async () => {
  const { call } = await connect("emailonly-judy");
  const asked = await call("place_order", order("burrito", 10));
  assert.equal(asked.pushed, false);
  assert.equal(await phoneFormFor("emailonly-judy"), undefined);
  await answer(asked.approvalUrl, "approve");
  assert.equal((await call("place_order", order("burrito", 10))).status, "confirmed");
});

test("the menu page can wait for an approval, then place the order", async () => {
  const { call, client } = await connect("emailonly-peggy");
  const tool = (await client.listTools()).tools.find((t) => t.name === "check_approval")!;
  assert.deepEqual((tool._meta as any).ui.visibility, ["app"]); // agents don't see it
  assert.deepEqual(await call("check_approval"), { waiting: false });

  const first = await call("place_order", order("party-box", 1));
  assert.deepEqual(await call("check_approval"), { waiting: true });
  assert.equal((await call("place_order", order("party-box", 1))).approvalUrl, first.approvalUrl);

  // Changing their mind replaces the link, and the old one no longer orders anything.
  const second = await call("place_order", order("nachos", 2));
  assert.notEqual(second.approvalUrl, first.approvalUrl);
  await answer(first.approvalUrl, "approve");
  assert.equal((await call("place_order", order("nachos", 2))).status, "approval_required");
  assert.equal((await kitchen("emailonly-peggy")).length, 0);

  await answer(second.approvalUrl, "approve");
  assert.deepEqual(await call("check_approval"), { waiting: false });
  assert.equal((await call("place_order", order("nachos", 2))).status, "confirmed");
  assert.equal((await kitchen("emailonly-peggy")).length, 1);
});

test("someone with a passkey can choose to approve with it", async () => {
  const { call } = await connect("passkey-victor");
  assert.ok((await call("use_passkey")).error); // nothing to approve yet
  const asked = await call("place_order", order("party-box", 1));
  assert.equal(asked.passkey, true);
  const { approvalUrl } = await call("use_passkey");
  assert.notEqual(approvalUrl, asked.approvalUrl);
  await answer(asked.approvalUrl, "approve"); // the first link no longer counts
  assert.deepEqual(await call("check_approval"), { waiting: true });
  await answer(approvalUrl, "approve");
  assert.equal((await call("place_order", order("party-box", 1))).status, "confirmed");
});

test("several menu pages waiting for one approval only order once", async () => {
  const { call } = await connect("emailonly-wendy");
  const { approvalId, approvalUrl } = await call("place_order", order("party-box", 1));
  assert.equal((await call("place_order", order("party-box", 1))).approvalId, approvalId); // a second page, same approval
  assert.deepEqual(await call("check_approval", { approvalId }), { status: "waiting" });

  await answer(approvalUrl, "approve");
  const statuses = await Promise.all([1, 2, 3].map(() => call("check_approval", { approvalId })));
  assert.deepEqual(statuses.map((s) => s.status).sort(), ["approved", "used", "used"]);
  assert.equal((await call("place_order", order("party-box", 1))).status, "confirmed");
  assert.deepEqual(await call("check_approval", { approvalId }), { status: "used" });
  assert.equal((await kitchen("emailonly-wendy")).length, 1);
});

test("a page whose order was replaced doesn't take that as approval", async () => {
  const { call } = await connect("emailonly-xavier");
  const first = await call("place_order", order("party-box", 1));
  await call("cancel_approval");
  assert.deepEqual(await call("check_approval", { approvalId: first.approvalId }), { status: "replaced" });

  const second = await call("place_order", order("party-box", 1));
  await call("cancel_approval", { approvalId: first.approvalId }); // the first page can't cancel it
  assert.ok((await call("use_passkey", { approvalId: first.approvalId })).error);
  assert.deepEqual(await call("check_approval", { approvalId: first.approvalId }), { status: "replaced" });
  assert.deepEqual(await call("check_approval", { approvalId: second.approvalId }), { status: "waiting" });

  await answer(second.approvalUrl, "deny");
  assert.deepEqual(await call("check_approval", { approvalId: second.approvalId }), { status: "refused" });
});

test("starting over gets a new link", async () => {
  const { call } = await connect("emailonly-ursula");
  const first = await call("place_order", order("party-box", 1));
  await call("cancel_approval");
  assert.deepEqual(await call("check_approval"), { waiting: false });
  const second = await call("place_order", order("party-box", 1));
  assert.notEqual(second.approvalUrl, first.approvalUrl);
  await answer(first.approvalUrl, "approve");
  assert.equal((await call("place_order", order("party-box", 1))).status, "approval_required");
});

test("an approval link that ran out is replaced", async (t) => {
  const { call } = await connect("emailonly-quinn");
  const first = await call("place_order", order("burrito", 10));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2 * 60_000 + 1 });
  const second = await call("place_order", order("burrito", 10));
  t.mock.timers.reset();
  assert.equal(second.status, "approval_required");
  assert.notEqual(second.approvalUrl, first.approvalUrl);
});

test("someone with nothing enrolled can't order, and the agent gets no link to enroll with", async () => {
  const { call } = await connect("unenrolled-ken");
  for (const quantity of [1, 10]) {
    const { error } = await call("place_order", order("mini-burrito", quantity));
    assert.match(error, /no way to approve/);
    assert.doesNotMatch(error, /http/);
  }
  assert.equal((await kitchen("unenrolled-ken")).length, 0);
});

test("if Authsignal is down, reading works and ordering doesn't", async () => {
  const { call } = await connect("outage-lee");
  assert.ok((await call("get_menu")).length > 0);
  assert.match((await call("place_order", order("mini-burrito", 1))).error, /Couldn't check/);
  assert.equal((await kitchen("outage-lee")).length, 0);
});

test("splitting a big order into small ones doesn't get around the rules", async () => {
  const { call } = await connect("erin");
  const placed = await Promise.all(Array.from({ length: 10 }, () => call("place_order", order("mini-burrito", 1))));
  assert.equal(placed.filter((p) => p.status === "confirmed").length, 3);
  assert.equal((await kitchen("erin")).length, 3);
});

test("one burrito is low risk, and a party box isn't", async () => {
  const { call } = await connect("rupert");
  assert.equal((await call("place_order", order("burrito", 1))).status, "confirmed");

  const asked = await call("place_order", order("party-box", 1));
  assert.equal(asked.status, "approval_required");
  assert.equal(asked.pushed, true);
  assert.equal(asked.summary, "1 x Burrito party box ($149.00)");
  assert.ok(asked.approvalUrl); // for the other ways to approve
  assert.equal((await kitchen("rupert")).length, 1);
});

test("someone who hasn't verified for two days has to, even for one burrito", async () => {
  const { call } = await connect("stale-sybil");
  assert.equal((await call("place_order", order("burrito", 1))).status, "approval_required");
});

test("bad input is refused, and people see only their own orders", async () => {
  const frank = await connect("frank");
  const grace = await connect("grace");
  await frank.call("place_order", order("mini-burrito", 1));
  assert.equal((await frank.call("list_orders")).length, 1);
  assert.equal((await grace.call("list_orders")).length, 0);
  assert.match((await frank.call("place_order", order("sushi", 1))).error, /No menu item/);
  assert.ok((await frank.call("place_order", order("mini-burrito", -5))).error);
});
