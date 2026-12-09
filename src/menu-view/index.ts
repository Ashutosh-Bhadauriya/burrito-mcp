// An MCP App: a page that the MCP client shows inside the chat, with the menu or an order.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { buildSync } from "esbuild";
import { AUTHSIGNAL_API_URL, AUTHSIGNAL_UI_ORIGIN, LOG_VIEW, MENU_VIEW_DOMAIN, USE_STAND_IN_API } from "../config.ts";

// Clients can keep a copy, so change this when the page changes.
export const MENU_VIEW_URI = "ui://burrito/menu-15.html";
// Clients can also keep their list of tools, and so ask for the page at an old address.
const OLD_MENU_VIEW_URIS = ["ui://burrito/menu-13.html", "ui://burrito/menu-14.html"];

const file = (name: string) => fileURLToPath(new URL(name, import.meta.url));

// The page runs in a sandbox that blocks other sites, so everything it needs is put inside it.
// The exception is Authsignal: it shows Authsignal's approval pages, or calls Authsignal to check a code.
function buildPage(approvalOrigin: string) {
  const { outputFiles } = buildSync({
    entryPoints: [file("view.ts")],
    bundle: true,
    format: "esm",
    minify: true,
    write: false,
    loader: { ".svg": "dataurl" },
  });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Menu</title>
<style>${readFileSync(file("view.css"), "utf8")}</style>
</head>
<body data-authsignal-api="${USE_STAND_IN_API ? "" : AUTHSIGNAL_API_URL}" data-approval-origin="${approvalOrigin}"${LOG_VIEW ? " data-log" : ""}>
<ul id="menu" aria-label="Menu" aria-busy="true" tabindex="0">${'<li class="card loading"></li>'.repeat(4)}</ul>
<section id="order" role="status"></section>
<script type="module">${outputFiles[0]!.text}</script>
</body>
</html>`;
}

const pages = new Map<string, string>();

/** `embed` is whether the client can show Authsignal's pages inside this one. */
export function registerMenuView(server: McpServer, { embed }: { embed: boolean }) {
  const approvalOrigin = embed ? AUTHSIGNAL_UI_ORIGIN : "";
  const domain = embed && MENU_VIEW_DOMAIN;
  if (!pages.has(approvalOrigin)) pages.set(approvalOrigin, buildPage(approvalOrigin));
  for (const uri of [MENU_VIEW_URI, ...OLD_MENU_VIEW_URIS]) {
    registerAppResource(server, `Menu (${uri})`, uri, { description: "The menu with pictures and prices, or an order and its approval" }, async () => ({
      contents: [
        {
          uri,
          mimeType: RESOURCE_MIME_TYPE,
          text: pages.get(approvalOrigin)!,
          _meta: {
            ui: {
              prefersBorder: false,
              csp: {
                connectDomains: [new URL(AUTHSIGNAL_API_URL).origin],
                ...(approvalOrigin && { frameDomains: [approvalOrigin] }),
              },
              ...(domain && { domain }),
            },
          },
        },
      ],
    }));
  }
}
