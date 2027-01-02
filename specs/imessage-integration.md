# Photon iMessage integration intent

## Scope and compatibility

This PR expands core iMessage direct messaging on eligible shared and dedicated lines, across free and paid plans, before shared multi-transport groundwork and per-channel additions. Those changes may be stacked; they must remain independently understandable. The OpenClaw minimum stays at 2026.11.3 unless a required feature cannot be implemented compatibly. Testing newer OpenClaw releases is not a reason to raise that floor.

Only declare capabilities that are actually implemented. Chunked/block replies are not native edit-in-place progress. A dispatched API response is not confirmation that a person received a message or an alert.

## Inbound ownership

- The Photon project and account scope every event and queue lane.
- Resolve sender and group admission before storing a message body, downloading media, changing the conversation cache, sending read/typing state, or starting a turn. Recheck at durable delivery.
- Rejected senders may retain a replay identifier/cursor, but not their message bodies. Pairing challenges use the shared pairing controller outside the body queue.
- Accepted bodies enter OpenClaw's account-scoped durable ingress queue before the transport cursor advances. The SDK owns claims, retries, adoption and dead-letter handling.
- Admission is ordered per Space. A failed append stops cursor advancement and reconnects the stream. Work captured under an old connection epoch cannot overtake replayed events.
- Pass the SDK adoption lifecycle to dispatch. A queued/deferred/adopted turn must not also be treated as a new unowned event on reconnect.
- A failed handler is not a successful completion. Do not catch an exception and then mark the event handled as the previous monitor did.

## Updates and poll votes

A message ID identifies content, not an immutable event. `message.updated` revisions must not be deduplicated as the original poll. Preserve revision/event identity independently of the original Photon message ID. Use the revision for MessageSid deduplication and the original provider ID for MessageSidFull/current-message actions.

The author of an agent-created poll is the agent, not the human voter. Resolve the update's `actorId` through the same project API and require a human participant before applying normal sender admission. Never substitute an arbitrary voter from the poll's full vote snapshot, or treat the original bot author as an admitted human. Unknown actors do not wake the agent.

Updates must not redownload old attachments, automatically quote unsupported poll/update parents, or create a bot-response loop for the agent's own edits and votes.

## Outbound ownership

Serializable native content belongs in `payload.channelData.photon` and follows the normal prepared/durable payload path. Preserve the generic fallback text for host validation/transcript context, but do not send a duplicate fallback bubble.

Validate native data again when sending a persisted payload. Forward host send-custody callbacks and check cancellation immediately before the provider write. Each platform sub-send needs a distinct stable idempotency key when the host supplies a durable delivery identity. Persist a payload position in batch normalization before enqueueing; a host queue ID alone does not distinguish sibling payloads, and minimum hosts can omit sub-send indexes on the whole-payload path. Never invent a platform message ID when Photon omits one.

Ordinary media paths retain OpenClaw's approved media roots/readers, shared merged limits and per-part result callbacks. Platform limits cap user limits; they must not silently increase a configured smaller limit.

A quote of the message being answered (automatic, or from a reply tag such as `[[reply_to_current]]`) may retry once without a parent only when Photon returns the exact, definite `parent_message_not_targetable` validation rejection: the answer matters more than its quote. Do not strip a quote of another message, retry unrelated validation errors, or replay an ambiguous send.

## Direct-conversation and administration boundaries

Dedicated-only group messaging, contact/profile management and cold-outreach policies belong in a separate PR. Mini Apps and explicit location requests use native direct-message content when Photon permits the selected line; a request never grants access to a person’s location. Reject inbound groups before persisting bodies or staging attachments; reject explicit group Space targets. Multipart `content.type: "group"` is one media message, not a group chat, and remains supported.

Message operations verify the selected project/Space. Focus queries select a human participant of that direct Space. Notify Anyway applies only to an existing outgoing direct-chat message and is never automatic. Background changes and Notify Anyway require owner/admin authority.

After preparatory awaits, recheck cancellation and current handoff authority immediately before provider writes. Manual mark-read operations need fresh keys; automatic message-specific reads retain their replay identity. Durable file sends use a stable upload sub-key so a lost send response can replay the same attachment rather than change the keyed request fingerprint.

## Proof boundary

Shared and dedicated lines can exercise core direct-message functionality. Dedicated-only additions belong in a separate PR and are not claimed complete or live-tested here. No paid plan, line, credits or service is purchased without explicit approval.

Record tests against the actual reviewed head. Keep real-transport testing distinct from mocked model responses, storage fixtures and simulated API tests. Never include credentials, test phone numbers, private message histories or proof artifacts in commits.

## Admission and replay regression invariants

- Reject non-direct update/deletion envelopes before resolving their actor. A real HTTP 404 for an actor means the event cannot become admissible and must not pin the stream cursor; 5xx and transport failures remain retryable.
- Store every event with a receive time of its own: real time, moved on by a millisecond when the previous event took it. Queues order by receive time and then by provider ID, and OpenClaw 2026.11.3 claims that way in SQL, so sorting what a listing returns is not enough. Never replace receive times with sequence counters: retention and retry age need real time.
- If pairing approval changes between admission checks, the non-queued handler may request durable capture but cannot start an agent turn, stage media, or remember the route. A connection-epoch change during that check must not admit stale work.
- The minimum SDK must wake backoff-delayed retries without waiting for another message. Storage fixtures must record retry timestamps so tests exercise real backoff rather than immediate retries.
- Register the active client only after the ingress queue is available. Failed startup must not leave an active route behind.
- Photon `content.type: "typing"` signals (active and inactive) are state, never unsupported-content messages. They must not create queue entries, model turns, or quoted replies. This is distinct from the legacy state names accepted for compatibility.
- Native poll rendering/voting on iPhone requires iOS 26+. An iOS 18 notice does not establish native-poll success or a plugin rendering defect. Provider-side poll operations and human-device validation are separate evidence.
