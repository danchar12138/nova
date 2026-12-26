import { native } from "nova-native";

const hostConfig = (native as unknown as { config?: { width?: number; height?: number; hdr?: boolean } }).config ?? {};

/** Current frame output size in pixels (fixed headless), and the startup HDR render path. Read inside callbacks or use onDisplayResize. */
export const display: { readonly width: number; readonly height: number; readonly hdr: boolean } = {
    width: hostConfig.width ?? 1280,
    height: hostConfig.height ?? 720,
    hdr: !!hostConfig.hdr,
};
