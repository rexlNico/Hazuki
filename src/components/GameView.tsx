import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Copy, ExternalLink, FolderOpen, LoaderCircle, Scissors, Send, Trash2 } from "lucide-react";
import { ChampionIcon, ClipKindIcon, ItemIcon, MomentIcon } from "./Icons";
import BuildOrder from "./BuildOrder";
import CloudButton from "./CloudButton";
import { uploadOf, useCloudEnabled, useUploads } from "../uploads";
import {
  clipSrc,
  copyClip,
  deleteClip,
  DISCORD_LIMITS,
  deleteCloud,
  deleteGame,
  deleteRecording,
  exportClip,
  formatTime,
  generateClips,
  getGame,
  onClipsReady,
  openClip,
  queueName,
  revealClip,
  setFavorite,
  shareClip,
  uploadClip,
  uploadRecording,
  videoSrc,
  type AudioChoice,
  type Clip,
  type GameDetail,
  type Highlight,
  type Json,
  type Moment,
} from "../api";

const KIND_LABEL: Record<Moment["kind"], string> = {
  kill: "Kill",
  multikill: "Multikill",
  death: "Death",
  assist: "Assist",
  objective: "Objective",
};

interface Range {
  start: number;
  end: number;
}

export default function GameView({ id, onBack }: { id: string; onBack: () => void }) {
  const [detail, setDetail] = useState<GameDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => {
    getGame(id).then(setDetail).catch((e) => setError(String(e)));
  }, [id]);

  useEffect(() => {
    reload();
    const unlisten = onClipsReady((gameId) => gameId === id && reload());
    return () => {
      unlisten.then((fn) => fn());
    };
  }, [id, reload]);

  return (
    <main className="app">
      <header className="app-header">
        <button className="btn ghost" onClick={onBack}>
          ← Library
        </button>
        {detail && <GameTitle detail={detail} />}
        {detail && <GameActions detail={detail} reload={reload} onDeleted={onBack} />}
      </header>
      {error && <p className="error">Could not load game: {error}</p>}
      {detail && <GameBody detail={detail} reload={reload} />}
    </main>
  );
}

function GameTitle({ detail: { record: r } }: { detail: GameDetail }) {
  return (
    <div className="game-title">
      <ChampionIcon name={r.champion} size={40} />
      <h1>{r.champion ?? "Unknown champion"}</h1>
      <span className={`pill ${r.result === "Win" ? "win" : r.result === "Lose" ? "loss" : ""}`}>
        {r.result ?? "No result"}
      </span>
      <span className="muted">
        {queueName(r.queueId)} · {new Date(r.startedAt).toLocaleString()}
      </span>
    </div>
  );
}

function GameActions(props: { detail: GameDetail; reload: () => void; onDeleted: () => void }) {
  const { record } = props.detail;
  const [error, setError] = useState<string | null>(null);
  const cloudEnabled = useCloudEnabled();
  const uploads = useUploads();
  const video = record.videoFile;

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(String(e));
    }
  };

  const removeRecording = () =>
    run(async () => {
      if (!confirm("Delete the full recording? Clips and stats are kept.")) return;
      await deleteRecording(record.id);
      props.reload();
    });

  const removeGame = () =>
    run(async () => {
      if (!confirm("Delete this game completely, including all its clips? This cannot be undone.")) return;
      if (
        record.uploaded.length > 0 &&
        confirm("This game is also backed up to the cloud. Delete the cloud copy too?\n\nOK = delete from the cloud as well, Cancel = keep the cloud copy.")
      ) {
        await deleteCloud(record.id, []);
      }
      await deleteGame(record.id);
      props.onDeleted();
    });

  return (
    <div className="pills">
      {error && <span className="error small">{error}</span>}
      <button
        className={`btn ghost ${record.favorite ? "fav" : ""}`}
        title="Favourites are never deleted by storage cleanup"
        onClick={() =>
          run(async () => {
            await setFavorite(record.id, !record.favorite);
            props.reload();
          })
        }
      >
        {record.favorite ? "★ Favourite" : "☆ Favourite"}
      </button>
      {cloudEnabled && video && (props.detail.videoPath || record.uploaded.some((u) => u.path === video)) && (
        <CloudButton
          label="Upload recording"
          status={uploadOf(uploads, record.id, video)}
          uploaded={record.uploaded.some((u) => u.path === video)}
          onUpload={() => uploadRecording(record.id)}
          onDelete={async () => {
            await deleteCloud(record.id, [video]);
            props.reload();
          }}
        />
      )}
      <button className="btn ghost" onClick={() => revealClip(record.id)}>
        Open folder
      </button>
      {props.detail.videoPath && (
        <button className="btn ghost" onClick={removeRecording}>
          Delete recording
        </button>
      )}
      <button className="btn ghost danger" onClick={removeGame}>
        Delete game
      </button>
    </div>
  );
}

function GameBody({ detail, reload }: { detail: GameDetail; reload: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const [highlightsOnly, setHighlightsOnly] = useState(false);
  const [playingClip, setPlayingClip] = useState<Clip | null>(null);
  const [range, setRange] = useState<Range | null>(null);
  const { highlights, record } = detail;
  const gameId = record.id;

  const moments = useMemo(() => highlights.flatMap((h) => h.moments), [highlights]);
  const current = highlights.findIndex((h) => time >= h.start && time < h.end);

  const seek = (t: number) => {
    setPlayingClip(null);
    // Wait for the full recording to be loaded again if a clip was showing.
    requestAnimationFrame(() => {
      if (video.current) {
        video.current.currentTime = t;
        video.current.play().catch(() => {});
      }
    });
  };

  const jump = (dir: 1 | -1) => {
    const list = dir === 1 ? highlights : [...highlights].reverse();
    // Small tolerance so "previous" from inside a highlight goes to the one before.
    const target = list.find((h) => (dir === 1 ? h.start > time + 0.5 : h.start < time - 1));
    if (target) seek(target.start);
  };

  const onTimeUpdate = () => {
    const v = video.current;
    if (!v || playingClip) return;
    setTime(v.currentTime);
    if (!highlightsOnly || v.paused || highlights.length === 0) return;
    // Outside any highlight: skip ahead to the next one, or stop at the end.
    if (!highlights.some((h) => v.currentTime >= h.start && v.currentTime < h.end)) {
      const next = highlights.find((h) => h.start > v.currentTime);
      if (next) v.currentTime = next.start;
      else v.pause();
    }
  };

  const src = playingClip
    ? clipSrc(detail.clipsDir, playingClip.file)
    : detail.videoPath && videoSrc(detail.videoPath);

  return (
    <div className="game-layout">
      <section className="player-col">
        {src ? (
          <video
            key={src}
            ref={video}
            className="video"
            src={src}
            controls
            autoPlay={!!playingClip}
            preload="metadata"
            onLoadedMetadata={(e) => !playingClip && setDuration(e.currentTarget.duration)}
            onTimeUpdate={onTimeUpdate}
          />
        ) : (
          <div className="video placeholder muted">
            {record.videoRemoved
              ? "The full recording was deleted to save space. Clips and stats are kept."
              : "No video was recorded for this game."}
          </div>
        )}

        {playingClip ? (
          <div className="player-controls">
            <span>
              Playing clip: <strong>{playingClip.label}</strong>
            </span>
            <button className="btn" onClick={() => setPlayingClip(null)}>
              Back to full game
            </button>
          </div>
        ) : (
          <>
            {duration > 0 && (
              <Timeline
                duration={duration}
                time={time}
                highlights={highlights}
                moments={moments}
                range={range}
                onSeek={seek}
              />
            )}

            {detail.videoPath && (
              <div className="player-controls">
                {highlights.length > 0 && (
                  <>
                    <button className="btn" onClick={() => jump(-1)}>
                      ‹ Previous
                    </button>
                    <button className="btn" onClick={() => jump(1)}>
                      Next highlight ›
                    </button>
                  </>
                )}
                {!range && (
                  <button
                    className="btn"
                    onClick={() => setRange({ start: time, end: Math.min(duration, time + 30) })}
                  >
                    ✂ Create clip here
                  </button>
                )}
                {highlights.length > 0 && (
                  <label className="toggle">
                    <input
                      type="checkbox"
                      checked={highlightsOnly}
                      onChange={(e) => setHighlightsOnly(e.target.checked)}
                    />
                    Play highlights only
                  </label>
                )}
              </div>
            )}

            {range && (
              <ClipEditor
                gameId={gameId}
                audioTracks={detail.audioTracks}
                range={range}
                duration={duration}
                time={time}
                defaultLabel={highlights.find((h) => h.start === range.start)?.label ?? ""}
                onChange={setRange}
                onPreview={() => seek(range.start)}
                onClose={() => setRange(null)}
                onExported={reload}
              />
            )}
          </>
        )}

        <HighlightList
          highlights={highlights}
          current={playingClip ? -1 : current}
          canSeek={!!detail.videoPath}
          onSeek={seek}
          onEdit={(h) => setRange({ start: h.start, end: h.end })}
        />
      </section>

      <aside className="stats-col">
        <ClipList
          detail={detail}
          playing={playingClip}
          onPlay={setPlayingClip}
          reload={reload}
        />
        <BuildOrder
          build={record.build ?? []}
          canSeek={!!detail.videoPath}
          // Game clock → video time, starting a moment before the purchase.
          onSeek={(gameTime) => seek(Math.max(0, gameTime + (record.gameTimeOffset ?? 0) - 3))}
        />
        <StatsPanel detail={detail} />
      </aside>
    </div>
  );
}

function Timeline(props: {
  duration: number;
  time: number;
  highlights: Highlight[];
  moments: Moment[];
  range: Range | null;
  onSeek: (t: number) => void;
}) {
  const { duration, time, highlights, moments, range, onSeek } = props;
  const pct = (t: number) => `${Math.min(100, Math.max(0, (t / duration) * 100))}%`;
  const span = (r: Range) => ({ left: pct(r.start), width: `calc(${pct(r.end)} - ${pct(r.start)})` });

  const onClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    onSeek(((e.clientX - rect.left) / rect.width) * duration);
  };

  return (
    <div className="timeline" onClick={onClick} role="slider" aria-valuenow={time} aria-valuemax={duration}>
      {highlights.map((h, i) => (
        <span key={i} className="segment" style={span(h)} />
      ))}
      {range && <span className="segment edit-range" style={span(range)} />}
      {moments.map((m, i) => (
        <button
          key={i}
          className={`marker ${m.kind}`}
          style={{ left: pct(m.videoTime) }}
          title={`${formatTime(m.gameTime)} · ${m.label}`}
          onClick={(e) => {
            e.stopPropagation();
            // Start a little before the moment so the lead-up is visible.
            onSeek(Math.max(0, m.videoTime - 5));
          }}
        >
          <MomentIcon icon={m.icon} size={11} />
        </button>
      ))}
      <span className="playhead" style={{ left: pct(time) }} />
    </div>
  );
}

const TRACK_LABEL: Record<string, string> = { game: "Game", mic: "Microphone", discord: "Discord" };

function ClipEditor(props: {
  gameId: string;
  audioTracks: string[];
  range: Range;
  duration: number;
  time: number;
  defaultLabel: string;
  onChange: (r: Range) => void;
  onPreview: () => void;
  onClose: () => void;
  onExported: () => void;
}) {
  const { gameId, range, duration, time, onChange, onPreview, onClose, onExported } = props;
  const [label, setLabel] = useState(props.defaultLabel);
  const [audio, setAudio] = useState<AudioChoice>({ game: true, mic: true, discord: true });
  const [maxMb, setMaxMb] = useState<number | null>(null);
  const [state, setState] = useState<{ busy: boolean; message?: string; error?: boolean }>({ busy: false });

  // Keep the label in sync when a different highlight is loaded into the editor.
  useEffect(() => setLabel(props.defaultLabel), [props.defaultLabel]);

  const length = range.end - range.start;
  const valid = length >= 1;

  const nudge = (key: keyof Range, delta: number) => {
    const v = Math.min(duration, Math.max(0, range[key] + delta));
    onChange({ ...range, [key]: v });
  };

  const run = async () => {
    setState({ busy: true, message: "Exporting…" });
    try {
      const clip = await exportClip({ id: gameId, ...range, audio, maxMb, label });
      setState({ busy: false, message: `Saved “${clip.label}”` });
      onExported();
    } catch (e) {
      setState({ busy: false, message: String(e), error: true });
    }
  };

  return (
    <section className="card editor">
      <div className="card-head">
        <h2>Clip editor</h2>
        <button className="btn ghost" onClick={onClose}>
          Close
        </button>
      </div>

      <div className="editor-grid">
        <span className="muted">Start</span>
        <div className="editor-point">
          <button className="btn ghost" onClick={() => nudge("start", -1)}>
            −1s
          </button>
          <span className="num">{formatTime(range.start)}</span>
          <button className="btn ghost" onClick={() => nudge("start", 1)}>
            +1s
          </button>
          <button className="btn" onClick={() => onChange({ ...range, start: Math.min(time, range.end - 1) })}>
            Set to playhead
          </button>
        </div>

        <span className="muted">End</span>
        <div className="editor-point">
          <button className="btn ghost" onClick={() => nudge("end", -1)}>
            −1s
          </button>
          <span className="num">{formatTime(range.end)}</span>
          <button className="btn ghost" onClick={() => nudge("end", 1)}>
            +1s
          </button>
          <button className="btn" onClick={() => onChange({ ...range, end: Math.max(time, range.start + 1) })}>
            Set to playhead
          </button>
        </div>

        <span className="muted">Name</span>
        <input
          className="input"
          value={label}
          placeholder="Clip"
          maxLength={60}
          onChange={(e) => setLabel(e.target.value)}
        />

        <span className="muted">Audio</span>
        <div className="checks row">
          {props.audioTracks.map((t) => (
            <label key={t}>
              <input
                type="checkbox"
                checked={audio[t as keyof AudioChoice] ?? false}
                onChange={(e) => setAudio({ ...audio, [t]: e.target.checked })}
              />
              {TRACK_LABEL[t] ?? t}
            </label>
          ))}
          {props.audioTracks.every((t) => !audio[t as keyof AudioChoice]) && (
            <span className="muted small">No sound</span>
          )}
        </div>

        <span className="muted">Size</span>
        <select value={maxMb ?? ""} onChange={(e) => setMaxMb(e.target.value ? Number(e.target.value) : null)}>
          <option value="">Full quality</option>
          {DISCORD_LIMITS.map((l) => (
            <option key={l.mb} value={l.mb}>
              Fit for {l.label}
            </option>
          ))}
        </select>
      </div>

      <div className="player-controls">
        <span className="muted num">{valid ? `${length.toFixed(1)}s` : "End must be after start"}</span>
        <button className="btn ghost" onClick={onPreview}>
          ▶ Preview
        </button>
        <button className="btn" onClick={run} disabled={!valid || state.busy}>
          {state.busy ? "Exporting…" : "Export MP4"}
        </button>
        {state.message && !state.busy && (
          <span className={state.error ? "error small" : "muted small"}>{state.message}</span>
        )}
      </div>
    </section>
  );
}

function HighlightList(props: {
  highlights: Highlight[];
  current: number;
  canSeek: boolean;
  onSeek: (t: number) => void;
  onEdit: (h: Highlight) => void;
}) {
  const { highlights, current, canSeek, onSeek, onEdit } = props;
  if (highlights.length === 0) {
    return <p className="muted card">No highlights in this game.</p>;
  }
  return (
    <section className="card">
      <h2>Highlights</h2>
      <ul className="highlights">
        {highlights.map((h, i) => (
          <li key={i} className={`highlight-row ${i === current ? "active" : ""}`}>
            <button className="highlight-main" onClick={() => onSeek(h.start)} disabled={!canSeek}>
              <span className="time">{formatTime(h.moments[0].gameTime)}</span>
              <span className="highlight-label">{h.label}</span>
              <span className="kinds">
                {[...new Set(h.moments.map((m) => m.champion).filter(Boolean))].slice(0, 4).map((c) => (
                  <ChampionIcon key={c} name={c} size={22} />
                ))}
                {[...new Map(h.moments.map((m) => [m.icon, m])).values()].map((m) => (
                  <span key={m.icon} className={`chip ${m.kind}`} title={KIND_LABEL[m.kind]}>
                    <MomentIcon icon={m.icon} />
                  </span>
                ))}
              </span>
              <span className="muted num">{Math.round(h.end - h.start)}s</span>
            </button>
            {canSeek && (
              <button className="icon-btn" title="Edit as clip" onClick={() => onEdit(h)}>
                <Scissors size={15} />
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function ClipList(props: {
  detail: GameDetail;
  playing: Clip | null;
  onPlay: (c: Clip | null) => void;
  reload: () => void;
}) {
  const { detail, playing, onPlay, reload } = props;
  const { record, highlights } = detail;
  const cloudEnabled = useCloudEnabled();
  const uploads = useUploads();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** Clip whose Discord menu is open. */
  const [shareMenu, setShareMenu] = useState<string | null>(null);
  /** Clip currently being converted for Discord. */
  const [sharing, setSharing] = useState<string | null>(null);

  const clips = [...record.clips].sort((a, b) => a.start - b.start);
  const hasAuto = clips.some((c) => c.kind === "auto");

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setError(String(e));
    }
  };

  const generate = () =>
    act(async () => {
      setBusy(true);
      try {
        await generateClips(record.id);
        reload();
      } finally {
        setBusy(false);
      }
    });

  const share = (c: Clip, mb: number) =>
    act(async () => {
      setShareMenu(null);
      setSharing(c.file);
      try {
        await shareClip(record.id, c.file, mb);
        setNotice(`“${c.label}” (under ${mb} MB) is copied — paste it into Discord with Ctrl+V.`);
      } finally {
        setSharing(null);
      }
    });

  const copy = (c: Clip) =>
    act(async () => {
      await copyClip(record.id, c.file);
      setNotice(`“${c.label}” is copied — paste it anywhere with Ctrl+V.`);
    });

  const remove = (c: Clip) =>
    act(async () => {
      if (!confirm(`Delete clip “${c.label}”? This removes the file.`)) return;
      if (playing?.file === c.file) onPlay(null);
      await deleteClip(record.id, c.file);
      reload();
    });

  return (
    <section className="card">
      <div className="card-head">
        <h2>Clips</h2>
        {detail.videoPath && highlights.length > 0 && (
          <button className="btn ghost" onClick={generate} disabled={busy}>
            {busy ? "Cutting…" : hasAuto ? "Recreate" : "Create from highlights"}
          </button>
        )}
      </div>
      {clips.length === 0 ? (
        <p className="muted small">
          {detail.videoPath
            ? "No clips yet. Cut your highlights into clips with the button above, or make your own with ✂."
            : "No recording to cut clips from."}
        </p>
      ) : (
        <ul className="clip-list">
          {clips.flatMap((c) => [
            <li key={c.file} className={playing?.file === c.file ? "active" : ""}>
              <ClipKindIcon kind={c.kind} />
              <button className="clip-main" onClick={() => onPlay(c)} title="Play in Hazuki">
                <span className="clip-label">{c.label}</span>
                <span className="muted small">
                  {c.kind === "auto" ? "Highlight" : c.kind === "hotkey" ? "Hotkey" : "Edited"} · {Math.round(c.end - c.start)}s
                </span>
              </button>
              <span className="clip-actions">
                {cloudEnabled && (
                  <CloudButton
                    status={uploadOf(uploads, record.id, `clips/${c.file}`)}
                    uploaded={record.uploaded.some((u) => u.path === `clips/${c.file}`)}
                    onUpload={() => uploadClip(record.id, c.file)}
                    onDelete={async () => {
                      await deleteCloud(record.id, [`clips/${c.file}`]);
                      reload();
                    }}
                  />
                )}
                <button
                  className={`icon-btn ${shareMenu === c.file ? "on" : ""}`}
                  title="Send to Discord (makes a small copy and puts it on the clipboard)"
                  disabled={sharing !== null}
                  aria-expanded={shareMenu === c.file}
                  onClick={() => setShareMenu(shareMenu === c.file ? null : c.file)}
                >
                  {sharing === c.file ? <LoaderCircle size={15} className="spin" /> : <Send size={15} />}
                </button>
                <button className="icon-btn" title="Copy file (paste with Ctrl+V)" onClick={() => copy(c)}>
                  <Copy size={15} />
                </button>
                <button className="icon-btn" title="Open in video player" onClick={() => act(() => openClip(record.id, c.file))}>
                  <ExternalLink size={15} />
                </button>
                <button className="icon-btn" title="Show in folder" onClick={() => act(() => revealClip(record.id, c.file))}>
                  <FolderOpen size={15} />
                </button>
                <button className="icon-btn danger" title="Delete clip" onClick={() => remove(c)}>
                  <Trash2 size={15} />
                </button>
              </span>
            </li>,
            shareMenu === c.file && (
              <li key={`${c.file}-share`} className="share-row">
                <span className="muted small">Fit for</span>
                {DISCORD_LIMITS.map((l) => (
                  <button key={l.mb} className="btn ghost small" onClick={() => share(c, l.mb)}>
                    {l.label}
                  </button>
                ))}
              </li>
            ),
          ])}
        </ul>
      )}
      {sharing && <p className="muted small">Converting for Discord…</p>}
      {notice && <p className="ok-text small">{notice}</p>}
      {error && <p className="error small">{error}</p>}
    </section>
  );
}

function StatsPanel({ detail: { record: r } }: { detail: GameDetail }) {
  const me: Json = r.liveSnapshot?.allPlayers?.find(
    (p: Json) => p.riotId === r.player || p.summonerName === r.player,
  );
  const s: Json = r.eogStats?.localPlayer?.stats;
  const scores: Json = me?.scores ?? {};
  const lengthSec: number | undefined =
    r.eogStats?.gameLength ?? r.liveSnapshot?.gameData?.gameTime ?? undefined;

  const cs = s ? (s.MINIONS_KILLED ?? 0) + (s.NEUTRAL_MINIONS_KILLED ?? 0) : scores.creepScore;
  const fmt = (n: number | undefined) => (n == null ? "—" : Math.round(n).toLocaleString());

  const rows: [string, string][] = [
    ["KDA", `${scores.kills ?? s?.CHAMPIONS_KILLED ?? "–"} / ${scores.deaths ?? s?.NUM_DEATHS ?? "–"} / ${scores.assists ?? s?.ASSISTS ?? "–"}`],
    ["CS", cs == null ? "—" : `${cs}${lengthSec ? ` (${(cs / (lengthSec / 60)).toFixed(1)}/min)` : ""}`],
    ["Gold", fmt(s?.GOLD_EARNED)],
    ["Damage to champions", fmt(s?.TOTAL_DAMAGE_DEALT_TO_CHAMPIONS)],
    ["Damage taken", fmt(s?.TOTAL_DAMAGE_TAKEN)],
    ["Vision score", fmt(s?.VISION_SCORE ?? scores.wardScore)],
    ["Level", String(me?.level ?? s?.LEVEL ?? "—")],
    ["Duration", lengthSec ? formatTime(lengthSec) : "—"],
  ];

  const items: Json[] = (me?.items ?? []).filter((i: Json) => i.displayName);
  const runes = me?.runes;
  const spells = me?.summonerSpells;

  return (
    <>
      <section className="card">
        <h2>Stats</h2>
        <dl className="stats">
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
        {!s && <p className="muted small">End-of-game stats weren't available; showing in-game data.</p>}
      </section>

      {items.length > 0 && (
        <section className="card">
          <h2>Items</h2>
          <ul className="items">
            {items.map((i) => (
              <li key={i.slot}>
                <ItemIcon id={i.itemID} name={i.displayName} />
              </li>
            ))}
          </ul>
        </section>
      )}

      {(runes || spells) && (
        <section className="card">
          <h2>Build</h2>
          <dl className="stats">
            {runes?.keystone && (
              <div>
                <dt>Keystone</dt>
                <dd>{runes.keystone.displayName}</dd>
              </div>
            )}
            {runes?.primaryRuneTree && (
              <div>
                <dt>Runes</dt>
                <dd>
                  {runes.primaryRuneTree.displayName} / {runes.secondaryRuneTree?.displayName}
                </dd>
              </div>
            )}
            {spells && (
              <div>
                <dt>Spells</dt>
                <dd>
                  {spells.summonerSpellOne?.displayName} + {spells.summonerSpellTwo?.displayName}
                </dd>
              </div>
            )}
          </dl>
        </section>
      )}
    </>
  );
}
