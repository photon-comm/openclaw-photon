# Changelog

## 0.2.4

- Updated `@photon-ai/api` from `0.6.0` to `0.9.0` so the Photon channel starts against the current Photon Beta API. `0.6.0` required `createdByAccountId`, `createdByActorId` and `createdByActorKind` in `GET /v1/projects/:id`, which Photon no longer returns, causing `getProject()` schema validation to fail at startup and setup to stop at `Invalid response for listProjects`. `0.9.0` also reads shared-line assignments by `id`, as Photon returns them, so setup shows the line it assigned and a send to someone with no saved conversation finds their line; with `0.8.0` both failed schema validation.
- Added Photon template support (`photon.jsonc`, `Dockerfile`, `docker/` entrypoint and configuration helpers, `icon.svg` and `.env.example`) for deploying OpenClaw with this plugin preinstalled on Railway or locally with Docker.

## 0.2.3

- Attachments are downloaded only for a sender who may reach the agent. The gateway used to fetch and save a message's attachments before it checked `dmPolicy`, `allowFrom` and pairing approvals, so anyone who texted the line could make it download and store files. Now the check comes first. From a sender who isn't let in, nothing is downloaded or saved, the sender isn't added to the gateway's saved conversations, and under `pairing` they get only the pairing code. Allowed senders' messages, attachments included, reach the agent as before.
- The README's install section uses npm (`openclaw plugins install @photon-ai/openclaw`) and ClawHub (`clawhub:@photon-ai/openclaw`), with the GitHub install as an alternative.

## 0.2.2

- The package is published as `@photon-ai/openclaw` on npm and ClawHub, in place of `@photon-comm/openclaw-photon`, which was never published. The repository stays at github.com/photon-comm/openclaw-photon, and the plugin id stays `photon`, so `channels.photon` in `openclaw.json` is unchanged.

Earlier versions are described in the [GitHub releases](https://github.com/photon-comm/openclaw-photon/releases).
