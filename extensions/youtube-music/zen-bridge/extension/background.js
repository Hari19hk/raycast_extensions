let port = null;

function getQueryUrls(urlPreference) {
  switch (urlPreference) {
    case "music":
      return ["*://music.youtube.com/*"];
    case "youtube":
      return ["*://www.youtube.com/*", "*://youtube.com/*"];
    case "both":
    default:
      return ["*://music.youtube.com/*", "*://www.youtube.com/*", "*://youtube.com/*"];
  }
}

function sortCandidateTabs(tabs) {
  return [...tabs].sort((a, b) => {
    const aMusic = a.url && a.url.includes("music.youtube.com") ? 1 : 0;
    const bMusic = b.url && b.url.includes("music.youtube.com") ? 1 : 0;
    if (aMusic !== bMusic) return bMusic - aMusic;

    const aAudible = a.audible ? 1 : 0;
    const bAudible = b.audible ? 1 : 0;
    if (aAudible !== bAudible) return bAudible - aAudible;

    const aActive = a.active ? 1 : 0;
    const bActive = b.active ? 1 : 0;
    return bActive - aActive;
  });
}

function connectNativeHost() {
  try {
    port = browser.runtime.connectNative("com.raycast.youtube_music");

    port.onMessage.addListener(async (message) => {
      const { code, urlPreference } = message;

      try {
        const tabs = await browser.tabs.query({
          url: getQueryUrls(urlPreference),
        });

        if (!tabs || tabs.length === 0) {
          port.postMessage({ result: "no-matching-tab" });
          return;
        }

        // Skip discarded/unloaded tabs since executeScript cannot run on them
        const activeTabs = tabs.filter((t) => !t.discarded);
        if (activeTabs.length === 0) {
          port.postMessage({ result: "tab-discarded" });
          return;
        }

        const candidates = sortCandidateTabs(activeTabs);
        let lastError = null;

        for (const tab of candidates) {
          try {
            const results = await browser.tabs.executeScript(tab.id, {
              code: code,
            });
            const result = results && results.length > 0 && results[0] !== undefined ? String(results[0]) : "ok";
            port.postMessage({ result: result });
            return;
          } catch (tabErr) {
            lastError = tabErr;
          }
        }

        port.postMessage({
          result: "JS Error: " + (lastError && lastError.message ? lastError.message : String(lastError)),
        });
      } catch (err) {
        port.postMessage({ result: "JS Error: " + (err && err.message ? err.message : String(err)) });
      }
    });

    port.onDisconnect.addListener((p) => {
      console.warn("Disconnected from native host:", p ? p.error : "closed");
      port = null;
      // Try reconnecting after 3 seconds if Zen is still running
      setTimeout(connectNativeHost, 3000);
    });

    console.log("Connected to Raycast YouTube Music native host");
  } catch (err) {
    console.error("Failed to connect to native host:", err);
    setTimeout(connectNativeHost, 5000);
  }
}

connectNativeHost();
