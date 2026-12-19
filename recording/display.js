const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { BrowserWindow, screen } = require("electron");
const { loadMacNative } = require("./nativeMac");

// Read only the front app's first visible, normal window, in macOS screen points.
const macBounds = `
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
const pid = Number($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier);
const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0));
const front = ObjC.deepUnwrap(list).find(w => w.kCGWindowOwnerPID === pid && w.kCGWindowLayer === 0 &&
  w.kCGWindowAlpha > 0 && w.kCGWindowBounds.Width > 1 && w.kCGWindowBounds.Height > 1);
if (front) {
  const b = front.kCGWindowBounds;
  [b.X, b.Y, b.Width, b.Height].join(",");
}`;

// DWM returns physical pixels even when the monitors have different scale factors.
const windowsBounds = `
Add-Type -Name Frame -Namespace Desktop -MemberDefinition @"
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(
    IntPtr window, int attribute, [Out] int[] bounds, int size);
"@
$window = [Desktop.Frame]::GetForegroundWindow()
$b = [int[]](0,0,0,0)
if ([Desktop.Frame]::DwmGetWindowAttribute($window, 9, $b, 16) -eq 0) {
  $b[0], $b[1], ($b[2]-$b[0]), ($b[3]-$b[1]) -join ","
}`;

// Start the lookup before creating the picker, while the original window still has focus.
async function focusedDisplay() {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused) return screen.getDisplayMatching(focused.getBounds());
  const fallback = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const mac = process.platform === "darwin";
  if (screen.getAllDisplays().length < 2 || (!mac && process.platform !== "win32")) return fallback;
  if (mac) {
    const native = loadMacNative();
    if (native && typeof native.getFocusedWindowBounds === "function") {
      try {
        const bounds = native.getFocusedWindowBounds();
        if (bounds && bounds.width > 0 && bounds.height > 0 && Number.isFinite(bounds.x) && Number.isFinite(bounds.y)) {
          return screen.getDisplayMatching(bounds);
        }
      } catch {
        // Fall through to osascript.
      }
    }
  }
  try {
    const { stdout } = await promisify(execFile)(
      mac ? "/usr/bin/osascript" : "powershell.exe",
      mac ? ["-l", "JavaScript", "-e", macBounds] : ["-NoProfile", "-NonInteractive", "-Command", windowsBounds],
      { windowsHide: true, timeout: mac ? 1200 : 3000 }
    );
    const [x, y, width, height] = stdout.trim().split(",").map(value => Math.round(Number(value)));
    if (width > 0 && height > 0 && Number.isFinite(x) && Number.isFinite(y)) {
      const bounds = { x, y, width, height };
      return screen.getDisplayMatching(mac ? bounds : screen.screenToDipRect(null, bounds));
    }
  } catch {
    // A desktop or a restricted session may not report a foreground window.
  }
  return fallback;
}

// Keep the picker centered and the small live controls in the bottom right, clear of the dock.
function positionWindow(window, display, compact = false) {
  const { x, y, width, height } = display.workArea;
  const [w, h] = window.getSize();
  const inset = space => Math.max(0, compact ? space - 16 : Math.round(space / 2));
  window.setPosition(x + inset(width - w), y + inset(height - h));
}

module.exports = { focusedDisplay, positionWindow };
