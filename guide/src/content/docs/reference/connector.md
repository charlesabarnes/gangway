---
title: The gangway connector
description: What gangway's MCP connector does, how it signs in, what it can reach, and where to get help.
---

gangway's connector is a remote [MCP](https://modelcontextprotocol.io) server. It lets an AI
assistant put apps, sites and artifacts on HTTPS URLs on a gangway server, and look after them
there. This page is the reference for it: what it does, what it may touch, and who to ask.

To connect a client, see [Connect an agent](/docs/use/agents/), [Use it from
ChatGPT](/docs/use/chatgpt/) or [Other MCP clients](/docs/use/mcp-clients/).

## At a glance

|            |                                                                                                                      |
| ---------- | -------------------------------------------------------------------------------------------------------------------- |
| Address    | `https://mcp.<your domain>/`, on the server you installed                                                            |
| Transport  | Streamable HTTP                                                                                                      |
| Sign-in    | OAuth 2.1 with PKCE; the client registers itself, with nothing to paste                                              |
| Works with | Claude, Claude Code, ChatGPT, Codex, and any client that speaks MCP                                                  |
| Source     | [github.com/charlesabarnes/gangway](https://github.com/charlesabarnes/gangway), Apache 2.0                           |
| Help       | [ahoy@gangway.sh](mailto:ahoy@gangway.sh), or an [issue on GitHub](https://github.com/charlesabarnes/gangway/issues) |

## What to ask for

Once it is connected, ask in plain words. Some that work:

> Make a one-page report from this spreadsheet and put it on gangway.

> Deploy this folder to gangway and give me the link. Keep it private to my team.

> Turn these notes into a slide deck in our theme, and share a public link that ends on Friday.

> The preview called pricing-demo will not load. Read its logs and tell me what is wrong.

> Set up pull-request previews for this repository on gangway.

The assistant answers with the URL. Ask for a change and it redeploys to the same URL.

## What it can do

Each tool either reads or changes, never both, and says which. A client can then ask you before
any tool that changes something.

| Tool              | Kind    | Does                                                                |
| ----------------- | ------- | ------------------------------------------------------------------- |
| `status`          | reads   | a preview's state, URLs and public link, or every live preview      |
| `logs`            | reads   | build and runtime logs                                              |
| `catalog`         | reads   | the artifact templates: documents, decks, canvases                  |
| `theme`           | reads   | the artifact themes, or one as stored                               |
| `project`         | reads   | whether a repository is connected, and its workflow files           |
| `secrets`         | reads   | the names of the secrets on a preview or repository, never values   |
| `domains`         | reads   | the domains in use, available and claimed                           |
| `deploy`          | changes | deploys files, a folder or a template; returns once the URL answers |
| `extend`          | changes | pushes a preview's expiry out, or changes when it sleeps            |
| `share`           | changes | starts or stops a public link for a preview, through a tunnel       |
| `destroy`         | changes | removes a preview                                                   |
| `set_theme`       | changes | creates or changes an artifact theme                                |
| `connect_project` | changes | connects a repository for pull-request previews or a branch deploy  |
| `set_secrets`     | changes | sets and removes secrets on a preview or repository                 |
| `set_domains`     | changes | picks, claims and gives up domains                                  |

## What it may reach

You decide at sign-in. gangway shows a consent screen that names the client and lists what it asks
for, and you can give it less.

| Scope       | Lets the assistant                                                             |
| ----------- | ------------------------------------------------------------------------------ |
| `read`      | see previews, their logs and events                                            |
| `deploy`    | deploy anything, and change, extend, share and remove what it deployed         |
| `update`    | rebuild any preview, not just its own                                          |
| `artifacts` | deploy only static sites and artifacts, and touch only what it deployed itself |
| `projects`  | connect repositories for pull-request previews                                 |
| `themes`    | create and change artifact themes                                              |
| `secrets`   | set secrets, write-only: it sees names, never values                           |

The assistant acts as you, inside your organization, and never with more than your own role
allows. It cannot read a secret's value, and it cannot see another organization's previews.
Disconnect it at any time under **Account → Connected agents**.

## What it sends and keeps

The connector receives what the assistant sends it: the files to deploy, names and settings. It
sends back states, URLs and logs, and the assistant's provider handles those answers under its own
terms. What you deploy is stored on the gangway server you connected to. A gangway you host
yourself sends nothing to us.

Tokens are short-lived and refreshed; a refresh token works once. gangway keeps an audit trail of
changes, which an admin can read under **Admin → Audit**.

## If it does not work

- **The client cannot connect.** The address must answer from where the client runs. ChatGPT and
  Claude on the web call it from their own servers, so a `local` or `lan` install cannot be used
  with them. See [Choosing a mode](/docs/install/modes/).
- **Sign-in opens and then fails.** Check that MCP is on under **Admin → Server → Surfaces**, and
  that your reverse proxy passes `mcp.<your domain>` through to gangway.
- **A tool says it is not allowed.** The scope was not granted at sign-in, or your role does not
  have that permission. Disconnect, connect again, and tick the scope.

More in [Troubleshooting](/docs/reference/troubleshooting/) and [Security](/docs/reference/security/).
