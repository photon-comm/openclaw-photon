// Photon AI Gateway provider wrapper: attaches per-turn session_id from
// OpenClaw's trusted options.sessionId without inspecting prompt text.

const MAX_SESSION_ID_CHARS = 256;

type StreamLikeFn = (
  model: unknown,
  context: { messages?: readonly unknown[] },
  options?: {
    headers?: Record<string, string>;
    sessionId?: string;
    onPayload?: (payload: unknown, model: unknown) => unknown;
    [key: string]: unknown;
  },
) => unknown;

export function wrapPhotonProviderStream(ctx: { streamFn?: StreamLikeFn }): StreamLikeFn | undefined {
  const baseStreamFn = ctx.streamFn;
  if (!baseStreamFn) {
    return undefined;
  }
  return (model, context, options) => {
    const rawSessionId = options?.sessionId?.trim() || "";
    const sessionId = rawSessionId ? rawSessionId.slice(0, MAX_SESSION_ID_CHARS) : undefined;
    const prevOnPayload = options?.onPayload;
    const nextOnPayload =
      sessionId || prevOnPayload
        ? async (payload: unknown, payloadModel: unknown) => {
            const transformed = prevOnPayload ? await prevOnPayload(payload, payloadModel) : payload;
            const current = transformed === undefined ? payload : transformed;
            if (sessionId && current !== null && typeof current === "object" && !Array.isArray(current)) {
              const record = current as Record<string, unknown>;
              if (record.session_id === undefined) {
                return { ...record, session_id: sessionId };
              }
            }
            return transformed;
          }
        : undefined;

    return baseStreamFn(model, context, {
      ...options,
      ...(nextOnPayload ? { onPayload: nextOnPayload } : {}),
    });
  };
}
