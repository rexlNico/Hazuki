import { useEffect, useRef, useState } from "react";
import { open, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { AppWindow, Check, Cloud, Download, HardDrive, Keyboard, ListFilter, Upload, Video, type LucideIcon } from "lucide-react";
import { UpdateSettings } from "./Updates";
import CloudSettings from "./CloudSettings";
import Troubleshooting from "./Troubleshooting";
import { DATES, GROUPS, METRIC_LABELS, PERIODS, RESULTS } from "../viewOptions";
import {
  audioInputDevices,
  formatBytes,
  MODES as GAME_MODES,
  POSITIONS,
  QUEUES,
  exportSettings,
  getSettings,
  readSettingsFile,
  onStorageChanged,
  saveSettings,
  storageUsage,
  TRACK_DEFAULTS,
  type AudioDevice,
  type CleanupRules,
  type Settings,
  type ViewDefaults,
  type StorageUsage,
} from "../api";

/** Wait this long after the last change before saving (typing, sliders). */
const AUTOSAVE_MS = 700;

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
  ["aram", "ARAM & ARAM Mayhem"],
  ["arena", "Arena"],
  ["coop", "Co-op vs AI"],
  ["practice", "Practice Tool"],
  ["custom", "Custom games"],
  ["other", "Rotating & other modes"],
];

/** Choices for "delete recordings after" (0 = keep). */
const CLEANUP_DAYS = [0, 1, 3, 7, 14, 30, 60, 90];

type Category = "recording" | "hotkeys" | "storage" | "cloud" | "views" | "app";

const CATEGORIES: { id: Category; label: string; icon: LucideIcon }[] = [
  { id: "recording", label: "Recording", icon: Video },
  { id: "hotkeys", label: "Hotkeys", icon: Keyboard },
  { id: "storage", label: "Storage", icon: HardDrive },
  { id: "cloud", label: "Cloud backup", icon: Cloud },
  { id: "views", label: "Default filters", icon: ListFilter },
  { id: "app", label: "App & updates", icon: AppWindow },
];
const CATEGORY_KEY = "hazuki.settings.category";

function loadCategory(): Category {
  try {
    const c = localStorage.getItem(CATEGORY_KEY);
    return CATEGORIES.some((x) => x.id === c) ? (c as Category) : "recording";
  } catch {
    return "recording";
  }
}

export default function SettingsPage({ recording }: { recording: boolean }) {
  const [category, setCategory] = useState<Category>(loadCategory);
  const chooseCategory = (c: Category) => {
    setCategory(c);
    try {
      localStorage.setItem(CATEGORY_KEY, c);
    } catch {
      /* not remembered */
    }
  };
  const [saved, setSaved] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [state, setState] = useState<{ busy: boolean; message?: string; error?: boolean }>({ busy: false });
  /** Settings as they were when the page opened, for "applies from the next game" notes. */
  const [initial, setInitial] = useState<Settings | null>(null);
  const latest = useRef<Settings | null>(null);
  const lastSent = useRef<string | null>(null);
  latest.current = draft;

  const refreshUsage = () => storageUsage().then(setUsage).catch(() => {});

  useEffect(() => {
    getSettings().then((s) => {
      setSaved(s);
      setDraft(s);
      setInitial(s);
    });
    refreshUsage();
    const unlisten = onStorageChanged(refreshUsage);
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  const save = async (next: Settings) => {
    const sent = JSON.stringify(next);
    lastSent.current = sent;
    setState({ busy: true });
    try {
      const s = await saveSettings(next);
      setSaved(s);
      // Take the stored version only if nothing changed while saving.
      if (latest.current && JSON.stringify(latest.current) === sent) setDraft(s);
      setState({ busy: false, message: "Saved" });
      refreshUsage();
    } catch (e) {
      setState({ busy: false, message: String(e), error: true });
    }
  };

  // Save automatically a moment after the last change.
  const draftJson = draft ? JSON.stringify(draft) : null;
  const savedJson = saved ? JSON.stringify(saved) : null;
  useEffect(() => {
    if (!draft || draftJson === savedJson || draftJson === lastSent.current) return;
    const timer = window.setTimeout(() => save(draft), AUTOSAVE_MS);
    return () => window.clearTimeout(timer);
  }, [draftJson, savedJson]); // eslint-disable-line react-hooks/exhaustive-deps

  // Leaving the page before the timer fired: save right away.
  const savedRef = useRef<string | null>(null);
  savedRef.current = savedJson;
  useEffect(
    () => () => {
      const d = latest.current;
      if (d && JSON.stringify(d) !== savedRef.current && JSON.stringify(d) !== lastSent.current) {
        saveSettings(d).catch(() => {});
      }
    },
    [],
  );

  if (!draft || !saved || !initial) return <main className="app" />;

  const videoChanged = JSON.stringify(draft.video) !== JSON.stringify(initial.video);

  // Functional update so quick successive edits don't overwrite each other.
  const update = (fn: (s: Settings) => Settings) => setDraft((d) => (d ? fn(d) : d));

  const pickFolder = async () => {
    const dir = await open({ directory: true, defaultPath: draft.recordingsDir, title: "Recordings folder" });
    if (typeof dir === "string") update((s) => ({ ...s, recordingsDir: dir }));
  };

  const cleanup: CleanupRules = draft.storage.cleanup ?? { days: {}, keepMarked: true };
  const setCleanup = (fn: (c: CleanupRules) => CleanupRules) =>
    update((s) => ({ ...s, storage: { ...s.storage, cleanup: fn(s.storage.cleanup ?? { days: {}, keepMarked: true }) } }));

  const resKey = `${draft.video.width}x${draft.video.height}`;
  const capBytes = draft.storage.maxRecordingsGb * 1024 ** 3;

  return (
    <main className="app settings">
      <div className="settings-head">
        <h1>Settings</h1>
        <div className="player-controls">
          <span className={`save-state small ${state.error ? "error" : "muted"}`} role="status">
            {state.busy ? (
              "Saving…"
            ) : state.error ? (
              <>Not saved: {state.message}</>
            ) : state.message ? (
              <>
                <Check size={13} /> {state.message}
              </>
            ) : (
              "Changes save automatically"
            )}
          </span>
          {state.error && (
            <button className="btn ghost small" onClick={() => setDraft(saved)}>
              Undo changes
            </button>
          )}
        </div>
      </div>

      <div className="settings-layout">
        <nav className="settings-nav" aria-label="Settings sections">
          {CATEGORIES.map((c) => (
            <button
              key={c.id}
              className={category === c.id ? "active" : ""}
              aria-current={category === c.id ? "page" : undefined}
              onClick={() => chooseCategory(c.id)}
            >
              <c.icon size={16} />
              {c.label}
            </button>
          ))}
        </nav>
        <div className="settings-body">
          {category === "recording" && (
            <>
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
              <div className="checks video-checks">
                <label>
                  <input
                    type="checkbox"
                    checked={draft.video.skipLoadingScreen}
                    onChange={(e) => update((s) => ({ ...s, video: { ...s.video, skipLoadingScreen: e.target.checked } }))}
                  />
                  Skip the loading screen (start recording when the game clock starts; saves space)
                </label>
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
                  Microphone
                </label>
                {draft.audio.recordMic && <MicPicker value={draft.audio.micDevice ?? "default"} onChange={(micDevice) => update((s) => ({ ...s, audio: { ...s.audio, micDevice } }))} />}
                <label>
                  <input
                    type="checkbox"
                    checked={draft.audio.recordDiscord}
                    onChange={(e) => update((s) => ({ ...s, audio: { ...s.audio, recordDiscord: e.target.checked } }))}
                  />
                  Discord
                </label>
              </div>
              <h3 className="subhead">Track names</h3>
              <p className="muted small">Shown in the player's audio menu and the clip editor. Leave empty for the default.</p>
              <div className="track-names">
                {(["all", "game", "mic", "discord"] as const).map((key) => (
                  <label key={key}>
                    <span className="muted small">{TRACK_DEFAULTS[key]}</span>
                    <input
                      className="input"
                      maxLength={40}
                      placeholder={TRACK_DEFAULTS[key]}
                      value={draft.audio.trackNames?.[key] ?? ""}
                      onChange={(e) =>
                        update((s) => ({
                          ...s,
                          audio: { ...s.audio, trackNames: { ...(s.audio.trackNames ?? {}), [key]: e.target.value } },
                        }))
                      }
                    />
                  </label>
                ))}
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
            </>
          )}
          {category === "hotkeys" && (
            <>
            <section className="card">
              <h2>Clip hotkey</h2>
              <p className="muted small">
                Press the hotkey during a game to keep the moment. The clip is cut from the recording when the game ends,
                so it costs no performance while playing.
              </p>
              <div className="form">
                <label htmlFor="hk-on">Enabled</label>
                <div className="checks">
                  <label>
                    <input
                      id="hk-on"
                      type="checkbox"
                      checked={draft.hotkey.enabled}
                      onChange={(e) => update((s) => ({ ...s, hotkey: { ...s.hotkey, enabled: e.target.checked } }))}
                    />
                    Use a hotkey (works while League is in focus)
                  </label>
                </div>

                <label>Hotkey</label>
                <HotkeyInput
                  value={draft.hotkey.shortcut}
                  disabled={!draft.hotkey.enabled}
                  onChange={(shortcut) => update((s) => ({ ...s, hotkey: { ...s.hotkey, shortcut } }))}
                />

                <label htmlFor="hk-len">Clip length</label>
                <div className="inline">
                  <input
                    id="hk-len"
                    type="range"
                    min={10}
                    max={120}
                    step={5}
                    value={draft.hotkey.seconds}
                    disabled={!draft.hotkey.enabled}
                    onChange={(e) =>
                      update((s) => ({ ...s, hotkey: { ...s.hotkey, seconds: Number(e.target.value) } }))
                    }
                  />
                  <span className="num">last {draft.hotkey.seconds}s</span>
                </div>

                <label htmlFor="mk-on">Marker hotkey</label>
                <div className="inline">
                  <label className="check-inline">
                    <input
                      id="mk-on"
                      type="checkbox"
                      checked={!!draft.hotkey.markerShortcut}
                      onChange={(e) =>
                        update((s) => ({ ...s, hotkey: { ...s.hotkey, markerShortcut: e.target.checked ? "Alt+F9" : "" } }))
                      }
                    />
                    On
                  </label>
                  {!!draft.hotkey.markerShortcut && (
                    <HotkeyInput
                      value={draft.hotkey.markerShortcut}
                      onChange={(markerShortcut) => update((s) => ({ ...s, hotkey: { ...s.hotkey, markerShortcut } }))}
                    />
                  )}
                </div>
                <span />
                <p className="muted small">Drops a marker at that moment, without making a clip. Add a note to it after the game.</p>

                <label htmlFor="hk-sound">Sound</label>
                <div className="checks">
                  <label>
                    <input
                      id="hk-sound"
                      type="checkbox"
                      checked={draft.hotkey.sound ?? true}
                      onChange={(e) => update((s) => ({ ...s, hotkey: { ...s.hotkey, sound: e.target.checked } }))}
                    />
                    Play a short sound when a hotkey saves a clip or marker
                  </label>
                </div>
                <span />
                <p className="muted small">
                  A rising chime for a clip, one note for a marker, and a low tone when nothing is being recorded. Useful
                  in fullscreen, where notifications don't show. The sound isn't in your recordings.
                </p>
              </div>
            </section>
            </>
          )}
          {category === "views" && (
            <>
            <DefaultFilters value={draft.viewDefaults ?? {}} onChange={(viewDefaults) => update((s) => ({ ...s, viewDefaults }))} />
            </>
          )}
          {category === "app" && (
            <>
            <section className="card">
              <h2>App</h2>
              <div className="checks">
                <label>
                  <input
                    type="checkbox"
                    checked={draft.launchAtStartup}
                    onChange={(e) => update((s) => ({ ...s, launchAtStartup: e.target.checked }))}
                  />
                  Launch with Windows (starts in the tray)
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={draft.notifications}
                    onChange={(e) => update((s) => ({ ...s, notifications: e.target.checked }))}
                  />
                  Show notifications (recording started, game saved, clip saved)
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={draft.warnings ?? true}
                    onChange={(e) => update((s) => ({ ...s, warnings: e.target.checked }))}
                  />
                  Warn me about problems (recording failed, low disk space, missing video), even with notifications off
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={draft.autoUpdateCheck}
                    onChange={(e) => update((s) => ({ ...s, autoUpdateCheck: e.target.checked }))}
                  />
                  Check for updates automatically (at start and every 6 hours)
                </label>
              </div>
              <p className="muted small">
                Closing the window keeps Hazuki running in the tray so games are still recorded. Use “Quit Hazuki” in the
                tray menu to exit.
              </p>
            </section>
            </>
          )}
          {category === "storage" && (
            <>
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
                        storage: { ...s.storage, maxRecordingsGb: Math.max(0, Number(e.target.value) || 0) },
                      }))
                    }
                  />
                  <span>GB</span>
                  <span className="muted small">0 = no limit</span>
                </div>

                <label htmlFor="shrink">Shrink old recordings</label>
                <div className="inline">
                  <label className="check-inline">
                    <input
                      id="shrink"
                      type="checkbox"
                      checked={(draft.storage.shrinkAfterDays ?? 0) > 0}
                      onChange={(e) =>
                        update((s) => ({ ...s, storage: { ...s.storage, shrinkAfterDays: e.target.checked ? 14 : 0 } }))
                      }
                    />
                    after
                  </label>
                  <input
                    className="input num"
                    type="number"
                    min={1}
                    max={3650}
                    disabled={(draft.storage.shrinkAfterDays ?? 0) === 0}
                    value={draft.storage.shrinkAfterDays || 14}
                    onChange={(e) =>
                      update((s) => ({
                        ...s,
                        storage: { ...s.storage, shrinkAfterDays: Math.min(3650, Math.max(1, Math.round(Number(e.target.value) || 1))) },
                      }))
                    }
                  />
                  <span>days</span>
                </div>
                <span />
                <p className="muted small">
                  Re-encodes older recordings to 720p and 30 fps (usually a quarter of the size or less) so you can keep more
                  of them before the limit deletes any. Runs in the background, never during a game. Favourites are left
                  alone.
                </p>

                <label className="form-top-label">Delete recordings</label>
                <div className="cleanup-rules">
                  {MODES.map(([key, name]) => {
                    const days = cleanup.days[key] ?? 0;
                    const options = CLEANUP_DAYS.includes(days) ? CLEANUP_DAYS : [...CLEANUP_DAYS, days].sort((a, b) => a - b);
                    return (
                      <div key={key} className="cleanup-rule">
                        <span>{name}</span>
                        <select
                          className={`input ${days > 0 ? "" : "muted"}`}
                          value={days}
                          onChange={(e) => setCleanup((c) => ({ ...c, days: { ...c.days, [key]: Number(e.target.value) } }))}
                        >
                          {options.map((d) => (
                            <option key={d} value={d}>
                              {d === 0 ? "Keep" : `after ${d} day${d === 1 ? "" : "s"}`}
                            </option>
                          ))}
                        </select>
                      </div>
                    );
                  })}
                  <label className="check-inline small">
                    <input
                      type="checkbox"
                      checked={cleanup.keepMarked}
                      onChange={(e) => setCleanup((c) => ({ ...c, keepMarked: e.target.checked }))}
                    />
                    Keep games with clips, markers or notes
                  </label>
                </div>
                <span />
                <p className="muted small">
                  Deletes only the video. The game's stats and clips stay, and favourites and recordings you downloaded
                  in the last 7 days are never deleted. Checked every hour and after each game.
                </p>
              </div>

              {draft.recordingsDir !== initial.recordingsDir && (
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
            </>
          )}
          {category === "cloud" && (
            <>
            <CloudSettings draft={draft} update={update} />
            </>
          )}
          {category === "app" && (
            <>
            <BackupSettings
              current={draft}
              onImport={(s) => {
                update(() => s);
              }}
            />

            <UpdateSettings recording={recording} />

            <Troubleshooting />
            </>
          )}
        </div>
      </div>
    </main>
  );
}

/** Export the settings to a file, or load them from one (new PC, reinstall). */
function BackupSettings({ current, onImport }: { current: Settings; onImport: (s: Settings) => void }) {
  const [message, setMessage] = useState<{ text: string; error?: boolean } | null>(null);

  const doExport = async () => {
    setMessage(null);
    try {
      const date = new Date().toISOString().slice(0, 10);
      const path = await saveDialog({
        title: "Export Hazuki settings",
        defaultPath: `Hazuki settings ${date}.json`,
        filters: [{ name: "Hazuki settings", extensions: ["json"] }],
      });
      if (!path) return;
      await exportSettings(path);
      setMessage({ text: `Exported to ${path}` });
    } catch (e) {
      setMessage({ text: String(e), error: true });
    }
  };

  const doImport = async () => {
    setMessage(null);
    try {
      const path = await open({ title: "Import Hazuki settings", filters: [{ name: "Hazuki settings", extensions: ["json"] }] });
      if (typeof path !== "string") return;
      const imported = await readSettingsFile(path);
      if (!confirm("Replace your current settings with the ones from this file?")) return;
      let next = imported;
      if (imported.recordingsDir !== current.recordingsDir) {
        const useTheirs = confirm(
          `The file uses a different recordings folder:
${imported.recordingsDir}

OK = use that folder, Cancel = keep ${current.recordingsDir}`,
        );
        if (!useTheirs) next = { ...imported, recordingsDir: current.recordingsDir };
      }
      onImport(next);
      setMessage({
        text: "Settings imported. If you use cloud storage, enter its password or secret key again under Cloud.",
      });
    } catch (e) {
      setMessage({ text: String(e), error: true });
    }
  };

  return (
    <section className="card">
      <h2>Backup</h2>
      <p className="muted small">
        Save all settings (recording, hotkeys, storage, cloud, views) to a file, for example before reinstalling or to set up
        another PC. Cloud passwords and keys are not included.
      </p>
      <div className="player-controls">
        <button className="btn ghost" onClick={doExport}>
          <Download size={15} /> Export settings
        </button>
        <button className="btn ghost" onClick={doImport}>
          <Upload size={15} /> Import settings
        </button>
      </div>
      {message && <p className={`small ${message.error ? "error" : "ok-text"}`}>{message.text}</p>}
    </section>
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

const MODIFIERS: Record<string, string> = {
  Control: "Ctrl",
  Shift: "Shift",
  Alt: "Alt",
  Meta: "Super",
};

/** `KeyC` → `C`, `Digit1` → `1`, for display only. */
const prettyKey = (part: string) => part.replace(/^Key/, "").replace(/^Digit/, "");
const prettyShortcut = (s: string) => s.split("+").map(prettyKey).join(" + ");

/** Click, then press a key combination (with at least one modifier, or an F-key). */
function HotkeyInput(props: { value: string; disabled?: boolean; onChange: (v: string) => void }) {
  const [listening, setListening] = useState(false);
  const [hint, setHint] = useState<string | null>(null);

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.preventDefault();
    if (e.key === "Escape") {
      setListening(false);
      return;
    }
    if (e.key in MODIFIERS) return; // wait for the actual key
    const mods = [e.ctrlKey && "Ctrl", e.shiftKey && "Shift", e.altKey && "Alt", e.metaKey && "Super"].filter(
      Boolean,
    ) as string[];
    const isFKey = /^F\d{1,2}$/.test(e.code);
    if (mods.length === 0 && !isFKey) {
      setHint("Use a modifier (Ctrl/Alt/Shift) or an F-key, so it doesn't fire while typing in game.");
      return;
    }
    props.onChange([...mods, e.code].join("+"));
    setHint(null);
    setListening(false);
  };

  return (
    <div className="inline">
      <button
        className={`btn ghost hotkey ${listening ? "listening" : ""}`}
        disabled={props.disabled}
        onClick={() => setListening(true)}
        onKeyDown={listening ? onKeyDown : undefined}
        onBlur={() => setListening(false)}
      >
        {listening ? "Press a key combination…" : prettyShortcut(props.value)}
      </button>
      {hint && <span className="muted small">{hint}</span>}
    </div>
  );
}

/** Choose which microphone gets recorded. */
function MicPicker({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const [devices, setDevices] = useState<AudioDevice[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => {
    setError(null);
    audioInputDevices()
      .then(setDevices)
      .catch((e) => setError(String(e)));
  };
  useEffect(load, []);

  const current = devices?.find((d) => d.isDefault);
  const missing = devices != null && value !== "default" && !devices.some((d) => d.id === value);
  return (
    <div className="mic-picker">
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label="Microphone device">
        <option value="default">Windows default{current ? ` (${current.name})` : ""}</option>
        {missing && <option value={value}>Saved microphone (not connected)</option>}
        {devices?.map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
          </option>
        ))}
      </select>
      <button className="btn ghost small" onClick={load} title="Look for microphones again">
        Refresh
      </button>
      {missing && <span className="muted small">Not connected right now, so the default device is recorded instead.</span>}
      {error && <span className="error small">Couldn't list microphones: {error}</span>}
    </div>
  );
}

/** Queues by name, without repeats (several co-op queues share one name). */
const QUEUE_OPTIONS = Object.entries(QUEUES).filter(
  ([id, name], i, all) => all.findIndex(([, n]) => n === name) === i && id !== "",
);

/** Filters the Library and Stats tabs open with. */
function DefaultFilters({ value, onChange }: { value: ViewDefaults; onChange: (v: ViewDefaults) => void }) {
  const lib = value.library ?? {};
  const stats = value.stats ?? {};
  // "all" (or unchecked) removes the default.
  const setLib = (key: keyof NonNullable<ViewDefaults["library"]>, v: string | boolean) => {
    const next = { ...lib, [key]: v };
    if (v === "all" || v === false) delete next[key];
    onChange({ ...value, library: next });
  };
  const setStats = (key: keyof NonNullable<ViewDefaults["stats"]>, v: string) => {
    const next = { ...stats, [key]: v };
    if (v === "all" || (key === "group" && v === "champion") || (key === "metric" && v === "kda")) delete next[key];
    onChange({ ...value, stats: next });
  };

  const queueSelect = (current: string | undefined, set: (v: string) => void, id: string) => (
    <select id={id} value={current ?? "all"} onChange={(e) => set(e.target.value)}>
      <option value="all">All queues</option>
      {QUEUE_OPTIONS.map(([qid, name]) => (
        <option key={qid} value={qid}>
          {name}
        </option>
      ))}
    </select>
  );

  return (
    <section className="card">
      <h2>Default filters</h2>
      <p className="muted small">What the Library and Stats tabs show when you open them. You can still change the filters there.</p>

      <h3 className="subhead">Library</h3>
      <div className="form">
        <label htmlFor="lib-queue">Queue</label>
        {queueSelect(lib.queue, (v) => setLib("queue", v), "lib-queue")}

        <label htmlFor="lib-role">Role</label>
        <select id="lib-role" value={lib.role ?? "all"} onChange={(e) => setLib("role", e.target.value)}>
          <option value="all">All roles</option>
          {Object.entries(POSITIONS).map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>

        <label htmlFor="lib-result">Result</label>
        <select id="lib-result" value={lib.result ?? "all"} onChange={(e) => setLib("result", e.target.value)}>
          {RESULTS.map((r) => (
            <option key={r.value} value={r.value}>
              {r.label}
            </option>
          ))}
        </select>

        <label htmlFor="lib-date">Time</label>
        <select id="lib-date" value={lib.date ?? "all"} onChange={(e) => setLib("date", e.target.value)}>
          {DATES.map((d) => (
            <option key={d.value} value={d.value}>
              {d.label}
            </option>
          ))}
        </select>

        <span />
        <label className="check-inline">
          <input type="checkbox" checked={!!lib.favoritesOnly} onChange={(e) => setLib("favoritesOnly", e.target.checked)} />
          Only favourites
        </label>
      </div>

      <h3 className="subhead">Stats</h3>
      <div className="form">
        <label htmlFor="stats-period">Time range</label>
        <select id="stats-period" value={stats.period ?? "all"} onChange={(e) => setStats("period", e.target.value)}>
          {PERIODS.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </select>

        <label htmlFor="stats-mode">Game mode</label>
        <select id="stats-mode" value={stats.mode ?? "all"} onChange={(e) => setStats("mode", e.target.value)}>
          <option value="all">All modes</option>
          {Object.entries(GAME_MODES).map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>

        <label htmlFor="stats-queue">Queue</label>
        {queueSelect(stats.queue, (v) => setStats("queue", v), "stats-queue")}

        <label htmlFor="stats-role">Role</label>
        <select id="stats-role" value={stats.role ?? "all"} onChange={(e) => setStats("role", e.target.value)}>
          <option value="all">All roles</option>
          {Object.entries(POSITIONS).map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>

        <label htmlFor="stats-group">Breakdown by</label>
        <select id="stats-group" value={stats.group ?? "champion"} onChange={(e) => setStats("group", e.target.value)}>
          {GROUPS.map((g) => (
            <option key={g.value} value={g.value}>
              {g.label}
            </option>
          ))}
        </select>

        <label htmlFor="stats-metric">Per-game chart</label>
        <select id="stats-metric" value={stats.metric ?? "kda"} onChange={(e) => setStats("metric", e.target.value)}>
          {Object.entries(METRIC_LABELS).map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </div>
    </section>
  );
}
