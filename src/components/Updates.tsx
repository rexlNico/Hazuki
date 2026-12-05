import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { changelog, compareVersions, onUpdateAvailable, pendingUpdate, type ReleaseInfo } from "../api";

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
      <Changelog installed={version} />
    </section>
  );
}

/** Releases shown before "Show older". */
const RECENT = 5;

/** What changed in each release (its commits), newest first. */
function Changelog({ installed }: { installed: string }) {
  const [releases, setReleases] = useState<ReleaseInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(false);

  useEffect(() => {
    changelog()
      .then(setReleases)
      .catch((e) => setError(String(e)));
  }, []);

  if (error) return <p className="muted small changelog-note">Couldn't load the change history: {error}</p>;
  if (!releases) return <p className="muted small changelog-note">Loading what's new…</p>;
  if (releases.length === 0) return null;

  const shown = all ? releases : releases.slice(0, RECENT);
  return (
    <div className="changelog">
      <h3>What's new</h3>
      {shown.map((r) => {
        const cmp = installed ? compareVersions(r.version, installed) : -1;
        return (
          <section key={r.version} className={`changelog-release ${cmp > 0 ? "newer" : ""}`}>
            <div className="changelog-head">
              <strong>{r.version}</strong>
              {cmp === 0 && <span className="pill ok">Installed</span>}
              {cmp > 0 && <span className="pill new">New</span>}
              <span className="muted small">{r.date ? new Date(r.date).toLocaleDateString() : ""}</span>
            </div>
            {r.changes.length === 0 ? (
              <p className="muted small">No listed changes.</p>
            ) : (
              <ul>
                {r.changes.map((c, i) => (
                  <li key={i}>
                    {c.title}
                    {c.details.length > 0 && (
                      <ul>
                        {c.details.map((d, j) => (
                          <li key={j}>{d}</li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        );
      })}
      {releases.length > RECENT && (
        <button className="btn ghost small" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show older (${releases.length - RECENT})`}
        </button>
      )}
    </div>
  );
}
