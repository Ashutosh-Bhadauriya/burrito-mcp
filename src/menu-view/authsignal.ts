// Lets the user approve an order with a code, without leaving the chat. The page calls Authsignal itself, so the code
// doesn't go through the agent or this project's server.

export type CodeMethod = "SMS" | "EMAIL_OTP" | "AUTHENTICATOR_APP";

const PATHS: Record<CodeMethod, { send?: string; verify: string }> = {
  SMS: { send: "/challenge/sms", verify: "/verify/sms" },
  EMAIL_OTP: { send: "/challenge/email-otp", verify: "/verify/email-otp" },
  AUTHENTICATOR_APP: { verify: "/verify/totp" },
};

interface Step {
  stepType: string;
  verificationMethods?: string[];
  email?: string;
  phoneNumber?: string;
  buttons?: { key: string; style: string }[];
}

interface Reply {
  action?: { state: string; nextStep?: Step };
  challengeToken?: string;
  errorCode?: string;
}

export interface Approval {
  methods: CodeMethod[];
  /** These are partly hidden, such as a***@example.com. */
  email?: string;
  phoneNumber?: string;
  /** Sends the code, if it's the kind that's sent. */
  send: (method: CodeMethod) => Promise<boolean>;
  verify: (method: CodeMethod, code: string) => Promise<"approved" | "wrong code" | "failed">;
}

/** Takes over an approval link. Returns nothing, and leaves the link alone, if this page isn't able to reach Authsignal. */
export async function openApproval(approvalUrl: string): Promise<Approval | undefined> {
  const api = document.body.dataset.authsignalApi;
  let token = new URL(approvalUrl).searchParams.get("challenge_token");
  if (!api || !token) return undefined;

  const call = async (path: string, body: object = {}) => {
    const res = await fetch(`${api}/client/flows${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-authsignal-challenge-token": token! },
      body: JSON.stringify(body),
    });
    const reply = (await res.json()) as Reply;
    token = reply.challengeToken ?? token; // each one is for one step
    return { ok: res.ok, ...reply };
  };

  const started = await call("/init").catch(() => undefined); // the MCP client can stop the page calling other sites
  if (!started) return undefined;
  let step = started.action?.nextStep;
  if (step?.stepType === "CUSTOM_SCREEN") {
    // It asks whether to go on with the order, which is what the button they just clicked was for.
    const goOn = step.buttons?.find((button) => button.style === "primary")?.key;
    step = (await call("/verify/custom-screen", { buttonKey: goOn })).action?.nextStep;
  }

  return {
    methods: (Object.keys(PATHS) as CodeMethod[]).filter((method) => step?.verificationMethods?.includes(method)),
    email: step?.email,
    phoneNumber: step?.phoneNumber,
    send: async (method) => {
      const { send } = PATHS[method];
      return !send || (await call(send)).ok || (await call(send)).ok; // sending can fail once, then work
    },
    verify: async (method, verificationCode) => {
      const { action, errorCode } = await call(PATHS[method].verify, { verificationCode });
      if (errorCode === "invalid_code") return "wrong code";
      return action?.state === "CHALLENGE_SUCCEEDED" ? "approved" : "failed";
    },
  };
}
