import { getPreferenceValues, open, showToast, Toast } from "@raycast/api";
import { showFailureToast } from "@raycast/utils";
import { runAppleScript } from "run-applescript";
import net from "net";
import fs from "fs";

import { runInArdia } from "./ardia";
import { ensureNativeMessagingHostRegistered, isAppRunning, AMO_ADDON_URL } from "./setup-zen-bridge";

type SupportedBrowsers = "Safari" | "Chrome" | "YouTube Music" | "Microsoft Edge" | "Zen" | "Firefox";
type UrlPreference = "music" | "youtube" | "both";

const SOCKET_PATH = "/tmp/raycast_ytm.sock";
const GECKO_BROWSERS = ["zen", "firefox", "floorp", "librewolf", "waterfox"];

function isGeckoBrowser(browserName: string): boolean {
  const lower = browserName.toLowerCase();
  return GECKO_BROWSERS.some((name) => lower.includes(name));
}

/**
 * Why a tab lookup failed. Silent callers (such as the Now Playing poll) get this
 * through `onError`, because a suppressed toast would otherwise leave them unable
 * to tell a missing tab from a missing permission.
 */
export type TabError =
  | "no-tab"
  | "js-events-disabled"
  | "js-error"
  | "automation"
  | "browser-unavailable"
  | "applescript-error"
  | "ardia-cli"
  | "ardia-install";

export const ardiaErrors = {
  "ardia-install": { title: "Ardia CLI Not Found", description: "Install Command Line in Ardia → Settings → Plugins." },
  "ardia-cli": {
    title: "Ardia CLI Request Failed",
    description: "Make sure Ardia is running and Command Line can control it.",
  },
};

/**
 * YouTube Music pauses after a long idle period and asks whether you are still
 * listening. Clicking that prompt on the user's behalf is opt-in (the Keep
 * Playing preference), because answering it is the user's call.
 *
 * The renderer exists in the DOM from page load and is only made visible later,
 * so a hidden renderer must not be marked as handled: check that it is visible
 * before clicking, and unmark it if the click has no effect. Installed once per
 * page load, by every command that opts in.
 */
export const keepPlaying = `(function() {
  if (window.__ytmKeepPlayingV2) return "already";
  window.__ytmKeepPlayingV2 = true;

  function visible(el) {
    if (!el) return false;
    var rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function check() {
    // The installed watcher outlives the command that started it, so it reads
    // the preference flag each pass instead of deciding once at install time.
    if (!window.__ytmKeepPlayingWanted) return;
    var dialog = document.querySelector("ytmusic-you-there-renderer");
    if (!dialog || !visible(dialog)) {
      if (dialog) dialog.__ytmDismissedV2 = false;
      return;
    }
    if (dialog.__ytmDismissedV2) return;
    var button = dialog.querySelector("button") || dialog.querySelector("yt-button-renderer");
    if (!button || !visible(button)) return;
    dialog.__ytmDismissedV2 = true;
    button.click();
    // A click that did not close the dialog gets another attempt next pass.
    setTimeout(function() {
      if (visible(dialog)) dialog.__ytmDismissedV2 = false;
    }, 1500);
  }

  var pending = false;
  function schedule() {
    if (pending) return;
    pending = true;
    setTimeout(function() {
      pending = false;
      check();
    }, 0);
  }

  new MutationObserver(schedule).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "style", "aria-hidden", "hidden", "opened"]
  });
  setInterval(check, 1000);
  check();
  return "installed";
})();`;

/**
 * Escapes JavaScript so it can safely be inserted into AppleScript.
 */
function escapeJS(js: string): string {
  return js
    .replace(/\\/g, "\\\\") // escape backslashes
    .replace(/"/g, '\\"') // escape double quotes
    .replace(/\n/g, "\\n"); // escape newlines
}

/**
 * Generates the AppleScript command to run JavaScript in a browser tab.
 */
function runJS(browser: SupportedBrowsers | string, code: string): string {
  const escaped = escapeJS(code);
  return browser === "Safari" ? `do javascript "${escaped}"` : `execute javascript "${escaped}"`;
}

/**
 * Returns the URL-matching AppleScript condition based on user preferences.
 */
function getUrlCondition(preference: UrlPreference): string {
  switch (preference) {
    case "music":
      return 'URL contains "music.youtube.com"';
    case "youtube":
      return 'URL contains "youtube.com" and URL does not contain "music.youtube.com"';
    case "both":
      return '(URL contains "music.youtube.com" or (URL contains "youtube.com" and URL does not contain "music.youtube.com"))';
    default:
      return 'URL contains "music.youtube.com"';
  }
}

function appleScriptErrorMessage(error: unknown): string {
  return (error as { stderr?: string })?.stderr || (error as { message?: string })?.message || String(error);
}

function classifyAppleScriptError(error: unknown): TabError {
  const message = appleScriptErrorMessage(error);

  if (message.includes("Allow JavaScript from Apple Events")) return "js-events-disabled";
  if (
    message.includes("not allowed to send") ||
    message.includes("not allowed assistive") ||
    message.includes("privacy")
  ) {
    return "automation";
  }
  if (message.includes("can't get window") || message.includes("not running")) return "browser-unavailable";
  return "applescript-error";
}

/**
 * Handles AppleScript errors by extracting the error message and showing an appropriate toast.
 */
async function handleAppleScriptError(error: unknown, browserName: string): Promise<void> {
  switch (classifyAppleScriptError(error)) {
    case "js-events-disabled":
      await showToast({
        title: "Enable JavaScript from Apple Events",
        message: `Please enable "Allow JavaScript from Apple Events" in ${browserName}'s Develop menu.`,
        style: Toast.Style.Failure,
        primaryAction: {
          onAction: () => {
            open("https://www.raycast.com/danieldbird/youtube-music");
          },
          title: "🔗 How to enable JavaScript from Apple Events",
        },
      });
      return;

    case "automation":
      await showToast({
        title: "Automation Permission Needed",
        message: `macOS blocked the script from controlling ${browserName}. Check System Settings → Privacy & Security → Automation.`,
        style: Toast.Style.Failure,
      });
      return;

    case "browser-unavailable":
      await showToast({
        title: "Browser Not Available",
        message: `${browserName} doesn't appear to be running or doesn't support AppleScript.`,
        style: Toast.Style.Failure,
      });
      return;

    default:
      await showToast({
        title: "AppleScript Execution Failed",
        message: appleScriptErrorMessage(error).slice(0, 200),
        style: Toast.Style.Failure,
      });
  }
}

function withKeepPlaying(code: string, enabled: boolean): string {
  // Update the flag even when off: a previously installed watcher outlives its command.
  return `window.__ytmKeepPlayingWanted = ${enabled};\n${enabled ? keepPlaying : ""}\n${code}`;
}

function wrapGeckoScript(code: string, urlPreference: UrlPreference, keepPlayingEnabled: boolean): string {
  const inner = withKeepPlaying(code, keepPlayingEnabled);
  const guardCheck =
    urlPreference === "music"
      ? '!(window.location.hostname || "").includes("music.youtube.com")'
      : urlPreference === "youtube"
      ? '(window.location.hostname || "").includes("music.youtube.com")'
      : "false";

  return `if (${guardCheck}) { "no-matching-tab"; } else {\n${inner}\n}`;
}

function getTargetSiteInfo(urlPreference: UrlPreference, browserName: string) {
  switch (urlPreference) {
    case "youtube":
      return {
        title: "YouTube Not Open",
        message: `Please open a YouTube video tab in ${browserName}.`,
        actionTitle: "Open YouTube",
        url: "https://www.youtube.com",
      };
    case "both":
      return {
        title: "No YouTube Tab Found",
        message: `Please open a YouTube or YouTube Music tab in ${browserName}.`,
        actionTitle: "Open YouTube Music",
        url: "https://music.youtube.com",
      };
    case "music":
    default:
      return {
        title: "YouTube Music Not Open",
        message: `Please open music.youtube.com in ${browserName}.`,
        actionTitle: "Open YouTube Music",
        url: "https://music.youtube.com",
      };
  }
}

async function showNoMatchingTabToast(urlPreference: UrlPreference, browserName: string): Promise<void> {
  const info = getTargetSiteInfo(urlPreference, browserName);
  await showToast({
    title: info.title,
    message: info.message,
    style: Toast.Style.Failure,
    primaryAction: {
      title: info.actionTitle,
      onAction: () => {
        open(info.url);
      },
    },
  });
}

async function showCompanionExtensionToast(browserName: string, title = "Companion Extension Required"): Promise<void> {
  await showToast({
    title,
    message: `Make sure the YouTube Music add-on is installed and enabled in ${browserName}.`,
    style: Toast.Style.Failure,
    primaryAction: {
      title: "Install Browser Add-on",
      onAction: () => {
        open(AMO_ADDON_URL);
      },
    },
  });
}

type SocketOutcome =
  | { status: "ok"; result: string }
  | { status: "not-running" }
  | { status: "bridge-unavailable" }
  | { status: "error"; title: string; message: string };

function sendSocketCommand(script: string, urlPreference: UrlPreference, browserName: string): Promise<SocketOutcome> {
  return new Promise((resolve) => {
    const client = net.createConnection({ path: SOCKET_PATH }, () => {
      client.write(JSON.stringify({ code: script, urlPreference }) + "\n");
    });

    let data = "";
    let settled = false;

    const finish = (outcome: SocketOutcome) => {
      if (!settled) {
        settled = true;
        resolve(outcome);
      }
    };

    client.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });

    client.on("end", () => {
      try {
        const trimmed = data.trim();
        if (!trimmed) {
          finish({
            status: "error",
            title: "Bridge Communication Error",
            message: `Received an empty response from ${browserName}.`,
          });
          return;
        }
        const response = JSON.parse(trimmed) as { result?: string };
        if (typeof response.result !== "string" || response.result.length === 0) {
          finish({
            status: "error",
            title: "Bridge Communication Error",
            message: `Received an unexpected response from ${browserName}.`,
          });
          return;
        }
        finish({ status: "ok", result: response.result });
      } catch {
        finish({
          status: "error",
          title: "Bridge Communication Error",
          message: `Invalid response from ${browserName} bridge.`,
        });
      }
    });

    client.on("error", async (err) => {
      if (err.message.includes("ECONNREFUSED") || err.message.includes("ENOENT")) {
        try {
          if (fs.existsSync(SOCKET_PATH)) {
            fs.unlinkSync(SOCKET_PATH);
          }
        } catch {
          // Ignore unlink error
        }

        const running = await isAppRunning(browserName);
        finish(running ? { status: "bridge-unavailable" } : { status: "not-running" });
      } else {
        finish({
          status: "error",
          title: "Browser Bridge Error",
          message: err.message,
        });
      }
    });

    client.setTimeout(4000, () => {
      client.destroy();
      finish({
        status: "error",
        title: "Browser Bridge Timeout",
        message: `${browserName} did not respond within 4 seconds.`,
      });
    });
  });
}

async function runJSViaSocket(
  code: string,
  effectiveUrlPref: UrlPreference,
  keepPlayingEnabled: boolean,
  browserName: string,
  silent: boolean,
  onError?: (reason: TabError) => void
): Promise<string | undefined> {
  const script = wrapGeckoScript(code, effectiveUrlPref, keepPlayingEnabled);

  for (let attempt = 1; attempt <= 2; attempt++) {
    if (!fs.existsSync(SOCKET_PATH)) {
      const running = await isAppRunning(browserName);
      if (!running) {
        if (!silent) {
          await showToast({
            title: `${browserName} Not Running`,
            message: `Please open ${browserName} to control YouTube Music.`,
            style: Toast.Style.Failure,
          });
        }
        onError?.("browser-unavailable");
        return undefined;
      }

      ensureNativeMessagingHostRegistered();

      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }

      if (!silent) {
        await showCompanionExtensionToast(browserName);
      }
      onError?.("browser-unavailable");
      return undefined;
    }

    const outcome = await sendSocketCommand(script, effectiveUrlPref, browserName);

    if (outcome.status === "ok") {
      return outcome.result;
    }

    if (outcome.status === "not-running") {
      if (!silent) {
        await showToast({
          title: `${browserName} Not Running`,
          message: `Please open ${browserName} to control YouTube Music.`,
          style: Toast.Style.Failure,
        });
      }
      onError?.("browser-unavailable");
      return undefined;
    }

    if (outcome.status === "bridge-unavailable") {
      ensureNativeMessagingHostRegistered();
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      if (!silent) {
        await showCompanionExtensionToast(browserName, "Browser Bridge Not Responding");
      }
      onError?.("browser-unavailable");
      return undefined;
    }

    if (!silent) {
      await showToast({
        title: outcome.title,
        message: outcome.message,
        style: Toast.Style.Failure,
      });
    }
    onError?.("js-error");
    return undefined;
  }

  return undefined;
}

function isInactiveTabError(detail: string): boolean {
  const lower = detail.toLowerCase();
  return (
    lower.includes("missing host permission") ||
    lower.includes("discarded") ||
    lower.includes("invalid tab id") ||
    lower.includes("conduits") ||
    lower.includes("unexpected error") ||
    lower.includes("about:")
  );
}

/**
 * Executes JavaScript inside a matching YouTube or YouTube Music tab in the selected browser.
 */
export async function runJSInYouTubeMusicTab(
  code: string,
  options?: { silent?: boolean; musicOnly?: boolean; onError?: (reason: TabError) => void }
): Promise<string | undefined> {
  const preferences = getPreferenceValues<Preferences>();
  const { browser, urlPreference = "music", keepPlayingWatcher } = preferences;
  const { silent = false, musicOnly = false, onError } = options ?? {};

  // `browser` is required in the manifest, but the generated type is optional.
  if (!browser?.name) {
    if (!silent) {
      await showToast({
        title: "Browser Not Set",
        message: "Choose a browser in the extension preferences.",
        style: Toast.Style.Failure,
      });
    }
    onError?.("browser-unavailable");
    return undefined;
  }

  const effectiveUrlPref: UrlPreference = musicOnly ? "music" : urlPreference;
  const condition = musicOnly ? 'URL contains "music.youtube.com"' : getUrlCondition(urlPreference);
  const script = withKeepPlaying(code, !!keepPlayingWatcher);

  if (browser.bundleId === "com.ardia.browser") {
    try {
      const value = await runInArdia(script, effectiveUrlPref);
      if (value === undefined) {
        onError?.("no-tab");
        if (!silent) {
          await showToast({
            style: Toast.Style.Failure,
            title: "No matching tab in Ardia",
            message: "Open a tab matching the extension’s URL preference.",
          });
        }
      }
      return value;
    } catch (error) {
      const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "ardia-install" : "ardia-cli";
      onError?.(reason);
      const { title, description } = ardiaErrors[reason];
      if (!silent) await showFailureToast(error, { title, message: description });
      return undefined;
    }
  }

  let result: string | undefined;

  if (isGeckoBrowser(browser.name)) {
    result = await runJSViaSocket(code, effectiveUrlPref, !!keepPlayingWatcher, browser.name, silent, onError);
    if (!result) {
      return undefined;
    }
  } else {
    try {
      const safeBrowserName = browser.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      result = await runAppleScript(`
        if not (application "${safeBrowserName}" is running) then
          return "browser-not-running"
        end if
        tell application "${safeBrowserName}"
          repeat with w in (every window)
            repeat with t in (every tab whose ${condition}) of w
              tell t
                try
                  return ${runJS(browser.name, script)}
                on error errMsg
                  return "JS Error: " & errMsg
                end try
              end tell
            end repeat
          end repeat
        end tell
        return "no-matching-tab"
      `);
    } catch (error) {
      if (!silent) await handleAppleScriptError(error, browser.name);
      onError?.(classifyAppleScriptError(error));
      return undefined;
    }
  }

  if (result === "browser-not-running") {
    if (!silent) {
      await showToast({
        title: "Browser Not Available",
        message: `${browser.name} doesn't appear to be running.`,
        style: Toast.Style.Failure,
      });
    }
    onError?.("browser-unavailable");
    return undefined;
  }

  if (result.includes("Allow JavaScript from Apple Events")) {
    if (!silent) {
      await showToast({
        title: "Enable JavaScript from Apple Events",
        message: `Please enable "Allow JavaScript from Apple Events" in ${browser.name}'s Develop menu.`,
        style: Toast.Style.Failure,
        primaryAction: {
          onAction: () => {
            open("https://www.raycast.com/danieldbird/youtube-music");
          },
          title: "🔗 How to enable JavaScript from Apple Events",
        },
      });
    }
    onError?.("js-events-disabled");
    return undefined;
  }

  if (result === "tab-discarded") {
    if (!silent) {
      const info = getTargetSiteInfo(effectiveUrlPref, browser.name);
      await showToast({
        title: "YouTube Music Tab Inactive",
        message: `Your tab appears unloaded or sleeping. Please open or reload it in ${browser.name}.`,
        style: Toast.Style.Failure,
        primaryAction: {
          title: info.actionTitle,
          onAction: () => {
            open(info.url);
          },
        },
      });
    }
    onError?.("no-tab");
    return undefined;
  }

  if (result.includes("JS Error")) {
    const detail = result.replace(/^JS Error:\s*/i, "").trim();
    if (!silent) {
      const info = getTargetSiteInfo(effectiveUrlPref, browser.name);
      if (isInactiveTabError(detail)) {
        await showToast({
          title: "YouTube Music Tab Inactive",
          message: `Please open or reload your YouTube Music tab in ${browser.name}.`,
          style: Toast.Style.Failure,
          primaryAction: {
            title: info.actionTitle,
            onAction: () => {
              open(info.url);
            },
          },
        });
      } else {
        await showToast({
          title: "Could Not Control Playback",
          message: detail || `Make sure a YouTube Music tab is open and loaded in ${browser.name}.`,
          style: Toast.Style.Failure,
          primaryAction: {
            title: info.actionTitle,
            onAction: () => {
              open(info.url);
            },
          },
        });
      }
    }
    onError?.(isInactiveTabError(detail) ? "no-tab" : "js-error");
    return undefined;
  }

  if (result === "no-matching-tab") {
    if (!silent) {
      await showNoMatchingTabToast(effectiveUrlPref, browser.name);
    }
    onError?.("no-tab");
    return undefined;
  }

  return result;
}

/**
 * Opens a URL in the browser selected in the extension preferences. Unlike
 * `runJSInYouTubeMusicTab`, this is intentionally allowed to launch the browser.
 *
 * Returns false when the URL was not handed to a browser, so callers can skip
 * their success HUD instead of announcing a tab that never opened.
 */
export async function openInSelectedBrowser(url: string): Promise<boolean> {
  const { browser } = getPreferenceValues<Preferences>();
  if (!browser?.name) {
    await showToast({
      title: "Browser Not Set",
      message: "Choose a browser in the extension preferences.",
      style: Toast.Style.Failure,
    });
    return false;
  }

  if (browser.bundleId === "com.ardia.browser" || isGeckoBrowser(browser.name)) {
    try {
      await open(url, browser);
      return true;
    } catch (error) {
      await showFailureToast(error, { title: `Could Not Open URL in ${browser.name}` });
      return false;
    }
  }

  try {
    const safeBrowserName = browser.name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    await runAppleScript(`
      tell application "${safeBrowserName}"
        activate
        open location "${escapeJS(url)}"
      end tell
    `);
    return true;
  } catch (error) {
    await handleAppleScriptError(error, browser.name);
    return false;
  }
}
