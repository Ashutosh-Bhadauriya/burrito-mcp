// Puts Authsignal in front of an MCP server's tools, so its rules decide whether each call
// runs, is refused, or waits for the user.
//
// Each call starts an Authsignal flow. Most finish at once. If one doesn't, the user has to approve it first.
//
// - approvals go to the user's phone when they have push enrolled, and fall back to a link
// - an approval covers the terms the user saw, so it can't be used after a price change
// - sensitive calls run one at a time per user, so one approval can't run a tool twice
// - waiting for approval isn't reported as an error
// - approvals are kept in memory
import { createHash, randomUUID } from "node:crypto";
import { Authsignal, type CustomData, FlowState, type StartFlowResponse, UserActionState, VerificationMethod } from "@authsignal/node";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { AUTHSIGNAL_API_URL, AUTHSIGNAL_SECRET_KEY, PRETEND_HOURS_SINCE_VERIFIED } from "./config.ts";

// How long Authsignal keeps a flow going, unless the tenant changes it.
const APPROVAL_TTL_MS = 10 * 60 * 1000;
// How long to leave someone before asking again. A flow's link only opens once, so they may need a new one.
const REQUEST_TTL_MS = 2 * 60 * 1000;

type Args = Record<string, unknown>;

export interface Description {
  custom: Record<string, string | number>;
  terms: string;
}

export interface Options {
  userId: string;
  /** Called before a sensitive tool is checked. */
  getReady?: (userId: string) => Promise<void>;
  /** The Authsignal flow that decides about a tool. */
  flow: (tool: string) => string;
  /** Tools that spend or change something. These are refused if Authsignal can't be reached. */
  sensitive: (tool: string) => boolean;
  /** `custom` is what rules can see. `terms` is what the user is agreeing to. */
  describe: (tool: string, args: Args) => Promise<Description>;
  /** Turns an error from `describe` or a tool into something the agent can read. */
  onError: (error: unknown) => CallToolResult;
}

/** `used` means something else is finishing it, or has. `replaced` means the user has since been asked about something else. */
export type ApprovalStatus = "waiting" | "approved" | "refused" | "used" | "replaced";

interface PendingApproval {
  /** Tells approvals apart. Unlike `id`, it stays the same if the user switches to their passkey. */
  approvalId: string;
  flow: string;
  custom: CustomData;
  id: string;
  token: string;
  fingerprint: string;
  terms: string;
  expiresAt: number;
  pushed: boolean;
  passkey: boolean;
  refused: boolean;
  url: string;
  requestExpiresAt: number;
}

interface Outcome {
  status: "approval_required" | "refused";
  message: string;
  approvalId?: string;
  summary?: string;
  pushed?: boolean;
  /** Whether they have one to approve it with. */
  passkey?: boolean;
  approvalUrl?: string;
}

const refused = (message: string): Outcome => ({ status: "refused", message });

function approvalRequired(lead: string, { approvalId, terms, pushed, passkey, url, requestExpiresAt }: PendingApproval): Outcome {
  const approvalUrl = requestExpiresAt > Date.now() ? url : undefined;
  const ways = [pushed && "It has been sent to their phone.", approvalUrl && `They can approve it at ${approvalUrl}`];
  const message = [lead, ...ways].filter(Boolean).join(" ");
  return { status: "approval_required", message, approvalId, summary: terms, pushed, passkey, approvalUrl };
}

// Waiting for the user isn't an error. Clients show errors in red, and agents try to work around them.
const toResult = (outcome: Outcome): CallToolResult =>
  outcome.status === "refused"
    ? { isError: true, content: [{ type: "text", text: outcome.message }] }
    : { content: [{ type: "text", text: JSON.stringify(outcome, null, 2) }], structuredContent: { ...outcome } };

/** A page of Authsignal's that tries to close itself. Some apps open links in a window that the user has to close. */
function closePage(approvalUrl: string) {
  const { origin, searchParams } = new URL(approvalUrl);
  const tenant = searchParams.get("tenant");
  const region = searchParams.get("region");
  return tenant && region ? `${origin}/close-window?${new URLSearchParams({ tenant, region })}` : undefined;
}

export function createAuthsignalGuard() {
  const authsignal = new Authsignal({ apiSecretKey: AUTHSIGNAL_SECRET_KEY, apiUrl: AUTHSIGNAL_API_URL });
  const pending = new Map<string, PendingApproval>(); // by user: one prompt at a time
  const used = new Set<string>(); // the IDs of approvals that have been acted on
  const queues = new Map<string, Promise<unknown>>(); // by user

  function startFlow(userId: string, flow: string, custom: CustomData, redirectUrl?: string) {
    const request = { actionCode: flow, user: { userId }, attributes: { custom }, redirectUrl };
    return authsignal.startFlow(request) as Promise<StartFlowResponse & { challengeId: string }>; // missing from the SDK's types
  }

  function callFlow(path: string, token: string) {
    return fetch(`${AUTHSIGNAL_API_URL}/client/flows${path}`, {
      method: "POST",
      headers: { "x-authsignal-challenge-token": token, "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(10_000),
    });
  }

  /** Whether the user has approved it, refused it, or done neither yet. */
  async function stateOf(userId: string, approval: PendingApproval) {
    if (approval.pushed && !approval.refused) {
      // Nothing happens when they answer on their phone until something asks. This stops working if they open the
      // link instead, and then the browser asks.
      const answer = await callFlow("/verify/push", approval.token);
      approval.refused = answer.ok && ((await answer.json()) as { status: string }).status === "REJECTED";
    }
    if (approval.refused) return UserActionState.CHALLENGE_FAILED;
    return (await authsignal.getAction({ userId, action: approval.flow, idempotencyKey: approval.id })).state;
  }

  // Rules have a "Last verified at" of their own, but it misses anyone who signed in through a flow.
  async function hoursSinceVerified(userId: string) {
    if (PRETEND_HOURS_SINCE_VERIFIED) return PRETEND_HOURS_SINCE_VERIFIED;
    const authenticators = await authsignal.getAuthenticators({ userId });
    const byUser = authenticators.filter((a) => a.verificationMethod !== VerificationMethod.PUSH); // phone apps renew theirs by themselves
    const times = byUser.map((a) => Date.parse(a.lastVerifiedAt ?? ""));
    const latest = Math.max(0, ...times.filter(Number.isFinite)); // never verified counts as a very long time ago
    return Math.floor((Date.now() - latest) / (60 * 60 * 1000));
  }

  /** What the flow's rules need to know about the user. */
  async function signalsFor(userId: string) {
    const [user, hours] = await Promise.all([authsignal.getUser({ userId }), hoursSinceVerified(userId)]);
    // Rules in a flow started by a server can't see data saved on the user, only what's sent here.
    return { ...user.custom, hoursSinceVerified: hours };
  }

  /** Returns why the call can't run yet, or undefined if it can. */
  async function check(tool: string, args: Args, described: Description, options: Options): Promise<Outcome | undefined> {
    const { userId } = options;
    const { custom, terms } = described;
    const flow = options.flow(tool);
    const fingerprint = createHash("sha256").update(JSON.stringify([tool, args, terms])).digest("hex");

    let waiting = pending.get(userId);
    if (waiting && waiting.expiresAt < Date.now()) {
      pending.delete(userId);
      waiting = undefined;
    }

    if (waiting?.fingerprint === fingerprint) {
      const state = await stateOf(userId, waiting);
      if (state !== UserActionState.CHALLENGE_REQUIRED) {
        pending.delete(userId);
        used.add(waiting.approvalId);
        return state === UserActionState.CHALLENGE_SUCCEEDED ? undefined : refused("The user didn't approve this, so it wasn't done.");
      }
      if (waiting.requestExpiresAt > Date.now()) return approvalRequired("Still waiting for the user.", waiting);
      // It ran out, so they get a new one.
    }

    if (options.sensitive(tool)) await options.getReady?.(userId);
    const signals = options.sensitive(tool) ? await signalsFor(userId) : {};
    const sent: CustomData = { ...signals, ...custom, tool, terms };
    const started = await startFlow(userId, flow, sent);
    const { state } = started.action;
    const authenticators = started.user?.authenticators ?? [];
    const has = (method: VerificationMethod) => authenticators.some((a) => a.verificationMethod === method);

    // It has to be the user who approves it, and with nothing enrolled there's no way to tell.
    if (options.sensitive(tool) && authenticators.length === 0) {
      return refused("The user has no way to approve this yet. Ask them to set up a sign-in method first.");
    }
    if (state === FlowState.CHALLENGE_SUCCEEDED) return undefined;
    if (state !== FlowState.CHALLENGE_REQUIRED) return refused("Blocked by policy. This wasn't done.");

    // Phones get one prompt at a time. A link is only used if the user opens it, so a new one just replaces the last.
    const unanswered = waiting?.pushed && waiting.requestExpiresAt > Date.now() ? waiting : undefined;
    if (unanswered && (await stateOf(userId, unanswered)) === UserActionState.CHALLENGE_REQUIRED) {
      return refused(`The user hasn't answered an earlier request yet: ${unanswered.terms}. Resolve that one first.`);
    }

    const approval: PendingApproval = {
      approvalId: randomUUID(),
      flow,
      custom: sent,
      id: started.challengeId,
      token: started.challengeToken,
      fingerprint,
      terms,
      expiresAt: Date.now() + APPROVAL_TTL_MS,
      pushed: false,
      passkey: has(VerificationMethod.PASSKEY),
      refused: false,
      url: started.challengeUrl,
      requestExpiresAt: Date.now() + REQUEST_TTL_MS,
    };
    pending.set(userId, approval);
    if (has(VerificationMethod.PUSH)) {
      const push = await callFlow("/challenge/push", approval.token);
      if (!push.ok) console.error(`Starting the push returned ${push.status}: ${await push.text()}`); // there's still the link
      approval.pushed = push.ok;
    }
    return approvalRequired(`This needs the user's approval: ${terms}.`, approval);
  }

  /** Asks the user again, for just their passkey this time. Returns where to do it. */
  async function usePasskey(userId: string, approvalId?: string) {
    const approval = pending.get(userId);
    if (!approval || (approvalId && approval.approvalId !== approvalId)) return undefined;
    const started = await startFlow(userId, approval.flow, { ...approval.custom, approveWith: "passkey" }, closePage(approval.url));
    if (started.action.state !== FlowState.CHALLENGE_REQUIRED) return undefined;
    approval.id = started.challengeId;
    approval.token = started.challengeToken;
    approval.url = started.challengeUrl;
    approval.pushed = false;
    approval.requestExpiresAt = Date.now() + REQUEST_TTL_MS;
    return approval.url;
  }

  /** Forgets what the user was asked, so that asking again starts over. */
  function forget(userId: string, approvalId?: string) {
    if (!approvalId || pending.get(userId)?.approvalId === approvalId) pending.delete(userId);
  }

  /** Only says `approved` once, so that if several pages are waiting, only one of them goes ahead. */
  async function statusOf(userId: string, approvalId: string): Promise<ApprovalStatus> {
    if (used.has(approvalId)) return "used";
    const approval = pending.get(userId);
    if (approval?.approvalId !== approvalId) return "replaced";
    const state = await stateOf(userId, approval);
    if (state === UserActionState.CHALLENGE_REQUIRED) return "waiting";
    if (state !== UserActionState.CHALLENGE_SUCCEEDED) return "refused";
    if (used.has(approvalId)) return "used";
    used.add(approvalId);
    return "approved";
  }

  /** What a push is asking the user to approve. */
  function termsOf(userId: unknown, id: unknown) {
    const approval = pending.get(String(userId));
    return approval?.id === id ? approval?.terms : undefined;
  }

  /** Whether the user still has a request to answer. */
  async function isWaiting(userId: string) {
    const waiting = pending.get(userId);
    return waiting !== undefined && (await stateOf(userId, waiting)) === UserActionState.CHALLENGE_REQUIRED;
  }

  async function call(tool: string, args: Args, options: Options, run: () => Promise<CallToolResult>) {
    const log = (result: string) =>
      console.log(JSON.stringify({ at: new Date().toISOString(), userId: options.userId, tool, args, result }));

    try {
      const described = await options.describe(tool, args);
      let outcome: Outcome | undefined;
      try {
        outcome = await check(tool, args, described, options);
      } catch (error) {
        log(`Authsignal check failed: ${error instanceof Error ? error.message : error}`);
        if (options.sensitive(tool)) outcome = refused("Couldn't check this with Authsignal, so it wasn't done. Try again.");
      }
      if (outcome) {
        log(`${outcome.status}: ${outcome.message.replace(/https?:\S+/g, "(link)")}`); // the link is a credential
        return toResult(outcome);
      }
      const result = await run();
      log("ran");
      return result;
    } catch (error) {
      log(`error: ${error instanceof Error ? error.message : error}`);
      return options.onError(error);
    }
  }

  function inTurn(userId: string, work: () => Promise<CallToolResult>) {
    const mine = (queues.get(userId) ?? Promise.resolve()).then(work);
    queues.set(userId, mine.catch(() => {}));
    return mine;
  }

  /** Guards every tool registered on `server` after this. */
  function withAuthsignal(server: McpServer, options: Options) {
    type Handler = (...params: unknown[]) => Promise<CallToolResult>;
    const register = server.registerTool.bind(server) as unknown as (name: string, config: object, handler: Handler) => unknown;
    const guarded = (tool: string, config: object, handler: Handler) =>
      register(tool, config, (...params) => {
        const args = (params.length > 1 ? params[0] : {}) as Args; // tools without input get only a context
        const work = () => call(tool, args, options, () => handler(...params));
        return options.sensitive(tool) ? inTurn(options.userId, work) : work();
      });
    server.registerTool = guarded as unknown as typeof server.registerTool;
  }

  return { withAuthsignal, isWaiting, statusOf, usePasskey, forget, termsOf };
}
