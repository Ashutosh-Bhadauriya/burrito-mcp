# Burrito MCP

A demo of an agent ordering food for someone, with Authsignal deciding what it's allowed to do. It's an MCP server for a pretend GYG. Small orders go straight through, and the customer has to approve anything large or unusual.

Authsignal does two jobs. It signs the customer in, and it checks every tool call the agent makes.

![The menu inside a chat, with an order waiting for approval](docs/images/approval.png)

This is a mock. GYG has nothing to do with it, and no orders are real.

## Run it on your computer

You need Node 22 or later. There's nothing to configure: a local stand-in plays Authsignal.

```bash
npm install
npm run dev
```

Then start the MCP Inspector, choose Streamable HTTP, and connect to `http://localhost:4100/mcp`:

```bash
npx @modelcontextprotocol/inspector
```

Any username and password signs in. Then:

1. Call `whoami` to see that the agent is acting as that user.
2. Call `place_order` for one `burrito` ($14.90). It goes straight through.
3. Call `place_order` for a `party-box` ($149). It waits for approval.
4. Approve it at http://localhost:4102/phone, then make the same call again. The order is confirmed.

To run it against real Authsignal, or connect it to a chat app, see [docs/setup.md](docs/setup.md).

## How it works

```mermaid
sequenceDiagram
    actor User
    participant Agent
    participant MCP as MCP server
    participant Authsignal
    participant GYG as GYG API

    User->>Authsignal: Signs in and allows the agent to order
    Authsignal-->>Agent: Access token
    Agent->>MCP: place_order
    MCP->>Authsignal: Start the burrito-order flow
    alt Low risk
        Authsignal-->>MCP: Succeeded
    else Large or unusual
        Authsignal-->>MCP: Needs approval
        MCP-->>Agent: approval_required
        User->>Authsignal: Approves by push, passkey or code
        Agent->>MCP: place_order again
        MCP->>Authsignal: Was it approved?
        Authsignal-->>MCP: Yes
    end
    MCP->>GYG: Place the order
    GYG-->>Agent: Order number
```

In a chat app that shows [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview), the menu and approvals appear as cards, and the card makes the second `place_order` call itself. Other apps get text and a link.

An order is low risk when all of these are true:

- it costs less than $20
- it brings the customer to fewer than four items in the last hour
- they verified themselves in the last 48 hours
- they chose "Only for large or unusual orders" when they connected the agent

The rules live in the `burrito-order` flow in Authsignal, so they can be changed without touching this code.

## Tools

| Tool | What it does | Who calls it |
| --- | --- | --- |
| `get_menu` | Shows the menu | The agent |
| `place_order` | Orders food, if Authsignal allows it | The agent, or the card |
| `list_orders` | Lists past orders | The agent |
| `whoami` | Shows which user the agent acts for | The agent |
| `check_approval`, `use_passkey`, `cancel_approval` | Follow an approval | The card only |

## Where things are

| Path | What it is |
| --- | --- |
| [src/with-authsignal.ts](src/with-authsignal.ts) | Puts Authsignal in front of the tools. Start here. |
| [src/mcp-server.ts](src/mcp-server.ts) | The MCP server and its tools (port 4100) |
| [src/menu-view](src/menu-view) | The card that shows the menu and approvals |
| [src/grok.ts](src/grok.ts) | Lets Grok connect |
| [src/gyg-api.ts](src/gyg-api.ts) | The pretend GYG's backend (port 4101) |
| [src/stand-in.ts](src/stand-in.ts) | Plays Authsignal when it isn't configured (port 4102) |
| [src/gyg-app.ts](src/gyg-app.ts) | The pretend GYG phone app, for push (port 4103) |
| [authsignal](authsignal) | The Authsignal flows, data points and theme |
| [docs/setup.md](docs/setup.md) | Setting up Authsignal and connecting a chat app |
| [docs/design.md](docs/design.md) | Why it works the way it does, and its limits |

## Check your changes

```bash
npm run typecheck
npm test
```

The tests use ports 4100 to 4102, so stop the dev server first.
