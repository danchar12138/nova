import { deterministic } from "../random";
import { native, type AssetResult } from "nova-native";

// Requests are fulfilled in issue order. Deliver small images together, yielding after a large transfer or a model assembly.
const pending = new Map<number, { model: boolean; resolve: (result: AssetResult) => void; reject: (error: unknown) => void }>();

/** @internal The native host discards the queue with the matching script context. */
export function requestAsset(...args: Parameters<typeof native.assetSubmit>): Promise<AssetResult> {
    return new Promise((resolve, reject) => pending.set(native.assetSubmit(...args), {model: args[1] === "model", resolve, reject}));
}

/** @internal Called from the same frame pump as GPU readbacks. */
export function pollAssets(): void {
    if (!pending.size) return;
    let bytes = 0, count = 0;
    for (const [ticket, job] of pending) {
        try {
            const result = native.assetPoll(ticket, deterministic);
            if (!result.ticket) return;
            bytes += (result.data?.byteLength ?? 0) + (result.directions?.byteLength ?? 0);
            job.resolve(result);
        } catch (error) {
            job.reject(error);
        }
        pending.delete(ticket);
        if (deterministic || job.model || ++count >= 16 || bytes >= 4 * 1024 * 1024) return;
    }
}
