# Changelog

## 0.3.0

- Modernize free-plan iMessage direct messaging: quoted replies, reactions, effects, edits/unsends, polls/votes/options, files, voice notes, stickers, uploads, backgrounds and scoped history.
- Keep native content on the host's durable payload path, forwarding cancellation, custody and stable send/upload idempotency. Independent mark-read operations use distinct keys.
- Capture admitted events in OpenClaw's durable ingress queue; preserve per-Space admission order and human-attributed message/poll revisions.
- Add peer discovery, heartbeat typing, lifecycle status and inherited media limits. Reject group events before body persistence or downloads; paid-only feature development is deferred.
- Test OpenClaw 2026.12.24 and refresh the Docker base while retaining the 2026.11.3 minimum and CI coverage.
- Retry a quote of the message being answered (automatic or from a reply tag) without its parent only after Photon's definite parent-not-targetable rejection; never replay ambiguous failures or strip a quote of another message.
- Hand events stored in the same millisecond to the agent in the order they arrived, on OpenClaw 2026.11.3 too.
- Edits, unsends and removed Tapbacks now reach the agent and can start a turn. 0.2.x ignored them.
- `reactions: true` puts a 👀 Tapback on a message while the agent works and 👍 or 👎 when it finishes. 0.2.x ignored the setting, so a config that still has it from 0.1 starts sending Tapbacks again; remove it or set it to `false` to stop them. Off by default.

## 0.2.7

- New Docker workspaces introduce OpenClaw on Photon and share documentation when asked. The image now uses OpenClaw’s original system prompt without patching the runtime, so the agent names its model when asked. Workspaces created before 0.2.7 keep their `IDENTITY.md`; delete it and restart to get the new introduction.

## 0.2.6

- The Docker template uses `openai/gpt-5-mini` on OpenRouter by default. Set `OPENCLAW_MODEL` to choose a different model with tool calling.
- OpenClaw introduces itself as an AI assistant on Photon. When asked which model it uses, it explains that the person who set it up chooses the model, and it keeps the model ID to itself.

## 0.2.5

- Typing and read receipts reach Photon again. Photon retired `POST /v1/projects/{id}/spaces/{spaceId}/typing` and `POST /v1/projects/{id}/messages/{messageId}/read`, so in 0.2.4 both failed: the gateway logged `photon: typing start failed` and `photon: read receipt failed`, and replies still went out. Typing now goes out through `sendMessage` with `{ "type": "typing", "active": true }` content (`false` to stop), and a read receipt marks the conversation read with `markSpaceRead`. iMessage answers that with 422 `OPERATION_UNAVAILABLE` until Photon supports it there, and the gateway logs it the same way.
- Updated `@photon-ai/api` from `0.9.0` to `0.12.0`. Setup reads the gateway key's `apiKeyId` and `secret` from the flat `createProjectApiKey` response Photon documents, where 0.2.4 read `apiKey.apiKeyId`. Starting a conversation uses a fresh idempotency key on each call, and when `createOrGetSpace` answers 202 before the conversation exists, the send fails with "Photon is still creating this conversation; try again shortly."
- The template's Railway deploy runs a prebuilt multi-arch image from `ghcr.io/photon-comm/openclaw-photon` instead of building on Railway, and the template has a square tile icon.

## 0.2.4

- Updated `@photon-ai/api` from `0.6.0` to `0.9.0` so the Photon channel starts against the current Photon Beta API. `0.6.0` required `createdByAccountId`, `createdByActorId` and `createdByActorKind` in `GET /v1/projects/:id`, which Photon no longer returns, causing `getProject()` schema validation to fail at startup and setup to stop at `Invalid response for listProjects`. `0.9.0` also reads shared-line assignments by `id`, as Photon returns them, so setup shows the line it assigned and a send to someone with no saved conversation finds their line; with `0.8.0` both failed schema validation.
- Added Photon template support (`photon.jsonc`, `Dockerfile`, `docker/` entrypoint and configuration helpers, `icon.svg` and `.env.example`) for deploying OpenClaw with this plugin preinstalled on Railway or locally with Docker.

## 0.2.3

- Attachments are downloaded only for a sender who may reach the agent. The gateway used to fetch and save a message's attachments before it checked `dmPolicy`, `allowFrom` and pairing approvals, so anyone who texted the line could make it download and store files. Now the check comes first. From a sender who isn't let in, nothing is downloaded or saved, the sender isn't added to the gateway's saved conversations, and under `pairing` they get only the pairing code. Allowed senders' messages, attachments included, reach the agent as before.
- The README's install section uses npm (`openclaw plugins install @photon-ai/openclaw`) and ClawHub (`clawhub:@photon-ai/openclaw`), with the GitHub install as an alternative.

## 0.2.2

- The package is published as `@photon-ai/openclaw` on npm and ClawHub, in place of `@photon-comm/openclaw-photon`, which was never published. The repository stays at github.com/photon-comm/openclaw-photon, and the plugin id stays `photon`, so `channels.photon` in `openclaw.json` is unchanged.

Earlier versions are described in the [GitHub releases](https://github.com/photon-comm/openclaw-photon/releases).
