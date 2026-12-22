# OpenClaw iMessage plugin by Photon

Text your [OpenClaw](https://github.com/openclaw/openclaw) agent from iMessage. This channel plugin connects OpenClaw to a [Photon](https://photon.codes) iMessage line: no Mac, no Apple ID to sign in, and no public URL or webhook. The gateway opens one outbound connection to Photon's event stream and receives messages over it, so it works on a laptop or a server behind NAT.

Since v0.2 the plugin runs on Photon Beta (2.0): the Photon API at `api.photon.codes`, a project ID (`pho_prj_...`) and a project API key (`pho_sk_...`). For Photon Stable (Spectrum project ID and secret), use [v0.1.1](https://github.com/photon-comm/openclaw-photon/tree/v0.1.1).

## Photon API date

The plugin targets `2026-07-01`. To upgrade, change the dated SDK import in `src/photon-version.ts`, check the event shapes your agent uses and run `npm run check`. The client, direct attachment uploads, stream subscriptions and incoming event checks all use that entry point.

## Requirements

- OpenClaw 2026.11.3 or later
- Node.js 24 (the version OpenClaw itself needs)
- A Photon account at [app.beta.photon.codes](https://app.beta.photon.codes). Setup can create the project and the API key for you.

## Installation

The plugin is `@photon-ai/openclaw` on npm:

```bash
openclaw plugins install @photon-ai/openclaw
```

OpenClaw asks two questions: whether to install a plugin that doesn't come from ClawHub, and whether to grant its capabilities (the Photon channel; no access to other conversations). Answer `y` to both. In a script, pass `--force --accept-capabilities` instead. To pin a version, add it: `@photon-ai/openclaw@0.2.6`.

The same package is on ClawHub:

```bash
openclaw plugins install clawhub:@photon-ai/openclaw
```

OpenClaw trusts ClawHub as a source, so it only asks about capabilities (`--accept-capabilities` in a script), after showing ClawHub's security audit for the version.

Or install from GitHub:

```bash
openclaw plugins install git:github.com/photon-comm/openclaw-photon
```

This asks the same two questions as npm. To pin a release, add its tag: `git:github.com/photon-comm/openclaw-photon@v0.2.6`.

## Setup

Run the setup wizard:

```bash
openclaw configure --section channels
```

Choose **Photon (iMessage, no Mac)** from the channel list. The wizard:

1. **Signs you in to Photon.** It prints a link and a code; open the link on any device, sign in to Photon and confirm the code. Your password never goes into the terminal, and the sign-in isn't stored.
2. **Picks the project.** Choose one of your projects, or let it create a new one named "OpenClaw". With more than one organization, it asks which first.
3. **Gives you a line.** Enter the phone number (like `+15551234567`) or iMessage email you will text from. On a shared-line project, Photon assigns that sender a line from its pool, and the wizard shows the number to text. On a project with dedicated lines, it shows the project's own line.
4. **Creates an API key** for the gateway in that project, with `project:read`, `project:write` and `platforms:read`, and saves it in your OpenClaw config.

When you choose **Finished**, OpenClaw asks whether to configure DM access. Answer yes, pick **Allowlist** and keep your number, so only you can reach the agent. Otherwise the default is pairing (see [DM policy](#dm-policy)).

Already have a key? Skip the sign-in and enter the project ID from your project's Settings and an API key from its API keys page, or set `PHOTON_PROJECT_ID` and `PHOTON_API_KEY` in the gateway's environment. Without the wizard: `openclaw channels add --channel photon --project-id pho_prj_... --api-key pho_sk_...` saves the key in OpenClaw's secret store.

## Usage

Start the gateway:

```bash
openclaw gateway run
```

Then text the line the wizard showed you. Your message shows as read once the agent picks it up, and the typing indicator runs until the reply arrives in the same conversation. A shared line only answers: you text it first, and from then on the agent can write to you.

A message sent while the gateway is stopped still gets its answer. The gateway saves its place in Photon's event stream and resumes from there when it starts again, as far back as Photon still keeps the project's events.

## Configuration

After setup, `openclaw.json` holds:

```json
{
  "channels": {
    "photon": {
      "enabled": true,
      "projectId": "pho_prj_...",
      "apiKey": "pho_sk_...",
      "dmPolicy": "allowlist",
      "allowFrom": ["+15551234567"]
    }
  }
}
```

`apiKey` also takes a SecretRef, for example `{ "source": "env", "provider": "default", "id": "PHOTON_API_KEY" }`, so the key stays out of the file.

| Key | What it does |
| --- | --- |
| `projectId` | Photon project ID (`pho_prj_...`). Falls back to `PHOTON_PROJECT_ID`. |
| `apiKey` | Project API key (`pho_sk_...`) with `project:read`, `project:write` and `platforms:read`, as a string or SecretRef. Falls back to `PHOTON_API_KEY`. |
| `dmPolicy` | Who can start a conversation: `pairing` (default), `allowlist`, `open` or `disabled`. |
| `allowFrom` | Phone numbers in E.164 form or iMessage emails. `open` needs `"*"` here. |
| `mediaMaxMb` | Largest attachment the agent receives or sends, in MB (default 20). |
| `markdown` | OpenClaw's usual markdown options. Photon sends iMessage text as plain text, so tables follow `markdown.tables` and other Markdown is removed. |

The gateway keeps its place in Photon's event stream, and the conversation it found for each sender, in `~/.openclaw/photon/<account>.json`.

### DM policy

- `pairing`: a new sender gets a pairing code, and you approve it with `openclaw pairing approve photon <code>`.
- `allowlist`: only senders in `allowFrom` reach the agent. Others get no reply, no read receipt and no typing indicator.
- `open`: anyone who texts the line reaches the agent. Requires `allowFrom: ["*"]`.
- `disabled`: no inbound messages.

The sender is checked before any attachment is fetched. Attachments from a sender who isn't let in stay on Photon: the gateway doesn't download or save them, and it doesn't add the sender to the conversations it keeps. Under `pairing`, that sender gets only the pairing code.

### Targets

To send from the agent or the CLI, address a person by phone number or iMessage email, with or without the channel prefix:

- `photon:+15551234567`
- `+15551234567`
- `you@icloud.com`

For example: `openclaw message send --channel photon --target +15551234567 --media ./photo.png --message "Here it is"`. The image goes first and the text follows as its own bubble.

## Features

- Inbound over Photon's WebSocket event stream: no webhook, no tunnel, no open port
- Catch-up after a restart from the saved event cursor
- Setup wizard with Photon sign-in, project and API key creation, and line assignment
- Read receipts and the typing indicator while the agent works
- Images in both directions
- DM policy, allowlist and pairing

## Limits

- Photon Beta sends iMessage text and images. Tapbacks, voice notes and message effects are on Photon Stable only for now; Photon refuses a tapback with `422 UNSUPPORTED_CONTENT`, so the v0.1 `reactions` option is ignored.
- A shared line can't start a conversation. To have the agent write first, use a project with a dedicated line.
- Direct messages only. Messages in group chats are ignored.
- One Photon project per gateway.

### Upgrading from v0.1

v0.1 ran on Photon Stable with a Spectrum project ID and secret, which v0.2 can't use. Run `openclaw configure --section channels` again and sign in: setup saves a Beta project ID and API key and removes the old `projectSecret`. Until then, `openclaw channels status` shows the account as not configured and says why. To stay on Stable, install `git:github.com/photon-comm/openclaw-photon@v0.1.1`.

## Set up through the Photon dashboard

This repository also ships a ready-to-deploy Photon template (`photon.jsonc` and `Dockerfile`) that runs OpenClaw with this plugin preinstalled.

1. In the [Photon Beta dashboard](https://app.beta.photon.codes), create a project from the **OpenClaw** template.
2. Choose a shared or a dedicated iMessage line.
3. Confirm your phone number or iMessage email (on a shared line).
4. Connect your Railway account, or choose **Run it yourself** to deploy with Docker.
5. Provide your OpenRouter API key as `OPENROUTER_API_KEY`. To use a model other than `openai/gpt-5-mini`, set `OPENCLAW_MODEL`.

Photon deploys this template to your Railway account with the Photon variables already set. When the deploy finishes, text the iMessage number the dashboard shows you.

On Railway, OpenClaw needs about 2 GB of memory, so use the Hobby plan or higher. The Free plan (0.5 GB) and the Trial (1 GB) run out of memory while OpenClaw starts, and the service keeps restarting. See [Railway's plan limits](https://docs.railway.com/reference/pricing/plans).

## Deploy by hand on Railway

You need the [Railway CLI](https://docs.railway.com/cli) and the values described in [Environment variables](#environment-variables).

```sh
railway login
railway init --name openclaw-photon
railway add --service openclaw-photon

# OpenClaw keeps its config, sessions, memory, workspace and Photon cursor here.
railway volume add --mount-path /home/node/.openclaw

railway variable set PHOTON_PROJECT_ID=pho_prj_...
railway variable set PHOTON_API_KEY=pho_sk_...
railway variable set PHOTON_ALLOWED_USERS=+15551234567
railway variable set OPENROUTER_API_KEY=sk-or-v1-...

railway up
```

Commands on the command line end up in your shell history. To keep secrets out of it, set the variables on the service's Variables tab in the Railway dashboard instead.

The volume must be mounted at `/home/node/.openclaw`. Without the volume, OpenClaw loses its sessions, workspace, and Photon event cursor on every deploy. Keep the service at one replica: two gateways on the same Photon project would both answer every message.

## Run locally with Docker

```sh
cp .env.example .env
# Fill in PHOTON_PROJECT_ID, PHOTON_API_KEY and OPENROUTER_API_KEY in .env.

docker build -t openclaw-photon .
docker run --rm --name openclaw --env-file .env -v openclaw-data:/home/node/.openclaw openclaw-photon
```

`openclaw-data` is a named Docker volume. Prefer it to a bind mount on macOS so file permissions and SQLite state stay inside Docker's filesystem.

To run an OpenClaw CLI command against the running container:

```sh
docker exec -u node -it openclaw openclaw channels status
```

## Environment variables

| Variable | Required | What it is |
| --- | --- | --- |
| `PHOTON_PROJECT_ID` | Yes | Your Photon project ID (`pho_prj_...`), from your project in the [Photon Beta dashboard](https://app.beta.photon.codes). |
| `PHOTON_API_KEY` | Yes | A project API key (`pho_sk_...`, set to **No expiry**). The Photon dashboard deploy flow provisions `project:read`, `project:write` and `insights:write`, which covers inbound messages, replies, read receipts, typing indicators and attachments once a sender texts the line first. If you deploy by hand and want proactive first-contact sends on a dedicated line or standalone `openclaw message send`, include `platforms:read` as well. |
| `OPENROUTER_API_KEY` | Yes | Your [OpenRouter API key](https://openrouter.ai/settings/keys). OpenRouter bills you for the tokens the agent uses. |
| `PHOTON_ALLOWED_USERS` | No | Phone numbers in E.164 format (starting with `+`) or iMessage emails separated by commas, like `+15551234567,ada@icloud.com`. When set, only those senders can reach the agent (`dmPolicy: "allowlist"`). When empty (for example on a dedicated line), the agent answers every sender who texts the line (`dmPolicy: "open"`) with messaging tools only (`tools.profile: "messaging"`, no shell, file, plugin or gateway tools) and a separate session per sender, unless `openclaw.json` already sets `tools.profile` or `session.dmScope`. |
| `OPENCLAW_MODEL` | No | OpenRouter model ID, like `openai/gpt-5-mini` (default) or `anthropic/claude-sonnet-4.5`. Bare OpenRouter slugs are prefixed with `openrouter/` automatically. The model must support tool calling. |
| `PHOTON_API_ORIGIN` | No | Photon API origin. Defaults to `https://api.photon.codes`. The Photon deploy flow sets this automatically for staging or production. |

The container validates these variables on every boot without printing secret values, merges the Photon plugin and model settings into `/home/node/.openclaw/openclaw.json` without writing API keys to disk, and starts `openclaw gateway` as the non-root `node` user. With the dashboard-provisioned key (without `platforms:read`), senders text the line first before the agent replies; proactive first-contact sends to a new handle or standalone `openclaw message send` require a key that also grants `platforms:read`.

## photon.jsonc

`photon.jsonc` tells Photon what this template needs, so the Photon dashboard can deploy it without anyone pasting Photon keys. It declares the iMessage channel, `stream` delivery, the Photon and OpenRouter variables, and the Railway build and volume configuration. A workflow checks it on every pull request with [`@photon-ai/template`](https://www.npmjs.com/package/@photon-ai/template); run `npx @photon-ai/template check photon.jsonc` locally to verify changes.

The `Dockerfile` pins the official `ghcr.io/openclaw/openclaw:2026.11.3` image by tag and multi-arch digest (matching `package.json`'s `openclaw.build.openclawVersion`). To upgrade OpenClaw, update the tag and digest together.

The container seeds `workspace/IDENTITY.md` on first use and never overwrites an existing one. A volume created before 0.2.7 keeps its earlier identity text; delete that file and restart to get the current one.

For Railway deploys, `hosts.railway.build` points to a prebuilt multi-arch (`linux/amd64`, `linux/arm64`) image on GitHub Container Registry (`ghcr.io/photon-comm/openclaw-photon`), pinned by tag and digest so Railway pulls it directly instead of rebuilding the `Dockerfile`. Pushes to `main` that change container inputs run `.github/workflows/docker.yml`, publish a new image index tagged `sha-` plus the first 12 characters of the commit, and print the pinned reference in the workflow Job Summary for updating `photon.jsonc`.

## Development

```bash
npm install
npm run check   # typecheck, tests and build
openclaw plugins install --link .   # load this checkout into a local OpenClaw
```

OpenClaw installs plugins from git without running build scripts, so the compiled `dist/` folder is committed. Run `npm run build` and commit `dist/` with every source change; CI fails when it is out of date.

`PHOTON_API_ORIGIN` points the plugin, setup included, at another Photon environment, such as `https://api.staging.photon.codes`.

### Releasing

The package is `@photon-ai/openclaw` on npm and on ClawHub.

1. Raise `version` in `package.json`, add it to `CHANGELOG.md`, run `npm install --package-lock-only` and `npm run build`, and merge. When releasing a template update as well, wait for the **Docker** workflow on `main` to publish the new multi-arch image, then set `hosts.railway.build.image` in `photon.jsonc` to the pinned reference from its Job Summary and raise `version` there to match `package.json`.
2. Publish a GitHub release tagged `v` plus that version (for example `v0.2.6`). The **Release to npm** workflow publishes it to npm.
3. Run **Release to ClawHub** on the same tag: `gh workflow run clawhub.yml --ref v0.2.6 -f tag=v0.2.6`. ClawHub refuses a trusted publish from a run started on another ref, such as `main`.

Both workflows publish through trusted publishing, which npm and ClawHub only set up for a package that already exists. Until then, publish from a clean checkout of the tag by hand:

- **npm**, logged in as a member of the `@photon-ai` npm org: `npm ci && npm run check && npm publish --access public`. Then, in the package's settings on npmjs.com, add a trusted publisher: GitHub repository `photon-comm/openclaw-photon`, workflow `release.yml`.
- **ClawHub**, signed in with `clawhub login` as a member of the `photon-ai` publisher (ClawHub only accepts a scoped package from the publisher of the same name): `clawhub package publish . --owner photon-ai`. Then `clawhub package trusted-publisher set @photon-ai/openclaw --repository photon-comm/openclaw-photon --workflow-filename clawhub.yml`.

A version published by hand is already on the registry, so a workflow run for it fails; the workflows take over from the next version.

## Credits and license

[OpenClaw](https://github.com/openclaw/openclaw) is released under the MIT License. The template `Dockerfile` builds on the published OpenClaw container image, and `icon.svg` is adapted from OpenClaw's favicon.

This plugin and its template files are released under the MIT License. See [LICENSE](LICENSE).
