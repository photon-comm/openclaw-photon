// OpenClaw entry point: registers the Photon iMessage channel and Photon AI Gateway provider wrapper.
import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { photonPlugin } from "./src/channel.js";
import { wrapPhotonProviderStream } from "./src/provider.js";
import { setPhotonRuntime } from "./src/runtime.js";
export default defineChannelPluginEntry({
    id: "photon",
    name: "Photon",
    description: "iMessage channel for OpenClaw through Photon",
    plugin: photonPlugin,
    setRuntime: setPhotonRuntime,
    registerFull(api) {
        api.registerProvider({
            id: "photon",
            label: "Photon AI Gateway",
            envVars: ["PHOTON_API_KEY"],
            auth: [],
            wrapStreamFn: wrapPhotonProviderStream,
            wrapSimpleCompletionStreamFn: wrapPhotonProviderStream,
        });
    },
});
