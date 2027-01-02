// Photon Beta (2.0) API for one project: https://api.photon.codes/v1, through
// the `@photon-ai/api` client and a project API key (`pho_sk_...`).
//
// Everything the gateway sends goes through here: text, attachments, typing,
// read receipts, plus the lookups that find the conversation (Space) and the
// line (agent User) for a handle. Plain request/response; the live event
// stream lives in events.ts.
import { randomUUID } from "node:crypto";
import { ApiError, PhotonError, ResponseValidationError } from "@photon-ai/api";
import type {
  SendContent,
  SendImessageOptions,
  UpdateContent,
} from "@photon-ai/api/2026-07-01";
import { API_VERSION, Photon } from "./photon-version.js";
import { normalizePhotonHandle } from "./normalize.js";
import { photonApiOrigin } from "./origin.js";

export { photonApiOrigin };

/** One readable line for any Photon client error, with the request id when there is one. */
export function describePhotonError(err: unknown): string {
  if (err instanceof ApiError) {
    const body = (err.body ?? {}) as {
      code?: unknown;
      detail?: unknown;
      error?: unknown;
    };
    const code = typeof body.code === "string" ? ` ${body.code}` : "";
    const detail =
      typeof body.detail === "string"
        ? `: ${body.detail}`
        : typeof body.error === "string"
          ? `: ${body.error}`
          : "";
    const request = err.requestId ? ` (request ${err.requestId})` : "";
    return `Photon ${err.status}${code}${detail}${request}`;
  }
  if (err instanceof ResponseValidationError) {
    return `Photon returned an unexpected response (HTTP ${err.status})`;
  }
  if (err instanceof PhotonError || err instanceof Error) {
    return err.message;
  }
  return String(err);
}

export function photonErrorCode(err: unknown): string | undefined {
  if (!(err instanceof ApiError)) {
    return undefined;
  }
  const code = (err.body as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

/** A rejected SMS/RCS parent is safe to retry without automatic quoting. */
export function isPhotonParentNotTargetableError(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 422) return false;
  const body = err.body as { code?: unknown; issues?: unknown } | null;
  return (
    body?.code === "INVALID_CONTENT" &&
    Array.isArray(body.issues) &&
    body.issues.length > 0 &&
    body.issues.every(
      (issue: unknown) =>
        issue !== null &&
        typeof issue === "object" &&
        (issue as { code?: unknown }).code ===
          "parent_message_not_targetable" &&
        (issue as { path?: unknown }).path === "/parentMessageId",
    )
  );
}

/** A DM between the project's line (the agent User) and one person. */
export type PhotonConversation = {
  spaceId: string;
  /** The line's User id (`pho_usr_...`); sends go out as this sender. */
  agentUserId: string;
  /** The line's number, when known. */
  agentHandle?: string;
};

export type PhotonSendOptions = {
  parentMessageId?: string;
  imessage?: SendImessageOptions;
  idempotencyKey?: string;
  signal?: AbortSignal;
  onPlatformSendDispatch?: () => Promise<void>;
  assertDirectAdapterHandoff?: () => void;
};

export type PhotonWriteGuard = Pick<
  PhotonSendOptions,
  "signal" | "assertDirectAdapterHandoff"
>;

/** Recheck after preparatory awaits, immediately before a provider mutation. */
export function assertPhotonWrite(guard?: PhotonWriteGuard): void {
  guard?.signal?.throwIfAborted();
  guard?.assertDirectAdapterHandoff?.();
}

export type PhotonOutboundFile = {
  buffer: Buffer;
  contentType: string;
  fileName: string;
};

export type PhotonDownloadedAttachment = {
  buffer: Buffer;
  contentType: string;
  fileName?: string;
};

type FetchLike = typeof globalThis.fetch;

/**
 * A record's id. The client hands back a record it can't type for this API date
 * (an unknown platform) as `{ platform: "UNKNOWN", raw }`, with the id in `raw`.
 */
function recordId(record: { id: string } | { raw: { id: string } }): string {
  return "id" in record ? record.id : record.raw.id;
}

export class PhotonProjectApi {
  readonly photon: Photon;
  private readonly origin: string;
  private readonly fetchImpl: FetchLike;

  constructor(
    readonly projectId: string,
    private readonly apiKey: string,
    opts?: { origin?: string; fetch?: FetchLike },
  ) {
    this.origin = opts?.origin ?? photonApiOrigin();
    this.fetchImpl = opts?.fetch ?? globalThis.fetch;
    this.photon = new Photon({
      baseUrl: this.origin,
      fetch: this.fetchImpl,
      headers: { Authorization: `Bearer ${apiKey}` },
    });
  }

  async getProject(): Promise<{ projectId: string; name: string }> {
    const project = await this.photon.projects.get({
      path: { projectId: this.projectId },
    });
    return { projectId: project.projectId, name: project.name };
  }

  async getUser(userId: string) {
    return await this.photon.projects.getUser({
      path: { projectId: this.projectId, userId },
    });
  }

  async peerInConversation(conversation: PhotonConversation, userId?: string) {
    const space = await this.photon.projects.getSpace({
      path: { projectId: this.projectId, spaceId: conversation.spaceId },
    });
    if (
      !space ||
      space.platform !== "imessage" ||
      !space.participantIds.includes(conversation.agentUserId)
    )
      throw new Error("Photon line is not a participant in this conversation");
    const peers = space.participantIds.filter(
      (id) => id !== conversation.agentUserId,
    );
    const selected = userId ?? (peers.length === 1 ? peers[0] : undefined);
    if (!selected || !peers.includes(selected))
      throw new Error(
        "Select a photonUserId from this conversation's participants",
      );
    const peer = await this.getUser(selected);
    if (!peer || peer.platform !== "imessage" || peer.kind !== "human")
      throw new Error("Photon operation requires a human participant");
    return peer;
  }

  async sendContent(
    conversation: PhotonConversation,
    content: SendContent,
    options: PhotonSendOptions = {},
  ): Promise<{ id: string }> {
    if (options.parentMessageId) {
      await this.messageInConversation(conversation, options.parentMessageId);
    }
    options.signal?.throwIfAborted();
    await options.onPlatformSendDispatch?.();
    options.signal?.throwIfAborted();
    options.assertDirectAdapterHandoff?.();
    const message = await this.photon.projects.sendMessage({
      path: { projectId: this.projectId },
      headers: {
        idempotencyKey:
          options.idempotencyKey ?? `openclaw-send:${randomUUID()}`,
      },
      body: {
        spaceId: conversation.spaceId,
        senderId: conversation.agentUserId,
        content,
        ...(options.parentMessageId
          ? { parentMessageId: options.parentMessageId }
          : {}),
        ...(options.imessage ? { imessage: options.imessage } : {}),
      },
    });
    return { id: recordId(message) };
  }

  async sendText(
    conversation: PhotonConversation,
    text: string,
    options?: PhotonSendOptions,
  ): Promise<{ id: string }> {
    return await this.sendContent(
      conversation,
      { type: "text", format: "plain", text },
      options,
    );
  }

  async sendFile(
    conversation: PhotonConversation,
    file: PhotonOutboundFile,
    options?: PhotonSendOptions & { audioAsVoice?: boolean },
  ): Promise<{ id: string }> {
    const { audioAsVoice, ...sendOptions } = options ?? {};
    if (
      audioAsVoice &&
      (sendOptions.parentMessageId || sendOptions.imessage?.sendEffect)
    ) {
      throw new Error(
        "Photon voice notes cannot quote a message or carry a send effect",
      );
    }
    if (
      audioAsVoice &&
      !["audio/mp4", "audio/x-m4a", "audio/m4a"].includes(file.contentType)
    ) {
      throw new Error("Photon voice notes require AAC audio in an M4A file");
    }
    // Photon replays the same attachment for this logical upload, even if the
    // following send was accepted but its response was lost.
    const attachmentId = await this.upload(file, {
      ...sendOptions,
      idempotencyKey: sendOptions.idempotencyKey
        ? `${sendOptions.idempotencyKey}:upload`
        : undefined,
    });
    return await this.sendContent(
      conversation,
      { type: audioAsVoice ? "voice" : "attachment", attachmentId },
      sendOptions,
    );
  }

  /** A message id is never authority to act in a different conversation. */
  async messageInConversation(
    conversation: PhotonConversation,
    messageId: string,
  ) {
    const message = await this.photon.projects.getMessage({
      path: { projectId: this.projectId, messageId },
    });
    if (
      !message ||
      message.platform !== "imessage" ||
      message.space.platform !== "imessage" ||
      message.space.id !== conversation.spaceId
    ) {
      throw new Error(
        "Photon message does not belong to the selected iMessage conversation",
      );
    }
    return message;
  }

  async updateMessage(
    conversation: PhotonConversation,
    messageId: string,
    content: UpdateContent,
    guard?: PhotonWriteGuard,
  ): Promise<void> {
    await this.messageInConversation(conversation, messageId);
    assertPhotonWrite(guard);
    await this.photon.projects.updateMessage({
      path: { projectId: this.projectId, messageId },
      body: { content },
      headers: { idempotencyKey: `openclaw-edit:${randomUUID()}` },
    });
  }

  async deleteMessage(
    conversation: PhotonConversation,
    messageId: string,
    guard?: PhotonWriteGuard,
  ): Promise<void> {
    await this.messageInConversation(conversation, messageId);
    assertPhotonWrite(guard);
    await this.photon.projects.deleteMessage({
      path: { projectId: this.projectId, messageId },
    });
  }

  async conversationBySpace(spaceId: string): Promise<PhotonConversation> {
    const space = await this.photon.projects.getSpace({
      path: { projectId: this.projectId, spaceId },
    });
    if (!space || space.platform !== "imessage" || space.kind !== "direct") {
      throw new Error(
        "Photon target must be a direct iMessage Space in this project",
      );
    }
    const agents = [];
    for (const userId of space.participantIds) {
      const user = await this.photon.projects.getUser({
        path: { projectId: this.projectId, userId },
      });
      if (
        user?.platform === "imessage" &&
        user.kind === "agent" &&
        user.projectId === this.projectId
      ) {
        agents.push(user);
      }
    }
    if (agents.length !== 1) {
      throw new Error(
        "Photon Space must have exactly one project agent line; reply after receiving a message to select the line",
      );
    }
    return {
      spaceId,
      agentUserId: agents[0].id,
      agentHandle: agents[0].handle,
    };
  }

  /**
   * Upload bytes as a project attachment. The endpoint takes
   * `multipart/related`: a JSON part (contentType, sizeBytes, filename), then
   * the bytes. The generated client has no helper for it, so this is a plain
   * fetch. Returns the attachment id.
   */
  async upload(
    file: PhotonOutboundFile,
    options?: PhotonWriteGuard & { idempotencyKey?: string },
  ): Promise<string> {
    const boundary = `openclaw-${randomUUID()}`;
    const meta = JSON.stringify({
      contentType: file.contentType,
      sizeBytes: file.buffer.length,
      filename: file.fileName,
    });
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Type: application/json\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${file.contentType}\r\n\r\n`,
      ),
      file.buffer,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    assertPhotonWrite(options);
    const response = await this.fetchImpl(
      `${this.origin}/v1/projects/${encodeURIComponent(this.projectId)}/attachments`,
      {
        method: "POST",
        signal: AbortSignal.timeout(60_000),
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Photon-Version": API_VERSION,
          // Photon refuses any parameter other than the boundary.
          "Content-Type": `multipart/related; boundary=${boundary}`,
          "Idempotency-Key":
            options?.idempotencyKey ?? `openclaw-upload:${randomUUID()}`,
        },
        body,
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        `Photon attachment upload failed: HTTP ${response.status}`,
      );
    }
    const text = await response.text();
    let id: unknown;
    try {
      id = (JSON.parse(text) as { id?: unknown }).id;
    } catch {
      id = undefined;
    }
    if (typeof id !== "string" || !id) {
      throw new Error("Photon attachment upload returned no attachment id");
    }
    return id;
  }

  async downloadAttachment(
    attachmentId: string,
    maxBytes = 20 * 1024 * 1024,
  ): Promise<PhotonDownloadedAttachment> {
    const path = { projectId: this.projectId, attachmentId };
    const meta = await this.photon.projects.getAttachment({ path });
    if (meta.sizeBytes > maxBytes)
      throw new Error("Photon attachment exceeds mediaMaxMb");
    const response = await this.fetchImpl(
      `${this.origin}/v1/projects/${encodeURIComponent(this.projectId)}/attachments/${encodeURIComponent(attachmentId)}/content`,
      {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Photon-Version": API_VERSION,
        },
        signal: AbortSignal.timeout(60_000),
        redirect: "error",
      },
    );
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(
        `Photon attachment download failed: HTTP ${response.status}`,
      );
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes)
          throw new Error("Photon attachment exceeds mediaMaxMb");
        chunks.push(Buffer.from(value));
      }
    } finally {
      await reader.cancel();
    }
    return {
      buffer: Buffer.concat(chunks),
      contentType: meta.contentType || "application/octet-stream",
      fileName: meta.filename,
    };
  }

  async attachmentSize(attachmentId: string): Promise<number | undefined> {
    const meta = await this.photon.projects.getAttachment({
      path: { projectId: this.projectId, attachmentId },
    });
    return typeof meta.sizeBytes === "number" ? meta.sizeBytes : undefined;
  }

  async setTyping(
    conversation: PhotonConversation,
    typing: boolean,
  ): Promise<void> {
    await this.photon.projects.sendMessage({
      path: { projectId: this.projectId },
      headers: { idempotencyKey: `openclaw-typing:${randomUUID()}` },
      body: {
        spaceId: conversation.spaceId,
        senderId: conversation.agentUserId,
        content: { type: "typing", active: typing },
      },
    });
  }

  async markRead(
    spaceId: string,
    messageId?: string,
    guard?: PhotonWriteGuard,
  ): Promise<void> {
    assertPhotonWrite(guard);
    await this.photon.projects.markSpaceRead({
      path: { projectId: this.projectId, spaceId },
      headers: { idempotencyKey: `openclaw-read:${messageId || randomUUID()}` },
    });
  }

  /** Shared-line assignments: which line each handle texts. */
  async listAssignments(): Promise<Array<{ handle: string; line: string }>> {
    const out: Array<{ handle: string; line: string }> = [];
    let pageToken: string | undefined;
    do {
      const page =
        await this.photon.projects.platforms.imessage.assignments.list({
          path: { projectId: this.projectId },
          ...(pageToken ? { query: { pageToken } } : {}),
        });
      for (const assignment of page.assignments) {
        if (!assignment.releasedAt && assignment.platform === "imessage") {
          out.push({
            handle: assignment.handle,
            line: assignment.assignedPhoneNumber,
          });
        }
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
    return out;
  }

  /** Numbers of the project's own (dedicated) iMessage lines. */
  async listDedicatedLines(): Promise<string[]> {
    const lines: string[] = [];
    let pageToken: string | undefined;
    do {
      const page = await this.photon.projects.platforms.listResources({
        path: { projectId: this.projectId },
        ...(pageToken ? { query: { pageToken } } : {}),
      });
      for (const resource of page.resources) {
        const phone = (resource.detail as { phoneNumber?: unknown })
          .phoneNumber;
        if (
          resource.state === "active" &&
          resource.abilities.includes("imessage") &&
          typeof phone === "string" &&
          phone
        ) {
          lines.push(phone);
        }
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
    return lines;
  }

  async createOrGetUser(
    handle: string,
    guard?: PhotonWriteGuard,
  ): Promise<string> {
    assertPhotonWrite(guard);
    const user = await this.photon.projects.createOrGetUser({
      path: { projectId: this.projectId },
      body: { handle, platform: "imessage" },
    });
    return recordId(user);
  }

  async createOrGetSpace(
    agentUserId: string,
    peerUserId: string,
  ): Promise<string> {
    const space = await this.photon.projects.createOrGetSpace({
      path: { projectId: this.projectId },
      // A fresh key per call: replaying a key returns the Space stored for it,
      // which would hand a stale-conversation retry the same Space back. Photon
      // converges a DM by its participants, so a new key still finds it.
      headers: { idempotencyKey: `openclaw-space:${randomUUID()}` },
      // iMessage uses the first participant as the creator: the line.
      body: { platform: "imessage", participantIds: [agentUserId, peerUserId] },
    });
    // 202 with no body: Photon is still creating the Space.
    if (!space) {
      throw new Error(
        "Photon is still creating this conversation; try again shortly.",
      );
    }
    return recordId(space);
  }

  /**
   * Find the DM with `handle`: its shared-line assignment names the line, or
   * else the project's dedicated line. A shared line can only answer someone
   * who has texted it; Photon refuses the send otherwise.
   */
  async resolveConversation(handle: string): Promise<PhotonConversation> {
    const peer = normalizePhotonHandle(handle);
    const assignment = (await this.listAssignments()).find(
      (entry) => normalizePhotonHandle(entry.handle) === peer,
    );
    const line = assignment?.line ?? (await this.listDedicatedLines())[0];
    if (!line) {
      throw new Error(
        `Photon project ${this.projectId} has no iMessage line for ${handle}: assign it a shared line or add a dedicated line in the dashboard.`,
      );
    }
    const agentUserId = await this.createOrGetUser(line);
    const peerUserId = await this.createOrGetUser(peer);
    const spaceId = await this.createOrGetSpace(agentUserId, peerUserId);
    return { spaceId, agentUserId, agentHandle: line };
  }
}
