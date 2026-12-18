import { closeMainWindow, environment, open, showToast, Toast } from "@raycast/api";
import { runAppleScript } from "run-applescript";
import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import os from "os";

export const AMO_ADDON_URL = "https://addons.mozilla.org/firefox/addon/ytm-raycast-bridge/";

/**
 * Checks if a specific application is currently running via AppleScript.
 */
export async function isAppRunning(appName: string): Promise<boolean> {
  try {
    const safeName = appName.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const res = await runAppleScript(`application "${safeName}" is running`);
    return res.trim() === "true";
  } catch {
    return false;
  }
}

/**
 * Registers the native messaging host manifest for Zen, Firefox, and other Gecko variants.
 */
export function ensureNativeMessagingHostRegistered(): boolean {
  const binaryPath = path.join(environment.assetsPath, "zen-host");

  if (!fs.existsSync(binaryPath)) {
    return false;
  }

  // Ensure executable permission
  try {
    fs.chmodSync(binaryPath, 0o755);
  } catch {
    // Ignore error if permission already set
  }

  // Remove macOS Gatekeeper quarantine attribute if present
  try {
    execFileSync("xattr", ["-d", "com.apple.quarantine", binaryPath], { stdio: "ignore" });
  } catch {
    // Ignore error if quarantine attribute not present
  }

  const manifestContent = JSON.stringify(
    {
      name: "com.raycast.youtube_music",
      description: "Raycast YouTube Music Native Messaging Host",
      path: binaryPath,
      type: "stdio",
      allowed_extensions: ["youtube-music-raycast@local", "ytm-raycast-bridge@local"],
    },
    null,
    2
  );

  const geckoVariants = [
    "Mozilla",
    "zen",
    "zen-twilight",
    "zen-beta",
    "zen-nightly",
    "Firefox",
    "Floorp",
    "Waterfox",
    "LibreWolf",
  ];

  let success = false;
  const appSupport = path.join(os.homedir(), "Library", "Application Support");

  for (const variant of geckoVariants) {
    const dir = path.join(appSupport, variant, "NativeMessagingHosts");
    try {
      // Only create if the parent application directory exists, or for primary variants (Mozilla, zen)
      const parentDir = path.join(appSupport, variant);
      if (variant === "Mozilla" || variant === "zen" || fs.existsSync(parentDir)) {
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
        const manifestPath = path.join(dir, "com.raycast.youtube_music.json");
        fs.writeFileSync(manifestPath, manifestContent, "utf8");
        success = true;
      }
    } catch {
      // Continue to next directory if one fails
    }
  }

  return success;
}

export default async () => {
  const success = ensureNativeMessagingHostRegistered();

  if (success) {
    await showToast({
      title: "Zen / Firefox Bridge Configured",
      message: "Install the companion add-on in your browser to complete setup.",
      style: Toast.Style.Success,
      primaryAction: {
        title: "Install Browser Add-on",
        onAction: () => {
          open(AMO_ADDON_URL);
        },
      },
    });
  } else {
    await showToast({
      title: "Bridge Setup Failed",
      message: "Could not register native messaging host manifests.",
      style: Toast.Style.Failure,
    });
  }

  await closeMainWindow();
};
