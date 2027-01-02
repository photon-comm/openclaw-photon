// Photon helper module supports config schema behavior.
import {
  DmPolicySchema,
  MarkdownConfigSchema,
  ReplyRuntimeConfigSchemaShape,
  requireOpenAllowFrom,
} from "openclaw/plugin-sdk/channel-config-schema";
import { buildSecretInputSchema } from "openclaw/plugin-sdk/secret-input";
import { z } from "zod";
import { photonChannelConfigUiHints } from "./config-ui-hints.js";

export const PhotonConfigSchema = z
  .object({
    name: z.string().optional(),
    defaultAccount: z.string().optional(),
    enabled: z.boolean().optional(),
    projectId: z.string().optional(),
    apiKey: buildSecretInputSchema().optional(),
    // v0.1 (Stable) setting, ignored since v0.2; accepted so old configs load.
    projectSecret: buildSecretInputSchema().optional(),
    dmPolicy: DmPolicySchema.optional().default("pairing"),
    allowFrom: z.array(z.union([z.string(), z.number()])).optional(),
    defaultTo: z.string().optional(),
    replyToMode: z.enum(["off", "first", "all"]).optional(),
    reactions: z.boolean().optional(),
    markdown: MarkdownConfigSchema,
    ...ReplyRuntimeConfigSchemaShape,
  })
  .strict()
  .superRefine((value, ctx) => {
    requireOpenAllowFrom({
      policy: value.dmPolicy,
      allowFrom: value.allowFrom,
      ctx,
      path: ["allowFrom"],
      message:
        'channels.photon.dmPolicy="open" requires channels.photon.allowFrom to include "*"',
    });
  });

// Project our own Zod schema: SDK releases can use different Zod patches,
// whose toJSONSchema callback types are not assignable across copies.
export const PhotonChannelConfigSchema = {
  schema: z.toJSONSchema(PhotonConfigSchema, {
    target: "draft-07",
    unrepresentable: "any",
  }),
  uiHints: photonChannelConfigUiHints,
  runtime: {
    safeParse(value: unknown) {
      const result = PhotonConfigSchema.safeParse(value);
      return result.success
        ? { success: true as const, data: result.data }
        : {
            success: false as const,
            issues: result.error.issues.map((issue) => ({
              path: issue.path.filter(
                (part): part is string | number =>
                  typeof part === "string" || typeof part === "number",
              ),
              message: issue.message,
            })),
          };
    },
  },
};
