// A stand-in for `codex app-server` that only opens threads and lists models: GPT-6.2 Sol with
// Fast, as Codex 0.171.0 reports it, and GPT-6 Luna without.
import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const model = (id, displayName, serviceTiers) => ({
    id,
    model: id,
    displayName,
    description: displayName,
    hidden: false,
    supportedReasoningEfforts: [{ reasoningEffort: "high", description: "" }],
    defaultReasoningEffort: "high",
    additionalSpeedTiers: serviceTiers.map((tier) => tier.id),
    serviceTiers,
    defaultServiceTier: null,
    isDefault: false,
});
createInterface({ input: process.stdin }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.id === undefined || message.method === undefined) return;
    const reply = (result) => send({ id: message.id, result });
    if (message.method === "thread/start") {
        return reply({ thread: { id: "t1" }, model: "gpt-6.2-sol", reasoningEffort: null });
    }
    if (message.method === "model/list") {
        return reply({
            data: [
                model("gpt-6.2-sol", "GPT-6.2 Sol", [
                    { id: "priority", name: "Fast", description: "1.5x speed" },
                ]),
                model("gpt-6-luna", "GPT-6 Luna", []),
            ],
            nextCursor: null,
        });
    }
    return reply({});
});
