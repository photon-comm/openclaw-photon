// Photon Beta (2.0) API for one project: https://api.photon.codes/v1, through
// the `@photon-ai/api` client and a project API key (`pho_sk_...`).
//
// Everything the gateway sends goes through here: text, attachments, typing,
// read receipts, plus the lookups that find the conversation (Space) and the
// line (agent User) for a handle. Plain request/response; the live event
// stream lives in events.ts.
import { randomUUID } from "node:crypto";
import { ApiError, PhotonError, ResponseValidationError } from "@photon-ai/api";
import { API_VERSION, Photon } from "./photon-version.js";
import { normalizePhotonHandle } from "./normalize.js";
import { photonApiOrigin } from "./origin.js";

export { photonApiOrigin };

/** One readable line for any Photon client error, with the request id when there is one. */
export function describePhotonError(err: unknown): string {
  if (err instanceof ApiError) {
    const body = (err.body ?? {}) as { code?: unknown; detail?: unknown; error?: unknown };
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

/** A DM between the project's line (the agent User) and one person. */
export type PhotonConversation = {
  spaceId: string;
  /** The line's User id (`pho_usr_...`); sends go out as this sender. */
  agentUserId: string;
  /** The line's number, when known. */
  agentHandle?: string;
};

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
    const project = await this.photon.projects.get({ path: { projectId: this.projectId } });
    return { projectId: project.projectId, name: project.name };
  }

  async sendText(conversation: PhotonConversation, text: string): Promise<{ id: string }> {
    const message = await this.photon.projects.sendMessage({
      path: { projectId: this.projectId },
      headers: { idempotencyKey: `openclaw-text:${randomUUID()}` },
      body: {
        spaceId: conversation.spaceId,
        senderId: conversation.agentUserId,
        content: { type: "text", format: "plain", text },
      },
    });
    if (!("id" in message)) {
      throw new Error("Photon returned a message for an unsupported platform.");
    }
    return { id: String(message.id) };
  }

  async sendFile(
    conversation: PhotonConversation,
    file: PhotonOutboundFile,
  ): Promise<{ id: string }> {
    const attachmentId = await this.upload(file);
    const message = await this.photon.projects.sendMessage({
      path: { projectId: this.projectId },
      headers: { idempotencyKey: `openclaw-file:${attachmentId}` },
      body: {
        spaceId: conversation.spaceId,
        senderId: conversation.agentUserId,
        content: { type: "attachment", attachmentId },
      },
    });
    if (!("id" in message)) {
      throw new Error("Photon returned a message for an unsupported platform.");
    }
    return { id: String(message.id) };
  }

  /**
   * Upload bytes as a project attachment. The endpoint takes
   * `multipart/related`: a JSON part (contentType, sizeBytes, filename), then
   * the bytes. The generated client has no helper for it, so this is a plain
   * fetch. Returns the attachment id.
   */
  async upload(file: PhotonOutboundFile): Promise<string> {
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
    const response = await this.fetchImpl(
      `${this.origin}/v1/projects/${encodeURIComponent(this.projectId)}/attachments`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Photon-Version": API_VERSION,
          // Photon refuses any parameter other than the boundary.
          "Content-Type": `multipart/related; boundary=${boundary}`,
          "Idempotency-Key": `openclaw-upload:${randomUUID()}`,
        },
        body,
      },
    );
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`Photon attachment upload failed: HTTP ${response.status}: ${text.slice(0, 300)}`);
    }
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

  async downloadAttachment(attachmentId: string): Promise<PhotonDownloadedAttachment> {
    const path = { projectId: this.projectId, attachmentId };
    const meta = await this.photon.projects.getAttachment({ path });
    const blob = await this.photon.projects.downloadAttachment({ path });
    return {
      buffer: Buffer.from(await blob.arrayBuffer()),
      contentType: meta.contentType || blob.type || "application/octet-stream",
      fileName: meta.filename,
    };
  }

  async attachmentSize(attachmentId: string): Promise<number | undefined> {
    const meta = await this.photon.projects.getAttachment({
      path: { projectId: this.projectId, attachmentId },
    });
    return typeof meta.sizeBytes === "number" ? meta.sizeBytes : undefined;
  }

  async setTyping(conversation: PhotonConversation, typing: boolean): Promise<void> {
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

  async markRead(spaceId: string, messageId: string): Promise<void> {
    await this.photon.projects.markSpaceRead({
      path: { projectId: this.projectId, spaceId },
      headers: { idempotencyKey: `openclaw-read:${messageId}` },
    });
  }

  /** Shared-line assignments: which line each handle texts. */
  async listAssignments(): Promise<Array<{ handle: string; line: string }>> {
    const out: Array<{ handle: string; line: string }> = [];
    let pageToken: string | undefined;
    do {
      const page = await this.photon.projects.platforms.imessage.assignments.list({
        path: { projectId: this.projectId },
        ...(pageToken ? { query: { pageToken } } : {}),
      });
      for (const assignment of page.assignments) {
        if (!assignment.releasedAt && assignment.platform === "imessage") {
          out.push({ handle: assignment.handle, line: assignment.assignedPhoneNumber });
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
        const phone = (resource.detail as { phoneNumber?: unknown }).phoneNumber;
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

  async createOrGetUser(handle: string): Promise<string> {
    const user = await this.photon.projects.createOrGetUser({
      path: { projectId: this.projectId },
      body: { handle, platform: "imessage" },
    });
    if (!("id" in user)) {
      throw new Error("Photon returned a user for an unsupported platform.");
    }
    return String(user.id);
  }

  async createOrGetSpace(agentUserId: string, peerUserId: string): Promise<string> {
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
      throw new Error("Photon is still creating this conversation; try again shortly.");
    }
    if (!("id" in space)) {
      throw new Error("Photon returned a space for an unsupported platform.");
    }
    return String(space.id);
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
