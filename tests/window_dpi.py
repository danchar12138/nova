"""Read-only Windows probe. Pass a running Nova project to compare perf.get with its settled HWND."""

import ctypes as c
from ctypes import wintypes as w
import sys
from pathlib import Path


user = c.WinDLL("user32", use_last_error=True)
user.SetThreadDpiAwarenessContext.restype = c.c_void_p
if not user.SetThreadDpiAwarenessContext(c.c_void_p(-4)):  # PER_MONITOR_AWARE_V2
    raise c.WinError(c.get_last_error())


def monitors():
    found = {}

    @c.WINFUNCTYPE(w.BOOL, w.HANDLE, w.HDC, c.POINTER(w.RECT), w.LPARAM)
    def collect(handle, dc, bounds, data):
        rect = bounds.contents
        x, y = w.UINT(), w.UINT()
        status = c.windll.shcore.GetDpiForMonitor(w.HANDLE(handle), 0, c.byref(x), c.byref(y))
        found[handle] = (rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top,
                         x.value if status == 0 else None)
        return True

    if not user.EnumDisplayMonitors(None, None, collect, 0):
        raise c.WinError(c.get_last_error())
    return found


def check_project(project, screens):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
    from nova_tools.ctl_client import CtlClient

    windows = []
    with CtlClient.connect_project(project, wait=2) as client:
        pid = int(client.pipe.rsplit("-", 1)[1])

        @c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
        def collect(handle, data):
            owner = w.DWORD()
            hwnd = w.HWND(handle)
            user.GetWindowThreadProcessId(hwnd, c.byref(owner))
            if owner.value == pid and user.IsWindowVisible(hwnd) and not user.IsIconic(hwnd):
                windows.append(hwnd)
            return True

        if not user.EnumWindows(collect, 0) or len(windows) != 1:
            raise RuntimeError(f"Expected one visible, restored game window for PID {pid}, found {len(windows)}")
        hwnd = windows[0]
        state = client.call("perf.get", {})["display"]["window"]
        print(state)
        user.MonitorFromWindow.restype = w.HANDLE
        _, _, width, height, dpi = screens[user.MonitorFromWindow(hwnd, 0)]
        rect = w.RECT()
        if not user.GetClientRect(hwnd, c.byref(rect)) or not dpi or user.GetDpiForWindow(hwnd) != dpi:
            raise RuntimeError("Cannot confirm per-monitor client bounds and window DPI")
        expected = dict(width=rect.right, height=rect.bottom, logicalWidth=rect.right, logicalHeight=rect.bottom,
                        desktopWidth=width, desktopHeight=height, pixelDensity=1, displayScale=dpi / 96,
                        contentScale=dpi / 96, pending=False, error="")
        for field, value in expected.items():
            if state[field] != value:
                raise AssertionError(f"{field}: expected {value}, observed {state[field]}")
        if not state["displayId"] or (state["fullscreen"] and (rect.right, rect.bottom) != (width, height)):
            raise AssertionError("Unknown display or incomplete desktop fullscreen")
        print("Window observation matches Windows")


if __name__ == "__main__":
    screens = monitors()
    if not screens:
        raise RuntimeError("No active displays")
    for screen in screens.values():
        print("Monitor (left, top, width px, height px, DPI)", screen)
    if len(sys.argv) > 1:
        check_project(sys.argv[1], screens)
