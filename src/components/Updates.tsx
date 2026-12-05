import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { onUpdateAvailable, pendingUpdate } from "../api";

type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "none" }
  | { kind: "available"; update: Update }
  | { kind: "installing"; percent: number | null }
  | { kind: "error"; message: string };

/** Download, install (the installer closes Hazuki) and relaunch. */
async function install(update: Update, onProgress: (percent: number | null) => void) {
  let total = 0;
  let done = 0;
  await update.downloadAndInstall((event) => {
    if (event.event === "Started") total = event.data.contentLength ?? 0;
    if (event.event === "Progress") {
      done += event.data.chunkLength;
      onProgress(total ? Math.round((done / total) * 100) : null);
    }
  });
  await relaunch();
}

/**
 * Slim banner shown once the background check (at start, then every few
 * hours) has found an update.
 */
export function UpdateBanner({ recording }: { recording: boolean }) {
  const [state, setState] = useState<UpdateState>({ kind: "idle" });

  useEffect(() => {
    // The check itself runs in the app; fetch the installable update when it finds one.
    const load = () =>
      check()
        .then((u) => u && setState((s) => (s.kind === "installing" ? s : { kind: "available", update: u })))
        // Failures (offline, no releases yet) are not worth bothering the user about.
        .catch(() => {});
    pendingUpdate()
      .then((v) => {
        if (v) load();
      })
      .catch(() => {});
    const unlisten = onUpdateAvailable(load);
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  if (state.kind === "available") {
    return (
      <div className="update-banner">
        <span>Hazuki {state.update.version} is available.</span>
        <button
          className="btn"
          disabled={recording}
          title={recording ? "Wait until the game ends" : undefined}
          onClick={() =>
            install(state.update, (percent) => setState({ kind: "installing", percent })).catch((e) =>
              setState({ kind: "error", message: String(e) }),
            )
          }
        >
          {recording ? "Install after this game" : "Install and restart"}
        </button>
      </div>
    );
  }
  if (state.kind === "installing") {
    return (
      <div className="update-banner">
        Downloading update{state.percent != null ? ` (${state.percent}%)` : ""}…
      </div>
    );
  }
  if (state.kind === "error") {
    return <div className="update-banner error">Update failed: {state.message}</div>;
  }
  return null;
}

/** Settings section: current version and a manual check. */
export function UpdateSettings({ recording }: { recording: boolean }) {
  const [version, setVersion] = useState("");
  const [state, setState] = useState<UpdateState>({ kind: "idle" });

  useEffect(() => {
    getVersion().then(setVersion);
  }, []);

  const runCheck = async () => {
    setState({ kind: "checking" });
    try {
      const update = await check();
      setState(update ? { kind: "available", update } : { kind: "none" });
    } catch (e) {
      setState({ kind: "error", message: String(e) });
    }
  };

  return (
    <section className="card">
      <h2>Updates</h2>
      <div className="player-controls">
        <span className="muted">Version {version}</span>
        {state.kind === "available" ? (
          <button
            className="btn"
            disabled={recording}
            onClick={() =>
              install(state.update, (percent) => setState({ kind: "installing", percent })).catch((e) =>
                setState({ kind: "error", message: String(e) }),
              )
            }
          >
            {recording ? "Install after this game" : `Install ${state.update.version} and restart`}
          </button>
        ) : (
          <button className="btn ghost" onClick={runCheck} disabled={state.kind === "checking" || state.kind === "installing"}>
            {state.kind === "checking" ? "Checking…" : "Check for updates"}
          </button>
        )}
        {state.kind === "none" && <span className="muted small">You're up to date.</span>}
        {state.kind === "installing" && (
          <span className="muted small">Downloading{state.percent != null ? ` ${state.percent}%` : ""}…</span>
        )}
        {state.kind === "error" && <span className="error small">{state.message}</span>}
      </div>
      {state.kind === "available" && state.update.body && (
        <pre className="release-notes">{state.update.body}</pre>
      )}
    </section>
  );
}
