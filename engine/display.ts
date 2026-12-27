import { native } from "nova-native";

const hostConfig = (native as unknown as { config?: { width?: number; height?: number; hdr?: boolean } }).config ?? {};

/** Current frame output size in pixels (fixed headless), and the startup HDR render path. Read inside callbacks or use onDisplayResize. */
export const display: {
    /** @effect 读取当前画面宽度，用于水平布局。Read the current screen width in pixels for horizontal layout. */
    readonly width: number;
    /** @effect 读取当前画面高度，用于垂直布局。Read the current screen height in pixels for vertical layout. */
    readonly height: number;
    readonly hdr: boolean;
} = {
    width: hostConfig.width ?? 1280,
    height: hostConfig.height ?? 720,
    hdr: !!hostConfig.hdr,
};
