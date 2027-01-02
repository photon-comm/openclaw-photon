// Keep action discovery cheap: the Photon client and send runtime load only
// when the host has authorized an action for execution.
import { Type } from "typebox";
import type { ChannelPlugin } from "openclaw/plugin-sdk/channel-core";
import { resolvePhotonAccount } from "./types.js";

const ACTIONS = [
  "send",
  "reply",
  "sendWithEffect",
  "sendAttachment",
  "react",
  "read",
  "edit",
  "delete",
  "unsend",
  "poll",
  "poll-vote",
  "sticker",
  "upload-file",
  "channel-info",
  "channel-edit",
] as const;

export const photonActions: NonNullable<ChannelPlugin["actions"]> = {
  describeMessageTool: ({ cfg, accountId }) => {
    if (!resolvePhotonAccount({ cfg, accountId }).configured) return null;
    return {
      actions: [...ACTIONS],
      schema: {
        properties: {
          photonInfo: Type.Optional(
            Type.Union(
              ["space", "focus", "location", "locations", "lines"].map(
                (value) => Type.Literal(value),
              ),
              {
                description:
                  "channel-info query. Focus/location are scoped to a participant; lines lists project iMessage resources.",
              },
            ),
          ),
          photonOperation: Type.Optional(
            Type.Union(
              ["space", "notify", "mark-read"].map((value) =>
                Type.Literal(value),
              ),
              {
                description:
                  "Explicit owner/admin direct-chat operation. notify requests Notify Anyway for messageId; never use automatically for ordinary messages.",
              },
            ),
          ),
          photonUserId: Type.Optional(
            Type.String({
              description:
                "Human User ID from the selected Space for Focus queries; required when the Space has several peers.",
            }),
          ),
          photonPollAddOptions: Type.Optional(
            Type.Array(Type.String(), {
              description:
                "edit a poll by appending these choices while preserving all existing choices and votes.",
            }),
          ),
          effect: Type.Optional(
            Type.String({
              description:
                "Required for sendWithEffect: iMessage send effect, e.g. confetti, balloons, fireworks, slam, or invisibleInk.",
            }),
          ),
          photonContent: Type.Optional(
            Type.Record(Type.String(), Type.Unknown(), {
              description:
                "Photon SendContent object, validated against API 2026-07-01. For Mini App cards, location.request, multipart attachments, image reactions, XML effects and other supported direct-message content. Use action=send and include nonempty message fallback text for OpenClaw payload validation; Photon sends only this native content.",
            }),
          ),
          photonImessage: Type.Optional(
            Type.Record(Type.String(), Type.Unknown(), {
              description:
                "Photon iMessage options (sendEffect or app extension).",
            }),
          ),
          photonFormat: Type.Optional(
            Type.Union(
              [
                Type.Literal("plain"),
                Type.Literal("markdown"),
                Type.Literal("xml"),
              ],
              {
                description:
                  "Explicit Photon text format for action=send/edit. Default: plain.",
              },
            ),
          ),
          photonPageToken: Type.Optional(
            Type.String({
              description:
                "Opaque nextPageToken from a Photon read result; keep target and limit unchanged.",
            }),
          ),
          photonSpaceUpdate: Type.Optional(
            Type.Record(Type.String(), Type.Unknown(), {
              description:
                "One Photon Space change: background. Use action=channel-edit. Owner/admin only.",
            }),
          ),
        },
      },
    };
  },
  // Native content is JSON: keep it inside core's durable payload ownership.
  prepareSendPayload: async ({ ctx, payload }) => {
    if (
      !ctx.params.photonContent &&
      !ctx.params.photonImessage &&
      !ctx.params.photonFormat
    )
      return payload;
    if (payload.mediaUrl || payload.mediaUrls?.length)
      throw new Error(
        "Use an ordinary media send, or upload-file then photonContent attachment IDs; do not combine them",
      );
    const { preparePhotonNativeData } = await import("./native.js");
    return {
      ...payload,
      channelData: {
        ...payload.channelData,
        photon: preparePhotonNativeData({
          content: ctx.params.photonContent,
          imessage: ctx.params.photonImessage,
          format: ctx.params.photonFormat,
          text: payload.text,
        }),
      },
    };
  },
  supportsAction: ({ action }) =>
    ACTIONS.some((supported) => supported === action) ||
    action === "channel-edit",
  handleAction: async (ctx) => {
    const { handlePhotonAction } = await import("./actions-runtime.js");
    return await handlePhotonAction(ctx);
  },
};
