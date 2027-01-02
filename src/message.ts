// Reads a Photon Beta event into what the channel needs from an inbound
// iMessage. Pure, so it is easy to test against recorded payloads.
import { ApiError } from "@photon-ai/api";
import type { PhotonEvent } from "./events.js";
import type { PhotonProjectApi } from "./api.js";

/** An attachment on an inbound message, not yet downloaded. */
export type PhotonInboundAttachment = {
  attachmentId: string;
  kind: "attachment" | "voice";
};

export type PhotonInboundEvent = {
  messageId: string;
  eventId?: string;
  contentType: string;
  /** Sender handle: E.164 phone or iMessage email. */
  handle: string;
  spaceId: string;
  /** The line's User id; replies go out as this sender. */
  agentUserId: string;
  agentHandle?: string;
  direct: boolean;
  groupName?: string;
  mentioned?: boolean;
  parentMessageId?: string;
  text: string;
  attachments: PhotonInboundAttachment[];
  /** Content types this plugin can't pass on, for a text marker. */
  unsupported: string[];
  timestamp: number;
};

/** Updates belong to their human actor, not necessarily the message author. */
export async function normalizePhotonEvent(
  event: PhotonEvent,
  api: Pick<PhotonProjectApi, "projectId" | "getUser">,
): Promise<PhotonInboundEvent | null> {
  if (event.data?.projectId && event.data.projectId !== api.projectId)
    return null;
  if (event.type === "message.received") return parsePhotonInbound(event);
  if (event.type !== "message.updated" && event.type !== "message.deleted")
    return null;
  const message = event.data?.object as
    | {
        id?: string;
        platform?: string;
        projectId?: string;
        updatedAt?: string;
        sentBy?: Party;
        receivedBy?: Party;
        content?: Part;
        space?: { kind?: string; participantIds?: string[] };
      }
    | undefined;
  const actorId = event.data?.actorId;
  if (
    !message ||
    message.platform !== "imessage" ||
    message.space?.kind !== "direct" ||
    !actorId ||
    (message.projectId && message.projectId !== api.projectId)
  )
    return null;
  if (
    message.space?.participantIds &&
    !message.space.participantIds.includes(actorId)
  )
    return null;
  const agent =
    message.sentBy?.kind === "agent" ? message.sentBy : message.receivedBy;
  if (agent?.kind !== "agent" || agent.id === actorId) return null;
  const revision =
    event.id ??
    (message.updatedAt && `${event.type}:${message.id}:${message.updatedAt}`);
  if (!revision) return null;
  let actor: Awaited<ReturnType<typeof api.getUser>>;
  try {
    actor = await api.getUser(actorId);
  } catch (error) {
    // Deleted actors cannot be recovered by replaying this event forever.
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
  if (
    !actor ||
    actor.platform !== "imessage" ||
    actor.kind !== "human" ||
    actor.projectId !== api.projectId
  )
    return null;
  const normalized = parsePhotonInbound({
    ...event,
    type: "message.received",
    data: {
      ...event.data,
      object: { ...message, sentBy: actor, receivedBy: agent },
    },
  });
  if (!normalized) return null;
  return {
    ...normalized,
    eventId: revision,
    contentType:
      event.type === "message.deleted"
        ? "message-deleted"
        : `${normalized.contentType}-updated`,
    text:
      event.type === "message.deleted"
        ? `[Message ${normalized.messageId} deleted]`
        : `[Message ${normalized.messageId} updated]\n${normalized.text}`,
    // Updating a poll or message must not redownload its old attachments.
    attachments: [],
    timestamp: Number.isFinite(Date.parse(event.timestamp ?? ""))
      ? Date.parse(event.timestamp!)
      : normalized.timestamp,
  };
}

type Party = { id?: unknown; handle?: unknown; kind?: unknown };
type Part = {
  type?: unknown;
  text?: unknown;
  attachmentId?: unknown;
  [key: string]: unknown;
};

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/**
 * `message.received` from a person on iMessage, or null for every other event
 * (delivery receipts, the agent's own sends, other platforms).
 */
export function parsePhotonInbound(
  event: PhotonEvent,
): PhotonInboundEvent | null {
  if (event.type !== "message.received") {
    return null;
  }
  const message = (event.data?.object ?? {}) as {
    id?: unknown;
    platform?: unknown;
    sentBy?: Party;
    receivedBy?: Party;
    space?: { id?: unknown; kind?: unknown; name?: unknown };
    parentMessageId?: unknown;
    content?: Part & { parts?: unknown };
    createdAt?: unknown;
  };
  const messageId = str(message.id);
  const handle = str(message.sentBy?.handle);
  const spaceId = str(message.space?.id);
  const agentUserId = str(message.receivedBy?.id);
  if (
    message.platform !== "imessage" ||
    !messageId ||
    !handle ||
    !spaceId ||
    !agentUserId
  ) {
    return null;
  }
  if (
    message.sentBy?.kind !== "human" ||
    !["direct", "group"].includes(String(message.space?.kind))
  ) {
    return null;
  }

  const content = message.content ?? {};
  const parts: Part[] =
    content.type === "group" && Array.isArray(content.parts)
      ? (content.parts as Part[])
      : [content];
  const texts: string[] = [];
  const attachments: PhotonInboundAttachment[] = [];
  const unsupported: string[] = [];
  let mentioned = false;
  for (const part of parts) {
    const type = str(part.type) ?? "unknown";
    if (type === "text" && typeof part.text === "string") {
      texts.push(part.text);
      // Only structured XML mentions count. A phone number written in plain
      // text must not silently activate an otherwise quiet group.
      if (part.format === "xml") {
        const mentions = part.text.matchAll(
          /<mention\s+(?:user|handle)=["']([^"']+)["'][^>]*>/g,
        );
        for (const match of mentions) {
          if (
            match[1] === agentUserId ||
            match[1] === str(message.receivedBy?.handle)
          )
            mentioned = true;
        }
      }
    } else if (
      (type === "attachment" || type === "voice" || type === "sticker") &&
      str(part.attachmentId)
    ) {
      attachments.push({
        attachmentId: str(part.attachmentId) as string,
        kind: type === "voice" ? "voice" : "attachment",
      });
      if (type === "sticker") texts.push("[Sticker]");
    } else if (type === "reaction") {
      texts.push(
        `[Tapback ${str(part.reaction) ?? str(part.kind) ?? "reaction"}${str(message.parentMessageId) ? ` on ${str(message.parentMessageId)}` : ""}]`,
      );
    } else if (type === "poll" && Array.isArray(part.options)) {
      texts.push(
        `[Poll${str(part.question) ? `: ${str(part.question)}` : ""}]\n${part.options.map((option: { id?: string; text?: string }) => `${option.id ?? "?"}: ${option.text ?? ""}`).join("\n")}`,
      );
      if (Array.isArray(part.votes))
        texts.push(`[Poll votes: ${JSON.stringify(part.votes)}]`);
    } else if (type === "app") {
      const layout =
        part.layout &&
        typeof part.layout === "object" &&
        !Array.isArray(part.layout)
          ? (part.layout as Record<string, unknown>)
          : {};
      texts.push(
        [
          "[iMessage app card]",
          str(layout.title),
          str(layout.subtitle),
          str(layout.trailingTitle),
          str(part.fallbackText),
          str(part.url),
        ]
          .filter(Boolean)
          .join(" "),
      );
    } else if (type === "location.request") {
      texts.push(
        "[Location sharing requested; this does not grant location access]",
      );
    } else if (
      type === "typing" ||
      type === "message.read" ||
      type === "space.typing.update"
    ) {
      // Read receipts and typing are state, not messages.
    } else {
      unsupported.push(type);
    }
  }

  const created =
    typeof message.createdAt === "string" ? Date.parse(message.createdAt) : NaN;
  return {
    messageId,
    contentType: str(content.type) ?? "unknown",
    handle,
    spaceId,
    agentUserId,
    agentHandle: str(message.receivedBy?.handle),
    direct: message.space?.kind === "direct",
    ...(str(message.space?.name)
      ? { groupName: str(message.space?.name) }
      : {}),
    ...(mentioned ? { mentioned: true } : {}),
    ...(str(message.parentMessageId)
      ? { parentMessageId: str(message.parentMessageId) }
      : {}),
    text: texts.join("\n"),
    attachments,
    unsupported,
    timestamp: Number.isFinite(created) ? created : Date.now(),
  };
}
