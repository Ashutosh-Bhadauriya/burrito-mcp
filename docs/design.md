# Design notes

## Checking tool calls

`src/with-authsignal.ts` starts an Authsignal flow for each call: `burrito-order` for `place_order`, and `burrito-read` for everything else. The flow decides whether the call runs.

If Authsignal can't be reached, reading still works and ordering doesn't.

An approval covers exactly what the user saw. If the price or the items change, they're asked again. It can only be used once, even if several cards are waiting for it.

Ordering is refused for a user with nothing enrolled, because there would be no way to tell that it was them who approved it.

## Tokens

The MCP server only accepts tokens whose `aud` is its own URL, or the app client's ID on real Authsignal. It checks the audience and not scopes. It calls the GYG backend with its own API key and never forwards the user's token, because the MCP spec forbids that.

## The card

`src/menu-view` is one page that shows either the menu or an order. Its Order buttons call `place_order`, the same tool the agent uses, so Authsignal checks those orders too.

When an order needs approval, what happens depends on how the user approves it:

| Method | What happens |
| --- | --- |
| Push | The GYG app asks them. The card finishes the order once they answer. |
| Passkey | Authsignal opens in the browser. Passkeys don't work inside another site's page. |
| Email, SMS or authenticator app | Authsignal's own page appears in the card, if the chat app allows it. If not, the card asks for the code itself and sends it straight to Authsignal. If that's blocked too, the browser opens. |

What the user types never goes through the agent or this server.

![Authsignal's page inside the card](images/embedded-approval.png)

![The card asking for a code itself](images/code-entry.png)

On phones the whole menu fits in 480 pixels, because some apps cut off anything taller and keep swipes for themselves.

![The menu and an approval on a phone](images/phone.png)

## Push

There's no real GYG app, so `src/gyg-app.ts` is a web page that plays one. To Authsignal it's a real phone with its own key.

![The pretend GYG app](images/gyg-app.png)

## Grok

Grok Bot only uses a server it can register with, and Authsignal's app clients are set up by hand. So `src/grok.ts` answers for it, and gives every registration the one app client set up for Grok. It has its own address, `/grok/mcp`, and a token for one address doesn't work at the other.

## Limits

- Orders and approvals are kept in memory, so restarting the server loses them.
- Consent is a custom screen in the sign-in flow. The app's name is typed into it, so every chat app needs its own flow. The choice it saves is per user, so connecting a second app overwrites the first one's.
- After a passkey approval, some phone apps leave their browser window open for the user to close.
- An approval link only opens once. The card starts over if it has been used.
- Chat apps can keep old copies of the tools and the card. After changing either, change `MENU_VIEW_URI` and reconnect the app.
