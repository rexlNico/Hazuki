import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  formatBytes,
  getSettings,
  onStorageChanged,
  saveSettings,
  storageUsage,
  type Settings,
  type StorageUsage,
} from "../api";

const RESOLUTIONS: [number, number][] = [
  [1280, 720],
  [1600, 900],
  [1920, 1080],
  [2560, 1440],
  [3840, 2160],
];

const MODES: [keyof Settings["modes"], string][] = [
  ["ranked", "Ranked (Solo/Duo, Flex)"],
  ["normal", "Normals (Draft, Blind, Quickplay, Swiftplay)"],
  ["aram", "ARAM"],
  ["arena", "Arena"],
  ["coop", "Co-op vs AI"],
  ["practice", "Practice Tool"],
  ["custom", "Custom games"],
  ["other", "Rotating & other modes"],
];

export default function SettingsPage() {
  const [saved, setSaved] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [state, setState] = useState<{ busy: boolean; message?: string; error?: boolean }>({ busy: false });

  const refreshUsage = () => storageUsage().then(setUsage).catch(() => {});

  useEffect(() => {
    getSettings().then((s) => {
      setSaved(s);
      setDraft(s);
    });
    refreshUsage();
    const unlisten = onStorageChanged(refreshUsage);
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  if (!draft || !saved) return <main className="app" />;

  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  const videoChanged = JSON.stringify(draft.video) !== JSON.stringify(saved.video);

  // Functional update so quick successive edits don't overwrite each other.
  const update = (fn: (s: Settings) => Settings) => setDraft((d) => (d ? fn(d) : d));

  const pickFolder = async () => {
    const dir = await open({ directory: true, defaultPath: draft.recordingsDir, title: "Recordings folder" });
    if (typeof dir === "string") update((s) => ({ ...s, recordingsDir: dir }));
  };

  const save = async () => {
    setState({ busy: true });
    try {
      const s = await saveSettings(draft);
      setSaved(s);
      setDraft(s);
      setState({ busy: false, message: "Settings saved" });
      refreshUsage();
    } catch (e) {
      setState({ busy: false, message: String(e), error: true });
    }
  };

  const resKey = `${draft.video.width}x${draft.video.height}`;
  const capBytes = draft.storage.maxRecordingsGb * 1024 ** 3;

  return (
    <main className="app settings">
      <div className="settings-head">
        <h1>Settings</h1>
        <div className="player-controls">
          {state.message && !state.busy && (
            <span className={state.error ? "error small" : "muted small"}>{state.message}</span>
          )}
          <button className="btn ghost" onClick={() => setDraft(saved)} disabled={!dirty || state.busy}>
            Discard
          </button>
          <button className="btn" onClick={save} disabled={!dirty || state.busy}>
            {state.busy ? "Saving…" : "Save"}
          </button>
        </div>
      </div>

      <section className="card">
        <h2>Video</h2>
        <div className="form">
          <label htmlFor="res">Resolution</label>
          <select
            id="res"
            value={resKey}
            onChange={(e) => {
              const [width, height] = e.target.value.split("x").map(Number);
              update((s) => ({ ...s, video: { ...s.video, width, height } }));
            }}
          >
            {!RESOLUTIONS.some(([w, h]) => `${w}x${h}` === resKey) && <option value={resKey}>{resKey}</option>}
            {RESOLUTIONS.map(([w, h]) => (
              <option key={w} value={`${w}x${h}`}>
                {w} × {h}
              </option>
            ))}
          </select>

          <label htmlFor="fps">Frame rate</label>
          <select
            id="fps"
            value={draft.video.fps}
            onChange={(e) => update((s) => ({ ...s, video: { ...s.video, fps: Number(e.target.value) } }))}
          >
            {[30, 60, 120].map((f) => (
              <option key={f} value={f}>
                {f} fps
              </option>
            ))}
          </select>

          <label htmlFor="bitrate">Quality</label>
          <div className="inline">
            <input
              id="bitrate"
              type="range"
              min={2000}
              max={50000}
              step={1000}
              value={draft.video.bitrateKbps}
              onChange={(e) =>
                update((s) => ({ ...s, video: { ...s.video, bitrateKbps: Number(e.target.value) } }))
              }
            />
            <span className="num">{(draft.video.bitrateKbps / 1000).toFixed(0)} Mbps</span>
            <span className="muted small">≈ {formatBytes((draft.video.bitrateKbps * 1000 * 60 * 30) / 8)} per 30 min</span>
          </div>
        </div>
        {videoChanged && <p className="muted small">Video changes apply from the next game.</p>}
      </section>

      <section className="card">
        <h2>Audio</h2>
        <p className="muted small">
          Game sound is always recorded. Each source is saved on its own track, so you can drop voices when exporting.
        </p>
        <div className="checks">
          <label>
            <input
              type="checkbox"
              checked={draft.audio.recordMic}
              onChange={(e) => update((s) => ({ ...s, audio: { ...s.audio, recordMic: e.target.checked } }))}
            />
            Microphone (default device)
          </label>
          <label>
            <input
              type="checkbox"
              checked={draft.audio.recordDiscord}
              onChange={(e) => update((s) => ({ ...s, audio: { ...s.audio, recordDiscord: e.target.checked } }))}
            />
            Discord
          </label>
        </div>
      </section>

      <section className="card">
        <h2>Game modes to record</h2>
        <div className="checks grid">
          {MODES.map(([key, label]) => (
            <label key={key}>
              <input
                type="checkbox"
                checked={draft.modes[key]}
                onChange={(e) => update((s) => ({ ...s, modes: { ...s.modes, [key]: e.target.checked } }))}
              />
              {label}
            </label>
          ))}
        </div>
      </section>

      <section className="card">
        <h2>Clips</h2>
        <div className="checks">
          <label>
            <input
              type="checkbox"
              checked={draft.autoClips}
              onChange={(e) => update((s) => ({ ...s, autoClips: e.target.checked }))}
            />
            Automatically cut highlight clips after each game
          </label>
        </div>
      </section>

      <section className="card">
        <h2>Storage</h2>
        <div className="form">
          <label>Recordings folder</label>
          <div className="inline">
            <code className="path" title={draft.recordingsDir}>
              {draft.recordingsDir}
            </code>
            <button className="btn ghost" onClick={pickFolder}>
              Change…
            </button>
          </div>

          <label htmlFor="cap">Keep recordings up to</label>
          <div className="inline">
            <input
              id="cap"
              className="input num"
              type="number"
              min={0}
              step={10}
              value={draft.storage.maxRecordingsGb}
              onChange={(e) =>
                update((s) => ({
                  ...s,
                  storage: { maxRecordingsGb: Math.max(0, Number(e.target.value) || 0) },
                }))
              }
            />
            <span>GB</span>
            <span className="muted small">0 = no limit</span>
          </div>
        </div>

        {draft.recordingsDir !== saved.recordingsDir && (
          <p className="muted small">
            New games will be saved in the new folder. Existing games stay where they are and won't show in the
            library until you move them there.
          </p>
        )}

        {usage && (
          <div className="usage">
            <UsageBar usage={usage} capBytes={draft.storage.maxRecordingsGb > 0 ? capBytes : null} />
            <dl className="stats">
              <div>
                <dt>Full recordings</dt>
                <dd>
                  {formatBytes(usage.recordingsBytes)} · {usage.recordingCount} of {usage.gameCount} games
                </dd>
              </div>
              <div>
                <dt>Clips (never auto-deleted)</dt>
                <dd>{formatBytes(usage.clipsBytes)}</dd>
              </div>
              {usage.freeBytes != null && (
                <div>
                  <dt>Free space on drive</dt>
                  <dd>{formatBytes(usage.freeBytes)}</dd>
                </div>
              )}
            </dl>
          </div>
        )}
        <p className="muted small">
          When full recordings exceed the limit, the oldest are deleted first. Favourited games (★), clips and
          game stats are always kept.
        </p>
      </section>
    </main>
  );
}

function UsageBar({ usage, capBytes }: { usage: StorageUsage; capBytes: number | null }) {
  if (capBytes == null) return null;
  const pct = Math.min(100, (usage.recordingsBytes / capBytes) * 100);
  return (
    <div className="usage-bar" title={`${pct.toFixed(0)}% of limit used`}>
      <span style={{ width: `${pct}%` }} className={pct > 90 ? "full" : ""} />
    </div>
  );
}
