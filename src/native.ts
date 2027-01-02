import { SendMessageInputSchema } from "@photon-ai/api/2026-07-01";

/** Validate serializable content without resolving or creating a conversation. */
export function preparePhotonNativeData(params: {
  content?: unknown;
  imessage?: unknown;
  format?: unknown;
  text?: string;
}) {
  const body = SendMessageInputSchema.parse({
    path: { projectId: "pho_prj_validation" },
    body: {
      spaceId: "pho_spc_validation",
      senderId: "pho_usr_validation",
      content: params.content ?? {
        type: "text",
        format: params.format ?? "plain",
        text: params.text ?? "",
      },
      ...(params.imessage ? { imessage: params.imessage } : {}),
    },
  }).body;
  return {
    content: body.content,
    ...(body.imessage ? { imessage: body.imessage } : {}),
  };
}
