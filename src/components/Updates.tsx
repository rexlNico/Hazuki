import { useEffect, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { getVersion } from "@tauri-apps/api/app";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import {
  changelog,
  compareVersions,
  onUpdateAvailable,
  pendingUpdate,
  releaseNotes,
  type ReleaseInfo,
  type ReleaseNotes,
} from "../api";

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
 * hours) has found an update. Installing goes through the notes dialog.
 */
export function UpdateBanner({ recording }: { recording: boolean }) {
  const [update, setUpdate] = useState<Update | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    // The check itself runs in the app; fetch the installable update when it finds one.
    const load = () =>
      check()
        .then((u) => u && setUpdate(u))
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

  if (!update) return null;
  return (
    <>
      <div className="update-banner">
        <span>Hazuki {update.version} is available.</span>
        <button className="btn" onClick={() => setOpen(true)}>
          See what's new
        </button>
      </div>
      {open && <UpdateDialog update={update} recording={recording} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Settings section: current version and a manual check. */
export function UpdateSettings({ recording }: { recording: boolean }) {
  const [version, setVersion] = useState("");
  const [state, setState] = useState<UpdateState>({ kind: "idle" });
  const [open, setOpen] = useState(false);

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
          <button className="btn" onClick={() => setOpen(true)}>
            See what's new in {state.update.version}
          </button>
        ) : (
          <button className="btn ghost" onClick={runCheck} disabled={state.kind === "checking"}>
            {state.kind === "checking" ? "Checking…" : "Check for updates"}
          </button>
        )}
        {state.kind === "none" && <span className="muted small">You're up to date.</span>}
        {state.kind === "error" && <span className="error small">{state.message}</span>}
      </div>
      {state.kind === "available" && open && (
        <UpdateDialog update={state.update} recording={recording} onClose={() => setOpen(false)} />
      )}
      <Changelog installed={version} />
    </section>
  );
}

/**
 * The release notes of every version between the installed one and the
 * update, with the install button at the bottom.
 */
function UpdateDialog({ update, recording, onClose }: { update: Update; recording: boolean; onClose: () => void }) {
  const [installed, setInstalled] = useState("");
  const [notes, setNotes] = useState<ReleaseNotes[] | null>(null);
  const [installing, setInstalling] = useState<{ percent: number | null } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getVersion().then(setInstalled);
    releaseNotes()
      .then(setNotes)
      .catch(() => setNotes([]));
  }, []);

  // Close with Escape (not while installing).
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && !installing && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [installing, onClose]);

  const between =
    notes && installed
      ? notes.filter((n) => compareVersions(n.version, installed) > 0 && compareVersions(n.version, update.version) <= 0)
      : [];
  // Notes couldn't be loaded from GitHub: use the ones shipped with the update.
  const fallback = notes != null && between.length === 0 ? update.body?.trim() : undefined;

  const start = () => {
    setError(null);
    setInstalling({ percent: null });
    install(update, (percent) => setInstalling({ percent })).catch((e) => {
      setInstalling(null);
      setError(String(e));
    });
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !installing && onClose()}>
      <div className="modal update-dialog" role="dialog" aria-modal="true" aria-labelledby="update-title">
        <div className="modal-head">
          <div>
            <h2 id="update-title">What's new in Hazuki {update.version}</h2>
            {installed && <p className="muted small">You have {installed}</p>}
          </div>
          {!installing && (
            <button className="icon-btn" title="Close" onClick={onClose}>
              <X size={16} />
            </button>
          )}
        </div>
        <div className="modal-body release-notes-list">
          {notes == null ? (
            <p className="muted small">Loading the release notes…</p>
          ) : between.length > 0 ? (
            between.map((n) => (
              <section key={n.version} className="release-note">
                <div className="release-note-head">
                  <strong>{n.version}</strong>
                  {n.date && <span className="muted small">{new Date(n.date).toLocaleDateString()}</span>}
                </div>
                <Markdown text={n.notes} />
              </section>
            ))
          ) : fallback ? (
            <Markdown text={fallback} />
          ) : (
            <p className="muted small">No release notes for this version.</p>
          )}
        </div>
        <div className="modal-foot">
          {installing ? (
            <div className="install-progress">
              <span className="small">
                Downloading{installing.percent != null ? ` ${installing.percent}%` : ""}… Hazuki restarts when it's done.
              </span>
              <span className="progress">
                <span style={{ width: `${installing.percent ?? 5}%` }} />
              </span>
            </div>
          ) : (
            <>
              {error && <span className="error small">Update failed: {error}</span>}
              <button className="btn ghost" onClick={onClose}>
                Later
              </button>
              <button
                className="btn"
                disabled={recording}
                title={recording ? "Wait until the game ends" : undefined}
                onClick={start}
              >
                {recording ? "Install after this game" : "Install and restart"}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** Just enough Markdown for release notes: headings, bullet lists, **bold**. */
function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  let list: string[] = [];
  const flush = () => {
    if (list.length) {
      blocks.push(
        <ul key={blocks.length}>
          {list.map((l, i) => (
            <li key={i}>{inline(l)}</li>
          ))}
        </ul>,
      );
      list = [];
    }
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^[-*] /.test(line)) {
      list.push(line.slice(2));
      continue;
    }
    flush();
    if (!line) continue;
    const heading = line.match(/^#{1,6} (.*)$/);
    blocks.push(heading ? <h4 key={blocks.length}>{inline(heading[1])}</h4> : <p key={blocks.length}>{inline(line)}</p>);
  }
  flush();
  return <div className="markdown">{blocks}</div>;
}

function inline(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    part.startsWith("**") && part.endsWith("**") && part.length > 4 ? <strong key={i}>{part.slice(2, -2)}</strong> : part,
  );
}

/** Releases shown before "Show older": just the latest one. */
const RECENT = 1;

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
