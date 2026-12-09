// Runs inside the chat, in the browser. It shows the menu for get_menu, and the order for place_order.
import { App, applyDocumentTheme, applyHostStyleVariables, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { type CodeMethod, openApproval } from "./authsignal.ts";
import burrito from "./images/burrito.svg";
import churros from "./images/churros.svg";
import miniBurrito from "./images/mini-burrito.svg";
import nachos from "./images/nachos.svg";
import partyBox from "./images/party-box.svg";
import softDrink from "./images/soft-drink.svg";

interface MenuCard {
  id: string;
  name: string;
  description: string;
  price: string;
}

interface Order {
  items: { itemId: string; quantity: number }[];
}

interface OrderResult {
  status: "confirmed" | "approval_required";
  summary: string;
  orderNumber?: string;
  approvalId?: string;
  pushed?: boolean;
  passkey?: boolean;
  approvalUrl?: string;
}

interface Panel {
  title: string;
  lines?: string[];
  buttons?: { label: string; onclick: () => void }[];
  urgent?: boolean;
  /** Lets the user go back to the menu, on phones, where the order takes its place. */
  back?: boolean;
  /** Asks for a code, and is given what the user types. */
  code?: (code: string) => Promise<boolean>;
}

const IMAGES: Record<string, string> = {
  burrito,
  churros,
  "mini-burrito": miniBurrito,
  nachos,
  "party-box": partyBox,
  "soft-drink": softDrink,
};

const CHECK_EVERY_MS = 2_000;
const GIVE_UP_AFTER_MS = 5 * 60_000;
const FRAME_LOADS_WITHIN_MS = 8_000;

const menu = document.querySelector<HTMLElement>("#menu")!;
const panel = document.querySelector<HTMLElement>("#order")!;
const isPhone = matchMedia("(max-width: 480px)"); // the same as in the CSS
const app = new App({ name: "Burrito menu", version: "0.2.0" });

let latest = 0; // ordering something else stops the wait for the last thing
let waitingFor: string | undefined; // the ID of the approval it's waiting for
let agentOrder: Order | undefined; // what the agent asked for, if it was place_order that opened this page

function element<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]>, ...children: Node[]) {
  const el = document.createElement(tag);
  Object.assign(el, props);
  el.append(...children);
  return el;
}

function show({ title, lines = [], buttons = [], urgent = false, back = false, code }: Panel) {
  if (back && isPhone.matches && !menu.hidden) buttons = [...buttons, { label: "Back to menu", onclick: backToMenu }];
  panel.className = urgent ? "urgent" : "";
  panel.replaceChildren(
    element("h2", { textContent: title }),
    ...lines.map((textContent) => element("p", { textContent })),
    ...(code ? codeBox(code) : []),
    ...(buttons.length
      ? [element("div", { className: "buttons" }, ...buttons.map(({ label, onclick }) => element("button", { type: "button", textContent: label, onclick })))]
      : []),
  );
}

function backToMenu() {
  const approvalId = waitingFor;
  latest++;
  waitingFor = undefined;
  panel.className = "";
  panel.replaceChildren();
  if (!approvalId) return;
  app.callServerTool({ name: "cancel_approval", arguments: { approvalId } }).catch(() => {}); // ordering again replaces it anyway
}

function setBusy(busy: boolean) {
  for (const button of menu.querySelectorAll<HTMLButtonElement>(".buy button")) button.disabled = busy;
}

/** Runs one step of an order, and shows the user if it goes wrong. */
async function attempt(step: () => Promise<void>) {
  try {
    await step();
  } catch {
    show({ title: "Something went wrong", lines: ["Ask for it in the chat instead."], back: true });
  }
}

// The same tool the agent uses, so Authsignal checks these orders too.
async function placeOrder(order: Order): Promise<void> {
  const turn = ++latest;
  waitingFor = undefined;
  show({ title: "Placing your order..." });
  setBusy(true);
  const result = await app.callServerTool({ name: "place_order", arguments: { ...order } }).finally(() => setBusy(false));
  await showResult(order, result, turn);
}

async function showResult(order: Order, { isError, content, structuredContent }: CallToolResult, turn: number) {
  const result = structuredContent as unknown as OrderResult | undefined;
  if (isError || !result) {
    const reason = content?.[0]?.type === "text" ? content[0].text : "It was refused.";
    return show({ title: "Not ordered", lines: [reason], buttons: [button("Try again", () => placeOrder(order))], back: true });
  }
  if (result.status === "approval_required") return askForApproval(order, result, turn);

  show({ title: "Order confirmed", lines: [result.summary, `Order number ${result.orderNumber}`], back: true });
  const note = `Confirmed: ${result.summary}, order number ${result.orderNumber}. Only order more if the user asks.`;
  // So the agent knows. If it can't be told, the order still stands.
  await app.updateModelContext({ content: [{ type: "text", text: note }] }).catch(() => {});
}

async function statusOf(approvalId: string) {
  const { isError, structuredContent } = await app.callServerTool({ name: "check_approval", arguments: { approvalId } });
  if (isError) throw new Error("Couldn't check the approval");
  type Status = "waiting" | "approved" | "refused" | "used" | "replaced";
  const { status, waiting } = structuredContent as { status?: Status; waiting?: boolean };
  return status ?? (waiting ? "waiting" : "approved"); // a client with an old list of tools might not send the ID
}

/** Asks again from the start, because an approval link only works once. */
async function startOver(order: Order) {
  await app.callServerTool({ name: "cancel_approval", arguments: {} });
  await placeOrder(order);
}

async function askForApproval(order: Order, { summary, approvalId, pushed, passkey, approvalUrl }: OrderResult, turn: number) {
  const title = "Approval required";
  waitingFor = approvalId;
  const notApproved = (reason: string) => {
    latest++;
    show({ title: reason, lines: [summary, "Nothing was ordered."], buttons: [button("Try again", () => startOver(order))], back: true });
  };

  // Some clients only let the page place an order right after a click, and approving it can take longer than that.
  const finish = () =>
    placeOrder(order).catch(() => {
      show({ title: "Approved", lines: [summary], buttons: [button("Place order", () => placeOrder(order))], urgent: true });
    });

  /** Acts on whatever the user has decided. Returns whether they have. There can be other cards waiting for the same thing. */
  const settle = async () => {
    const status = await statusOf(approvalId!);
    if (turn !== latest) return true;
    if (status === "approved") await finish();
    if (status === "refused") notApproved("Not approved");
    if (status === "used") show({ title: "Already approved", lines: [summary, "Another card is handling it."], back: true });
    if (status === "replaced") show({ title: "Not ordered", lines: [summary, "You've started another order since."], back: true });
    return status !== "waiting";
  };

  const useBrowser = async (url = approvalUrl!) => {
    const { isError } = await app.openLink({ url });
    if (turn !== latest) return;
    if (isError) return showChoices(); // they decided not to open it
    show({ title, lines: [summary, "Finish approving it in your browser."], urgent: true });
  };

  // Passkeys don't work inside another site's page, so this always opens the browser.
  const usePasskey = async () => {
    show({ title, lines: [summary, "Opening your browser..."], urgent: true }); // with no buttons, so it's only opened once
    const { isError, structuredContent } = await app.callServerTool({ name: "use_passkey", arguments: { approvalId: approvalId! } });
    if (isError) throw new Error("Couldn't start the passkey");
    await useBrowser((structuredContent as { approvalUrl: string }).approvalUrl);
  };

  // Authsignal's own page, or a code if the client doesn't let us show that.
  const useAnotherWay = async () => {
    if (!canEmbed(approvalUrl!)) return useCode();
    show({ title, lines: [summary], urgent: true });
    const result = await embed(approvalUrl!);
    if (turn !== latest) return;
    if (result === "blocked") return useCode();
    if (!(await settle())) notApproved("Not approved");
  };

  const useCode = async () => {
    show({ title, lines: [summary, "One moment..."], urgent: true });
    const approval = await openApproval(approvalUrl!);
    if (turn !== latest) return;
    if (!approval) return useBrowser();

    const enterCode = async (method: CodeMethod) => {
      show({ title, lines: [summary, "One moment..."], urgent: true });
      if (!(await approval.send(method))) throw new Error("The code wasn't sent");
      if (turn !== latest) return;
      const hint = {
        SMS: `Enter the code we texted to ${approval.phoneNumber ?? "you"}.`,
        EMAIL_OTP: `Enter the code we emailed to ${approval.email ?? "you"}.`,
        AUTHENTICATOR_APP: "Enter the code from your authenticator app.",
      }[method];
      const others = approval.methods.length > 1 ? [button("Use another way", choose)] : [];
      const again = method !== "AUTHENTICATOR_APP" ? [button("Send a new code", () => enterCode(method))] : [];
      show({ title, lines: [summary, hint], buttons: [...again, ...others], urgent: true, code: (code) => check(method, code) });
    };
    const check = async (method: CodeMethod, code: string) => {
      const result = await approval.verify(method, code);
      if (turn !== latest || result === "wrong code") return result !== "wrong code";
      if (result === "failed") throw new Error("The code couldn't be checked");
      await settle();
      return true;
    };
    const choose = async () => {
      const labels = { SMS: "Text me a code", EMAIL_OTP: "Email me a code", AUTHENTICATOR_APP: "Use my authenticator app" };
      const buttons = approval.methods.map((method) => button(labels[method], () => enterCode(method)));
      show({ title, lines: [summary, "How do you want to approve it?"], buttons, urgent: true });
    };
    const [only, ...rest] = approval.methods;
    if (!only) return startOver(order); // the link had already been used
    await (rest.length ? choose() : enterCode(only));
  };

  const showChoices = () =>
    show({
      title,
      lines: [summary, pushed ? "We've sent a push notification to your GYG app to approve." : "Confirm it's you, and we'll place this order."],
      buttons: approvalUrl
        ? [
            ...(passkey ? [button(pushed ? "Use your passkey instead" : "Use your passkey", usePasskey)] : []),
            button(pushed || passkey ? "Use another verification method" : "Approve", useAnotherWay),
          ]
        : [],
      urgent: true,
      back: true,
    });
  showChoices();

  const giveUpAt = Date.now() + GIVE_UP_AFTER_MS;
  while (Date.now() < giveUpAt) {
    await new Promise((resolve) => setTimeout(resolve, CHECK_EVERY_MS));
    if (turn !== latest) return;
    if (await settle()) return;
  }
  notApproved("Not approved in time");
}

const button = (label: string, run: () => Promise<void>) => ({ label, onclick: () => void attempt(run) });

function canEmbed(url: string) {
  const { origin } = new URL(url);
  if (origin !== document.body.dataset.approvalOrigin) return false;
  const allowed = app.getHostCapabilities()?.sandbox?.csp?.frameDomains;
  return !allowed || allowed.includes(origin); // some clients don't say, so try it and see
}

/** Shows Authsignal's own page. What the user types there goes to Authsignal, not to the agent or this server. */
async function embed(url: string): Promise<"closed" | "blocked"> {
  const frame = element("iframe", { src: `${url}&mode=popup`, title: "Approve with Authsignal" });
  const listening = new AbortController();
  const { signal } = listening;
  try {
    return await new Promise((resolve) => {
      const timer = setTimeout(() => resolve("blocked"), FRAME_LOADS_WITHIN_MS);
      const onViolation = ({ effectiveDirective }: SecurityPolicyViolationEvent) => effectiveDirective === "frame-src" && resolve("blocked");
      document.addEventListener("securitypolicyviolation", onViolation, { signal });
      window.addEventListener(
        "message",
        ({ source, data }) => {
          if (source !== frame.contentWindow) return;
          const event = typeof data === "string" ? data : "";
          if (event.includes("AUTHSIGNAL_READY")) clearTimeout(timer);
          if (event.includes("AUTHSIGNAL_CLOSE_POPUP")) resolve("closed");
          if (typeof data?.height === "number") frame.style.height = `${Math.min(Math.max(data.height, 200), 700)}px`;
        },
        { signal },
      );
      panel.append(frame);
    });
  } finally {
    listening.abort();
    frame.remove();
  }
}

/** A box for a 6-digit code. `check` returns whether the code was right. It's not a form, because MCP clients can block those. */
function codeBox(check: (code: string) => Promise<boolean>) {
  const input = element("input", { className: "code", inputMode: "numeric", maxLength: 6, placeholder: "000000" });
  input.setAttribute("autocomplete", "one-time-code");
  input.setAttribute("aria-label", "6-digit code");
  const problem = element("p", { className: "problem" });
  input.oninput = () => {
    input.value = input.value.replace(/\D/g, "");
    if (input.value.length < 6) return;
    input.disabled = true;
    problem.textContent = "Checking...";
    void attempt(async () => {
      if (await check(input.value)) return;
      problem.textContent = "That code didn't work. Try again.";
      input.disabled = false;
      input.value = "";
      input.focus();
    });
  };
  setTimeout(() => input.focus());
  return [input, problem];
}

function card({ id, name, description, price }: MenuCard) {
  const order = { items: [{ itemId: id, quantity: 1 }] };
  const button = element("button", { type: "button", textContent: "Order", onclick: () => void attempt(() => startOver(order)) });
  button.setAttribute("aria-label", `Order ${name}, ${price}`);
  return element(
    "li",
    { className: "card" },
    element("img", { src: IMAGES[id] ?? "", alt: "" }),
    element(
      "div",
      { className: "details" },
      element("h2", { textContent: name }),
      element("p", { textContent: description }),
      element("div", { className: "buy" }, element("span", { className: "price", textContent: price }), button),
    ),
  );
}

function useHostStyle(context: McpUiHostContext | undefined) {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
  const inset = context?.safeAreaInsets;
  if (inset) document.body.style.padding = `${inset.top}px ${inset.right}px ${inset.bottom}px ${inset.left}px`;
}

app.ontoolinput = ({ arguments: args }) => {
  if (!args?.items) return;
  agentOrder = args as unknown as Order;
  menu.hidden = true;
  show({ title: "Placing your order..." });
};

app.ontoolresult = (result) => {
  if (agentOrder) {
    const order = agentOrder;
    return void attempt(() => showResult(order, result, ++latest));
  }
  const items = (result.structuredContent as { items?: MenuCard[] } | undefined)?.items;
  menu.removeAttribute("aria-busy");
  menu.replaceChildren(...(items ?? []).map(card));
  if (!items) show({ title: "The menu didn't load" });
};

app.onhostcontextchanged = useHostStyle;

await app.connect();
useHostStyle(app.getHostContext());

if (document.body.dataset.log !== undefined) {
  // Which touches get through. The client can keep some for itself.
  const touches: string[] = [];
  for (const type of ["pointerdown", "pointerup", "pointercancel", "touchmove", "click"]) {
    document.addEventListener(
      type,
      () => {
        touches.push(type);
        if (touches.length > 1) return; // the rest go with the first
        setTimeout(() => {
          const report = JSON.stringify({ touches: touches.splice(0).slice(0, 20) });
          app.callServerTool({ name: "report_view", arguments: { report } }).catch(() => {});
        }, 1_500);
      },
      { capture: true, passive: true },
    );
  }
  const { name, version } = app.getHostVersion() ?? {};
  const { platform, userAgent } = app.getHostContext() ?? {};
  const sandbox = app.getHostCapabilities()?.sandbox;
  await new Promise((resolve) => setTimeout(resolve, 2_000)); // for the client to fit itself to the page
  const size = { given: app.getHostContext()?.containerDimensions, shown: [innerWidth, innerHeight], needed: document.documentElement.scrollHeight };
  const report = JSON.stringify({ name, version, platform, userAgent, page: location.origin, sandbox, size });
  await app.callServerTool({ name: "report_view", arguments: { report } }).catch(() => {});
}
