# Setting up Authsignal and connecting a chat app

## Set up Authsignal

You need a management API key. The requests below are to the [Management API](https://docs.authsignal.com/api-reference/management-api/overview).

1. In the portal, under Settings, API keys, enable JWKS. Without it Authsignal can't sign tokens.
2. Leave the tenant's client session max age unset. Setting it lets returning users skip the sign-in flow, and consent with it.
3. Turn on the email, SMS, authenticator app, passkey and push authenticators.
4. Create each data point in `authsignal/data-points.json` with `POST /v1/management/custom-data-points`.
5. In `authsignal/burrito-sign-in.json`, replace `AGENT_ASKS_FIRST_ID` with the ID of the `agentAsksFirst` data point. Replace `APP_NAME` and `APP_DOMAIN` with the chat app's name and domain.
6. For each of `burrito-sign-in`, `burrito-order` and `burrito-read`, create a flow by sending `{"actionCode": "burrito-order", "actionType": "FLOW"}` to `POST /v1/management/action-configurations`. Then send its file to `PUT /v1/management/action-configurations/burrito-order/flow`.
7. Create a public app client in the portal. Set its default action to `burrito-sign-in` and add the chat app's redirect URL. Put its client ID in `.env` as `TOKEN_AUDIENCE`, and in `inspector.json`.
8. Copy `.env.example` to `.env`. Fill in `AUTH_ISSUER`, `AUTHSIGNAL_SECRET_KEY` and `AUTHSIGNAL_API_URL`. Never commit it.
9. Give each person an account in the tenant with an email authenticator. Sign-in only recognises people who have one.
10. To match the GYG colours, send `authsignal/theme.json` to `PATCH /v1/management/theme`. It themes the whole tenant.

![The consent screen](images/consent.png)

### Passkeys

Set the passkey relying party ID to the domain of Authsignal's pages, such as `mfa.authsignal.com`. A tenant only has one, so its passkeys for anywhere else stop working.

### Push

Set `GYG_APP_USER` to an Authsignal user ID, and a pretend GYG app for that user runs at http://localhost:4103. Set the tenant's push webhook to `PUBLIC_URL` followed by `/push`.

### If you change the flows

- The low-risk rule must check that `orderTotal` is more than 0. Without that, an order with no total is allowed.
- Optional steps have to come after consent, because reaching one already counts as success. They can only lead to another optional step or to Complete.
- Leave passkeys out of the main verification step in `burrito-order`. They have their own, for when `approveWith` is `passkey`.
- In the main verification step, leave "Start with the method last used on this device" off, so that people can choose.

## Connect a chat app

Chat apps connect from their own servers, so they need a public address. With [ngrok](https://ngrok.com):

```bash
ngrok http 4100
```

Put the address it gives you in `.env` as `PUBLIC_URL`, with the app's hostname in `ALLOWED_ORIGINS`. Restart with `npm run dev`. Add the app's redirect URL to the app client in the portal.

In the chat app, add a custom connector or MCP server:

| Field | Value |
| --- | --- |
| URL | `PUBLIC_URL` followed by `/mcp` |
| OAuth client ID | The same as `TOKEN_AUDIENCE` |
| Client secret | Leave it blank |

Then ask it to show you the menu.

### Show Authsignal's page in the card

Set `AUTHSIGNAL_UI_ORIGIN` to where Authsignal's pages are, such as `https://mfa.authsignal.com`, and `MENU_VIEW_DOMAIN` to the address the chat app wants to load the card from. Each app has its own rule for that, so look for `ui.domain` in its MCP Apps docs. The app may also ask the user to allow the site. Set `LOG_VIEW=true` to see what it allowed.

### Grok

1. Copy the sign-in flow. Have the copy's consent screen name Grok and say where it sends people back to.
2. Create another public app client, with the copy as its default action. Its redirect URLs are `https://www.cursor.com/agents/mcp/oauth/callback` and `http://localhost:8787/callback` for Grok Bot, and `https://grok.com/connectors-oauth-exchange-code/` for grok.com. xAI doesn't document these, so they may change.
3. Set `GROK_CLIENT_ID` and `GROK_REDIRECT_URLS`.
4. Give Grok Bot `PUBLIC_URL` followed by `/grok/mcp`. It doesn't need a client ID.

### MCP Inspector

Signing in through real Authsignal needs version 2 of the Inspector, which needs Node 22.23 or later. On older versions of Node, `npx` quietly installs version 1, which signs in from the browser and doesn't work here.

```bash
npx @modelcontextprotocol/inspector@2 --web --catalog inspector.json
```

Open it on `localhost`, not `127.0.0.1`, so that the redirect URL matches.
