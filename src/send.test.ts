import { normalizePhotonPayloadBatch } from "./payload.js";
// Photon tests cover send behavior.
import { describe, expect, it, vi } from "vitest";

vi.mock("openclaw/plugin-sdk/outbound-media", () => ({
  loadOutboundMediaFromUrl: vi.fn(async () => ({
    buffer: Buffer.from("png-bytes"),
    contentType: "image/png",
  })),
}));

import {
  clearActivePhotonClient,
  setActivePhotonClient,
  type PhotonClient,
} from "./client.js";
import {
  preparePhotonText,
  sendMessagePhoton,
  sendPhotonPayload,
  withPhotonClient,
} from "./send.js";
import type { CoreConfig } from "./types.js";

vi.stubGlobal("fetch", async () => {
  throw new Error("Unexpected HTTP request in send unit tests");
});

const cfg = {
  channels: {
    photon: {
      projectId: "pho_prj_test",
      apiKey: "pho_sk_test",
    },
  },
} as CoreConfig;

function installFakeClient() {
  const sendText = vi.fn(async () => ({
    messageId: "m-1",
    spaceId: "space-1",
  }));
  const sendFile = vi.fn(async () => ({
    messageId: "m-2",
    spaceId: "space-1",
  }));
  const sendContent = vi.fn<PhotonClient["sendContent"]>(async () => ({
    messageId: "m-native",
    spaceId: "space-1",
  }));
  const fake = {
    projectId: "pho_prj_test",
    options: { apiKey: "pho_sk_test" },
    sendText,
    sendFile,
    sendContent,
  } as unknown as PhotonClient;
  setActivePhotonClient("default", fake);
  return { fake, sendText, sendFile, sendContent };
}

describe("sendMessagePhoton", () => {
  it("sends text through the active client", async () => {
    const { fake, sendText } = installFakeClient();
    const result = await sendMessagePhoton("photon:+15551234567", "hello", {
      cfg,
    });

    expect(sendText).toHaveBeenCalledWith("+15551234567", "hello");
    expect(result.messageId).toBe("m-1");
    expect(result.conversationId).toBe("space-1");
    expect(result.target).toEqual({ kind: "chat", id: "+15551234567" });
    expect(result.receipt.platformMessageIds).toEqual(["m-1"]);
    expect(result.receipt.parts[0]).toMatchObject({
      platformMessageId: "m-1",
      kind: "text",
    });
    clearActivePhotonClient("default", fake);
  });

  it("sends to an iMessage email", async () => {
    const { fake, sendText } = installFakeClient();
    await sendMessagePhoton("photon:Me@iCloud.com", "hi", { cfg });
    expect(sendText).toHaveBeenCalledWith("me@icloud.com", "hi");
    clearActivePhotonClient("default", fake);
  });

  it("sends media first, then the caption as its own bubble", async () => {
    const { fake, sendText, sendFile } = installFakeClient();
    const result = await sendMessagePhoton("+15551234567", "caption", {
      cfg,
      mediaUrl: "https://example.com/cat.png",
    });

    expect(sendFile).toHaveBeenCalledWith("+15551234567", {
      buffer: Buffer.from("png-bytes"),
      contentType: "image/png",
      fileName: "cat.png",
    });
    expect(sendText).toHaveBeenCalledWith("+15551234567", "caption");
    expect(sendFile.mock.invocationCallOrder[0]).toBeLessThan(
      sendText.mock.invocationCallOrder[0],
    );
    expect(result.messageId).toBe("m-2");
    clearActivePhotonClient("default", fake);
  });

  it("rejects unconfigured accounts", async () => {
    await expect(
      sendMessagePhoton("+15551234567", "hello", {
        cfg: { channels: {} } as CoreConfig,
      }),
    ).rejects.toThrow(/not configured/);
  });

  it("rejects targets that are not a phone or email", async () => {
    const { fake } = installFakeClient();
    await expect(
      sendMessagePhoton("pho_spc_123", "hello", { cfg }),
    ).rejects.toThrow(/Invalid Photon target/);
    clearActivePhotonClient("default", fake);
  });

  it("rejects empty payloads", async () => {
    const { fake } = installFakeClient();
    await expect(
      sendMessagePhoton("+15551234567", "   ", { cfg }),
    ).rejects.toThrow(/text or media/);
    clearActivePhotonClient("default", fake);
  });
});

describe("preparePhotonText", () => {
  it("flattens Markdown to plain text", () => {
    const out = preparePhotonText(
      "**Paris** is the _capital_ of `France`.",
      cfg,
      "default",
    );
    expect(out).toBe("Paris is the capital of France.");
  });
});

describe("durable Photon payloads", () => {
  it.each([
    { content: { type: "location.request" } },
    {
      content: {
        type: "app",
        url: "https://example.com/meetup",
        layout: { title: "Meetup", subtitle: "Saturday" },
      },
    },
    {
      content: {
        type: "app",
        url: "https://example.com/meetup",
        layout: { title: "Custom" },
      },
      imessage: {
        app: {
          bundleId: "com.example.Trails.MessagesExtension",
          name: "Trails",
          teamId: "ABCDE12345",
        },
      },
    },
  ])(
    "keeps free native $content.type content on the durable path without fallback text",
    async (native) => {
      const { fake, sendContent, sendText } = installFakeClient();
      try {
        const payload = normalizePhotonPayloadBatch([
          { text: "Fallback only", channelData: { photon: native } },
        ])[0];
        const ctx = {
          cfg,
          to: "space:pho_spc_test",
          text: "Fallback only",
          payload,
          deliveryQueueId: "free-native",
        };
        await sendPhotonPayload(ctx);
        await sendPhotonPayload(JSON.parse(JSON.stringify(ctx)));
        expect(sendContent).toHaveBeenCalledTimes(2);
        expect(sendContent.mock.calls[0][1]).toEqual(native.content);
        expect(sendContent.mock.calls[0][2]?.idempotencyKey).toBeDefined();
        expect(sendContent.mock.calls[0][2]).toMatchObject({
          idempotencyKey: sendContent.mock.calls[1][2]?.idempotencyKey,
          ...(native.imessage ? { imessage: native.imessage } : {}),
        });
        expect(sendText).not.toHaveBeenCalled();
      } finally {
        clearActivePhotonClient("default", fake);
      }
    },
  );

  it("sends validated native content without the generic fallback bubble", async () => {
    const { fake, sendContent, sendText } = installFakeClient();
    try {
      const sent = await sendPhotonPayload({
        cfg,
        to: "space:pho_spc_test",
        text: "Fallback",
        payload: {
          text: "Fallback",
          channelData: {
            photon: {
              content: { type: "text", format: "xml", text: "<b>Native</b>" },
            },
          },
        },
        deliveryQueueId: "queue-1",
        deliveryPartIndex: 2,
      });
      expect(sendContent).toHaveBeenCalledWith(
        "space:pho_spc_test",
        { type: "text", format: "xml", text: "<b>Native</b>" },
        expect.objectContaining({
          idempotencyKey: "openclaw-durable:queue-1:2",
        }),
      );
      expect(sendText).not.toHaveBeenCalled();
      expect(sent.receipt.platformMessageIds).toEqual(["m-native"]);
    } finally {
      clearActivePhotonClient("default", fake);
    }
  });

  it("preserves every ordinary media URL and reports its result", async () => {
    const { fake, sendFile } = installFakeClient();
    const onDeliveryResult = vi.fn();
    try {
      await sendPhotonPayload({
        cfg,
        to: "+15551234567",
        text: "",
        payload: {
          mediaUrls: [
            "https://example.test/a.png",
            "https://example.test/b.png",
          ],
        },
        onDeliveryResult,
      });
      expect(sendFile).toHaveBeenCalledTimes(2);
      expect(onDeliveryResult).toHaveBeenCalledTimes(2);
    } finally {
      clearActivePhotonClient("default", fake);
    }
  });

  it("rejects invalid persisted native content before sending", async () => {
    const { fake, sendContent } = installFakeClient();
    try {
      await expect(
        sendPhotonPayload({
          cfg,
          to: "+15551234567",
          text: "",
          payload: {
            channelData: { photon: { content: { type: "invalid" } } },
          },
        }),
      ).rejects.toThrow();
      expect(sendContent).not.toHaveBeenCalled();
    } finally {
      clearActivePhotonClient("default", fake);
    }
  });
});

describe("Photon active client identity", () => {
  it("does not reuse another project's active client", async () => {
    const { fake } = installFakeClient();
    try {
      const actual = await withPhotonClient(
        {
          accountId: "default",
          projectId: "pho_prj_other",
          apiKey: "pho_sk_other",
        },
        async (client) => client,
      );
      expect(actual).not.toBe(fake);
      expect(actual.projectId).toBe("pho_prj_other");
    } finally {
      clearActivePhotonClient("default", fake);
    }
  });
});

describe("durable Photon payload positions", () => {
  it("distinguishes identical siblings and preserves their keys on retry", async () => {
    const { fake, sendContent } = installFakeClient();
    const payload = {
      text: "fallback",
      channelData: {
        photon: { content: { type: "text", format: "plain", text: "same" } },
      },
    };
    const batch = normalizePhotonPayloadBatch([payload, payload]);
    const recovered = normalizePhotonPayloadBatch(
      JSON.parse(JSON.stringify([batch[1]])),
    );
    try {
      for (const item of [...batch, ...recovered])
        await sendPhotonPayload({
          cfg,
          to: "+15551234567",
          payload: item,
          deliveryQueueId: "batch-fixture",
        } as never);
      const keys = sendContent.mock.calls.map(
        (call) =>
          (call as unknown as [unknown, unknown, { idempotencyKey: string }])[2]
            .idempotencyKey,
      );
      expect(keys[0]).not.toBe(keys[1]);
      expect(keys[2]).toBe(keys[1]);
    } finally {
      clearActivePhotonClient("default", fake);
    }
  });
});
