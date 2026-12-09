import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Copy, ExternalLink, FolderOpen, LoaderCircle, Pencil, Plus, RotateCcw, Scissors, Send, Star, Trash2, VideoOff, X } from "lucide-react";
import { ChampionIcon, ClipKindIcon, ItemIcon } from "./Icons";
import Timeline from "./Timeline";
import VideoPlayer, { isTyping } from "./VideoPlayer";
import BuildOrder from "./BuildOrder";
import SummaryExport from "./SummaryExport";
import ClipName from "./ClipName";
import CloudButton from "./CloudButton";
import { uploadOf, useCloudEnabled, useDownloads, useUploads } from "../uploads";
import {
  audioTrack,
  clipSrc,
  copyClip,
  deleteClip,
  DISCORD_LIMITS,
  deleteCloud,
  downloadCloud,
  deleteGame,
  deleteRecording,
  exportClip,
  renameClip,
  formatBytes,
  formatTime,
  generateClips,
  getGame,
  getSettings,
  onClipsReady,
  onGameSaved,
  openClip,
  queueName,
  revealClip,
  setFavorite,
  shareClip,
  trackName,
  uploadClip,
  uploadRecording,
  videoSrc,
  type AudioChoice,
  type Clip,
  type GameDetail,
  type Json,
  type Marker,
  saveNotes,
} from "../api";


interface Range {
  start: number;
  end: number;
}

type PlayMode = "all" | "highlights" | "best";

/** Death review: start this long before the death, pause this long after. */
const REVIEW_BEFORE = 15;
const REVIEW_AFTER = 3;
/** Pause between deaths when the review plays them all. */
const REVIEW_GAP_MS = 1200;
const REVIEW_ALL_KEY = "hazuki.review.all";
/** Seconds before a death when jumping to it with the keyboard. */
const DEATH_LEAD = 8;

/** Keys on the game page (the player's own keys are listed too). */
const SHORTCUTS: [string, string][] = [
  ["Space / K", "Play / pause"],
  ["← / →", "Back / forward 5 s"],
  ["J / L", "Back / forward 10 s"],
  [", / .", "Previous / next frame (pauses)"],
  ["< / >", "Slower / faster"],
  ["N / P", "Next / previous highlight"],
  ["D / Shift+D", "Next / previous death"],
  ["C", "Clip from here"],
  ["] / [", "Next / previous marker"],
  ["↑ / ↓", "Volume"],
  ["M", "Mute"],
  ["F", "Fullscreen"],
  ["?", "Show these keys"],
];

function loadReviewAll() {
  try {
    return localStorage.getItem(REVIEW_ALL_KEY) !== "0";
  } catch {
    return true;
  }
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
    // Also fires when the recording was rewritten (loading screen cut).
    const unlistenSaved = onGameSaved((gameId) => gameId === id && reload());
    return () => {
      unlisten.then((fn) => fn());
      unlistenSaved.then((fn) => fn());
    };
  }, [id, reload]);

  return (
    <div className="page game-page">
      <div className="ghead">
        <button className="btn" onClick={onBack}>
          ← Library
        </button>
        {detail && <GameTitle detail={detail} />}
        {detail && <GameActions detail={detail} reload={reload} onDeleted={onBack} />}
      </div>
      {error && <p className="error">Could not load game: {error}</p>}
      {detail && <GameBody detail={detail} reload={reload} />}
    </div>
  );
}

/** Matches `storage::KEEP_DOWNLOADED_DAYS`. */
const KEEP_DOWNLOADED_DAYS = 7;

/** "Today 07:00 PM" / "Mon, 7 Dec 07:00 PM". */
function when(iso: string) {
  const d = new Date(iso);
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const day =
    d.toDateString() === new Date().toDateString()
      ? "Today"
      : d.toDateString() === yesterday.toDateString()
        ? "Yesterday"
        : d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  return `${day} ${d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

function GameTitle({ detail: { record: r, rankLine, stats } }: { detail: GameDetail }) {
  const opponent = stats.opponent;
  // "+18 LP · Gold II": the LP goes in the result pill, the rank in its tooltip.
  const [lp, rank] = rankLine ? rankLine.split(" · ") : [null, null];
  const win = r.result === "Win";
  return (
    <>
      <span className="title">
        <ChampionIcon name={r.champion} size={30} />
        {r.champion ?? "Unknown champion"}
        {opponent && <span className="muted vs">vs {opponent}</span>}
      </span>
      <span className={`pill ${win ? "w" : r.result === "Lose" ? "l" : ""}`} title={rank ? `${rank} after this game` : undefined}>
        {win ? "Victory" : r.result === "Lose" ? "Defeat" : (r.result ?? "No result")}
        {lp && ` · ${lp}`}
      </span>
      <span className="muted when" title={new Date(r.startedAt).toLocaleString()}>
        {queueName(r.queueId)} · {when(r.startedAt)}
      </span>
      {r.downloadedAt && !r.videoRemoved && Date.now() - Date.parse(r.downloadedAt) < KEEP_DOWNLOADED_DAYS * 86_400_000 && (
        <span className="pill" title="Downloaded from the cloud: storage cleanup leaves it alone for a week">
          Kept until{" "}
          {new Date(Date.parse(r.downloadedAt) + KEEP_DOWNLOADED_DAYS * 86_400_000).toLocaleDateString(undefined, {
            day: "numeric",
            month: "short",
          })}
        </span>
      )}
      {r.videoShrunk && !r.videoRemoved && (
        <span className="pill" title="Re-encoded smaller (720p) by the storage settings">
          Reduced quality
        </span>
      )}
    </>
  );
}

function GameActions(props: { detail: GameDetail; reload: () => void; onDeleted: () => void }) {
  const { record } = props.detail;
  const [error, setError] = useState<string | null>(null);
  const cloudEnabled = useCloudEnabled();
  const uploads = useUploads();
  const downloads = useDownloads();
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
    <span className="actions">
      {error && <span className="error small">{error}</span>}
      <button
        className={`icon-btn fav-btn ${record.favorite ? "on" : ""}`}
        title={record.favorite ? "Favourite (never deleted by storage cleanup) — click to remove" : "Favourite (never deleted by storage cleanup)"}
        aria-pressed={record.favorite}
        onClick={() =>
          run(async () => {
            await setFavorite(record.id, !record.favorite);
            props.reload();
          })
        }
      >
        <Star size={16} fill={record.favorite ? "currentColor" : "none"} />
      </button>
      <SummaryExport detail={props.detail} />
      {cloudEnabled && video && (props.detail.videoPath || record.uploaded.some((u) => u.path === video)) && (
        <CloudButton
          status={uploadOf(uploads, record.id, video)}
          uploaded={record.uploaded.some((u) => u.path === video)}
          onUpload={() => uploadRecording(record.id)}
          onDelete={async () => {
            await deleteCloud(record.id, [video]);
            props.reload();
          }}
          local={!!props.detail.videoPath}
          onDownload={() => downloadCloud(record.id, video)}
          download={uploadOf(downloads, record.id, video)}
        />
      )}
      <button className="icon-btn" title="Open folder" aria-label="Open folder" onClick={() => revealClip(record.id)}>
        <FolderOpen size={16} />
      </button>
      {props.detail.videoPath && (
        <button className="icon-btn danger" title="Delete recording (keeps clips and stats)" aria-label="Delete recording" onClick={removeRecording}>
          <VideoOff size={16} />
        </button>
      )}
      <button className="icon-btn danger" title="Delete game (recording, clips and stats)" aria-label="Delete game" onClick={removeGame}>
        <Trash2 size={16} />
      </button>
    </span>
  );
}

function GameBody({ detail, reload }: { detail: GameDetail; reload: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const [playMode, setPlayMode] = useState<PlayMode>("all");
  const [playingClip, setPlayingClip] = useState<Clip | null>(null);
  const [range, setRange] = useState<Range | null>(null);
  /** Index into `deaths` while reviewing deaths. */
  const [review, setReview] = useState<number | null>(null);
  /** The review moves on to the next death by itself. */
  const [reviewAll, setReviewAll] = useState(loadReviewAll);
  const reviewTimer = useRef<number | null>(null);
  const [showKeys, setShowKeys] = useState(false);
  /** Pause here (video seconds), used by the death review and the clip preview. */
  const stopAt = useRef<number | null>(null);
  /** Fires right at `stopAt` (time updates only come about 4 times a second). */
  const stopTimer = useRef<number | null>(null);
  const finishStopRef = useRef<() => void>(() => {});
  const { highlights, record } = detail;
  const gameId = record.id;
  const [notes, setNotes] = useState(record.notes ?? "");
  const [markers, setMarkers] = useState<Marker[]>(record.markers ?? []);
  const playerMarks = useMemo(
    () => [...highlights, ...markers.map((m) => ({ start: m.time, end: m.time, note: true }))],
    [highlights, markers],
  );
  const trackNames = useTrackNames();
  const tracks = useMemo(
    () => ["all", ...detail.audioTracks].map((t) => trackName(t, trackNames)),
    [detail.audioTracks, trackNames],
  );

  const moments = useMemo(() => highlights.flatMap((h) => h.moments), [highlights]);
  const deaths = useMemo(() => moments.filter((m) => m.kind === "death"), [moments]);
  const best = useMemo(() => highlights.filter((h) => h.best), [highlights]);
  const playList = playMode === "best" ? best : playMode === "highlights" ? highlights : null;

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

  /** Seek from a user action (not the death review). */
  const userSeek = (t: number) => {
    stopAt.current = null;
    clearStopTimer();
    cancelReviewTimer();
    seek(t);
  };

  /**
   * Play from `t` and pause at `stop`. The stop is set after the seek has
   * happened (seek waits a frame), so a playhead already past `stop` doesn't
   * trigger it early.
   */
  const playUntil = (t: number, stop: number) => {
    stopAt.current = null;
    clearStopTimer();
    seek(t);
    requestAnimationFrame(() => {
      stopAt.current = stop;
    });
  };

  /** Play the clip editor's range and stop at its end. */
  const previewRange = () => {
    if (!range) return;
    cancelReviewTimer();
    playUntil(range.start, range.end);
  };

  const clearStopTimer = () => {
    if (stopTimer.current != null) window.clearTimeout(stopTimer.current);
    stopTimer.current = null;
  };

  const cancelReviewTimer = () => {
    if (reviewTimer.current != null) window.clearTimeout(reviewTimer.current);
    reviewTimer.current = null;
  };

  const toggleReviewAll = () => {
    const on = !reviewAll;
    setReviewAll(on);
    try {
      localStorage.setItem(REVIEW_ALL_KEY, on ? "1" : "0");
    } catch {
      /* not remembered */
    }
  };

  const reviewDeath = (i: number) => {
    const d = deaths[i];
    cancelReviewTimer();
    if (!d) return;
    setReview(i);
    setPlayMode("all");
    playUntil(Math.max(0, d.videoTime - REVIEW_BEFORE), d.videoTime + REVIEW_AFTER);
  };

  const endReview = () => {
    cancelReviewTimer();
    setReview(null);
    stopAt.current = null;
  };

  useEffect(
    () => () => {
      cancelReviewTimer();
      clearStopTimer();
    },
    [],
  );

  const jump = (dir: 1 | -1) => {
    const source = playList ?? highlights;
    const list = dir === 1 ? source : [...source].reverse();
    // Small tolerance so "previous" from inside a highlight goes to the one before.
    const target = list.find((h) => (dir === 1 ? h.start > time + 0.5 : h.start < time - 1));
    if (target) userSeek(target.start);
  };

  /** Pause at `stopAt` and, in a death review, line up the next one. */
  const finishStop = () => {
    const v = video.current;
    if (!v || stopAt.current == null) return;
    const stop = stopAt.current;
    stopAt.current = null;
    clearStopTimer();
    v.pause();
    // A clip preview ends exactly on the clip's last frame.
    if (review == null) {
      v.currentTime = stop;
      setTime(stop);
    }
    // Death review playing them all: on to the next one after a short pause.
    if (review != null && reviewAll && review + 1 < deaths.length) {
      const next = review + 1;
      cancelReviewTimer();
      reviewTimer.current = window.setTimeout(() => reviewDeath(next), REVIEW_GAP_MS);
    }
  };
  finishStopRef.current = finishStop;

  const onTimeUpdate = () => {
    const v = video.current;
    if (!v || playingClip) return;
    setTime(v.currentTime);
    if (stopAt.current != null && v.currentTime >= stopAt.current) finishStop();
    else if (stopAt.current != null && !v.paused && stopTimer.current == null) {
      const left = (stopAt.current - v.currentTime) / (v.playbackRate || 1);
      if (left < 0.4)
        stopTimer.current = window.setTimeout(() => {
          stopTimer.current = null;
          if (video.current && !video.current.paused) finishStopRef.current();
        }, left * 1000);
    }
    if (!playList || v.paused || playList.length === 0) return;
    // Outside the chosen segments: skip ahead to the next one, or stop at the end.
    if (!playList.some((h) => v.currentTime >= h.start && v.currentTime < h.end)) {
      const next = playList.find((h) => h.start > v.currentTime);
      if (next) v.currentTime = next.start;
      else v.pause();
    }
  };

  const src = playingClip
    ? clipSrc(detail.clipsDir, playingClip.file)
    : detail.videoPath && videoSrc(detail.videoPath, detail.record.videoFinalized);

  const reviewing = review != null && !playingClip ? deaths[review] : null;

  // Keys to jump between highlights, deaths and markers ("?" lists all keys).
  const clipKeyRef = useRef<() => void>(() => {});
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e: KeyboardEvent) => {
    if (isTyping(e.target) || e.ctrlKey || e.altKey || e.metaKey) return;
    if (e.key === "?") {
      setShowKeys((s) => !s);
      e.preventDefault();
      return;
    }
    if (e.key === "Escape" && showKeys) {
      setShowKeys(false);
      return;
    }
    if (!detail.videoPath || playingClip) return;
    const t = video.current?.currentTime ?? time;
    const nextOf = (times: number[], dir: 1 | -1) =>
      dir === 1 ? times.find((x) => x > t + 0.5) : [...times].reverse().find((x) => x < t - 1);
    switch (e.key) {
      case "n":
      case "p":
        jump(e.key === "n" ? 1 : -1);
        break;
      case "d":
      case "D": {
        const dir = e.key === "d" ? 1 : -1;
        if (review != null) {
          reviewDeath(review + dir);
        } else {
          // Death moments relative to where the jump lands (a little before each).
          const target = nextOf(
            deaths.map((d) => Math.max(0, d.videoTime - DEATH_LEAD)),
            dir,
          );
          if (target != null) userSeek(target);
        }
        break;
      }
      case "c":
        clipKeyRef.current();
        break;
      case "]":
      case "[": {
        const target = nextOf(
          [...markers].map((m) => m.time).sort((a, b) => a - b),
          e.key === "]" ? 1 : -1,
        );
        if (target != null) userSeek(target);
        break;
      }
      default:
        return;
    }
    e.preventDefault();
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /** Death review from the next death after the playhead (or the next one in the review). */
  const nextDeath = () => {
    if (review != null) {
      if (review + 1 < deaths.length) reviewDeath(review + 1);
      else endReview();
      return;
    }
    const i = deaths.findIndex((d) => d.videoTime - REVIEW_BEFORE > time - 1);
    reviewDeath(i === -1 ? 0 : i);
  };
  const clipFromHere = () => setRange({ start: time, end: Math.min(duration, time + 30) });
  clipKeyRef.current = () => {
    if (!range && duration > 0) clipFromHere();
  };

  // The moment playing now: the last one started up to 6 s ago.
  const nowMoment = playingClip ? -1 : moments.reduce((on, m, i) => (m.videoTime - 5 <= time && time < m.videoTime + 6 ? i : on), -1);
  const minutesPlayed = (detail.stats.duration ?? 0) / 60;
  const s = detail.stats;
  const statRows: [string, string][] = [
    ["KDA", `${s.kills ?? "–"} / ${s.deaths ?? "–"} / ${s.assists ?? "–"}${s.kills != null ? ` (${(((s.kills ?? 0) + (s.assists ?? 0)) / Math.max(1, s.deaths ?? 0)).toFixed(2)})` : ""}`],
    ["CS", s.cs == null ? "—" : `${s.cs}${minutesPlayed ? ` (${(s.cs / minutesPlayed).toFixed(1)}/min)` : ""}`],
    ["Damage", s.damage == null ? "—" : Math.round(s.damage).toLocaleString()],
    ["Gold", s.gold == null ? "—" : Math.round(s.gold).toLocaleString()],
    ["Vision", s.vision == null ? "—" : String(Math.round(s.vision))],
    ["Lane", s.opponent ? `vs ${s.opponent}` : "—"],
    ["Length", s.duration ? formatTime(s.duration) : "—"],
    ["Recording", detail.videoBytes > 0 ? formatBytes(detail.videoBytes) : record.videoRemoved ? "Deleted" : "—"],
  ];

  return (
    <div className="gv">
      <div className="pane events-pane">
        <h4>
          Events <span>{moments.length}</span>
        </h4>
        {moments.length === 0 && <p className="ev-empty muted">Nothing happened in this game.</p>}
        {moments.map((m, i) => {
          const h = highlights.find((x) => m.videoTime >= x.start && m.videoTime <= x.end);
          return (
            <div key={i} className={`ev ${i === nowMoment ? "on" : ""} ${review != null && deaths[review] === m ? "on" : ""}`}>
              <button
                className="ev-main"
                disabled={!detail.videoPath}
                onClick={() => (m.kind === "death" ? reviewDeath(deaths.indexOf(m)) : userSeek(Math.max(0, m.videoTime - 5)))}
                title={m.kind === "death" ? "Watch this death" : "Jump here"}
              >
                <time>{formatTime(m.gameTime)}</time>
                <span className={`dotk k-${m.kind}`} />
                <span className="ev-label">{m.label}</span>
              </button>
              {detail.videoPath && (
                <button
                  className="ev-clip"
                  title="Make a clip of this"
                  onClick={() => setRange(h ? { start: h.start, end: h.end } : { start: Math.max(0, m.videoTime - 10), end: Math.min(duration || m.videoTime + 5, m.videoTime + 5) })}
                >
                  <Scissors size={13} />
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className="gv-main">
        {src ? (
          <VideoPlayer
            src={src}
            videoRef={video}
            autoPlay={!!playingClip}
            markers={playingClip ? [] : playerMarks}
            tracks={playingClip ? undefined : tracks}
            loadTrack={(i) => audioTrack(gameId, i)}
            onLoadedMetadata={(d) => !playingClip && setDuration(d)}
            onTimeUpdate={onTimeUpdate}
            overlay={
              reviewing && (
                <div className="review-banner" role="status">
                  <span className="review-count">
                    Death {review! + 1}/{deaths.length}
                  </span>
                  <span className="review-text">
                    <span className="num">{formatTime(reviewing.gameTime)}</span> · {reviewing.label}
                    {reviewing.helpers?.length ? ` with ${reviewing.helpers.join(", ")}` : ""}
                  </span>
                  <button className="player-btn" title="Previous death" disabled={review === 0} onClick={() => reviewDeath(review! - 1)}>
                    <ChevronLeft size={16} />
                  </button>
                  <button className="player-btn" title="Watch again" onClick={() => reviewDeath(review!)}>
                    <RotateCcw size={14} />
                  </button>
                  <button
                    className="player-btn"
                    title="Next death"
                    disabled={review === deaths.length - 1}
                    onClick={() => reviewDeath(review! + 1)}
                  >
                    <ChevronRight size={16} />
                  </button>
                  <button
                    className={`player-btn review-all ${reviewAll ? "on" : ""}`}
                    title={reviewAll ? "Playing every death in a row: click to stop after each one" : "Stopping after each death: click to play them all in a row"}
                    aria-pressed={reviewAll}
                    onClick={toggleReviewAll}
                  >
                    {reviewAll ? "All" : "One"}
                  </button>
                  <button className="player-btn" title="End review" onClick={endReview}>
                    <X size={15} />
                  </button>
                </div>
              )
            }
          />
        ) : (
          <div className="video placeholder muted">
            {record.videoRemoved
              ? "The full recording was deleted to save space. Clips and stats are kept."
              : "No video was recorded for this game."}
          </div>
        )}

        {playingClip ? (
          <div className="controls">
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
                notes={markers}
                onSeek={userSeek}
                onRangeChange={setRange}
              />
            )}

            {detail.videoPath && (
              <div className="controls">
                <button className="btn" onClick={() => jump(-1)} disabled={highlights.length === 0}>
                  ‹ Previous
                </button>
                <button className="btn" onClick={() => jump(1)} disabled={highlights.length === 0}>
                  Next ›
                </button>
                <button className={`btn ${review != null ? "on" : ""}`} onClick={nextDeath} disabled={deaths.length === 0}>
                  Next death <kbd>D</kbd>
                </button>
                {review != null && (
                  <button className="btn" onClick={endReview}>
                    Stop review
                  </button>
                )}
                {!range && (
                  <button className="btn" onClick={clipFromHere}>
                    ✂ Clip from here <kbd>C</kbd>
                  </button>
                )}
                {best.length > 0 && (
                  <div className="seg" role="group" aria-label="Play">
                    <button className={playMode === "all" ? "on" : ""} onClick={() => setPlayMode("all")}>
                      Whole game
                    </button>
                    <button className={playMode === "highlights" ? "on" : ""} onClick={() => setPlayMode("highlights")}>
                      Highlights
                    </button>
                    <button className={playMode === "best" ? "on" : ""} onClick={() => setPlayMode("best")}>
                      Best
                    </button>
                  </div>
                )}
                <span className="keys-anchor hint">
                  <button className="hint-btn muted" title="All keys (?)" aria-expanded={showKeys} onClick={() => setShowKeys(!showKeys)}>
                    Space play · ← → 10 s
                  </button>
                  {showKeys && (
                    <div className="keys-popover" role="dialog" aria-label="Keyboard shortcuts">
                      <dl>
                        {SHORTCUTS.map(([k, what]) => (
                          <div key={k}>
                            <dt>
                              {k.split(" / ").map((part, i) => (
                                <span key={part}>
                                  {i > 0 && " / "}
                                  <kbd>{part}</kbd>
                                </span>
                              ))}
                            </dt>
                            <dd>{what}</dd>
                          </div>
                        ))}
                      </dl>
                    </div>
                  )}
                </span>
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
                onPreview={previewRange}
                onClose={() => setRange(null)}
                onExported={reload}
              />
            )}
          </>
        )}

        {detail.teams && <TeamsPane teams={detail.teams} me={record.champion} />}

        <NotesCard
          gameId={gameId}
          notes={notes}
          markers={markers}
          time={time}
          canMark={!!detail.videoPath}
          onChange={(n, m) => {
            setNotes(n);
            setMarkers(m);
          }}
          onSeek={(t) => userSeek(Math.max(0, t - 3))}
        />
      </div>

      <div className="gv-side">
        <div className="pane">
          <h4>Stats</h4>
          {statRows.map(([k, v]) => (
            <div key={k} className="stat">
              <span>{k}</span>
              <span className="num">{v}</span>
            </div>
          ))}
          <ClipList detail={detail} playing={playingClip} onPlay={setPlayingClip} reload={reload} />
        </div>
        <ItemsAndBuild detail={detail} />
        <BuildOrder
          build={record.build ?? []}
          canSeek={!!detail.videoPath}
          // Game clock → video time, starting a moment before the purchase.
          onSeek={(gameTime) => userSeek(Math.max(0, gameTime + (record.gameTimeOffset ?? 0) - 3))}
        />
      </div>
    </div>
  );
}

/** Custom audio track names from the settings. */
function useTrackNames() {
  const [names, setNames] = useState<Record<string, string>>({});
  useEffect(() => {
    getSettings()
      .then((s) => setNames(s.audio.trackNames ?? {}))
      .catch(() => {});
  }, []);
  return names;
}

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
  const trackNames = useTrackNames();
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
              {trackName(t, trackNames)}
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
  const downloads = useDownloads();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** Clip whose Discord menu is open. */
  const [shareMenu, setShareMenu] = useState<string | null>(null);
  /** Clip currently being converted for Discord. */
  const [sharing, setSharing] = useState<string | null>(null);
  /** Clip whose name is being edited. */
  const [renaming, setRenaming] = useState<string | null>(null);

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

  const missing = new Set(detail.missingClips);
  const inCloud = (c: Clip) => record.uploaded.some((u) => u.path === `clips/${c.file}`);

  const remove = (c: Clip) =>
    act(async () => {
      const msg = inCloud(c)
        ? `Delete clip “${c.label}” from this PC? The cloud copy stays, so you can download it again.`
        : `Delete clip “${c.label}”? This removes the file.`;
      if (!confirm(msg)) return;
      if (playing?.file === c.file) onPlay(null);
      await deleteClip(record.id, c.file);
      reload();
    });

  return (
    <section className="clips-sec">
      <h4>
        Clips
        <span className="h4-right">
          {detail.videoPath && highlights.length > 0 && (
            <button className="link-btn" onClick={generate} disabled={busy}>
              {busy ? "Cutting…" : hasAuto ? "Recreate" : "Create from highlights"}
            </button>
          )}
          <span>{clips.length}</span>
        </span>
      </h4>
      {clips.length === 0 ? (
        <p className="muted small pane-note">
          {detail.videoPath
            ? "No clips yet. Cut your highlights into clips with the button above, or make your own with ✂."
            : "No recording to cut clips from."}
        </p>
      ) : (
        <ul className="clip-list">
          {clips.flatMap((c) => [
            <li key={c.file} className={`${playing?.file === c.file ? "active" : ""} ${missing.has(c.file) ? "cloud-only" : ""}`}>
              <ClipKindIcon kind={c.kind} />
              {renaming === c.file ? (
                <span className="clip-main">
                  <ClipName
                    label={c.label}
                    onSave={(label) =>
                      act(async () => {
                        await renameClip(record.id, c.file, label);
                        reload();
                      })
                    }
                    onClose={() => setRenaming(null)}
                  />
                </span>
              ) : (
                <button
                  className="clip-main"
                  onClick={() => !missing.has(c.file) && onPlay(c)}
                  onDoubleClick={() => setRenaming(c.file)}
                  disabled={missing.has(c.file)}
                  title={missing.has(c.file) ? "Only in the cloud — download it to play" : "Play in Hazuki (double-click to rename)"}
                >
                  <span className="clip-label">{c.label}</span>
                  <span className="muted small">
                    {c.kind === "auto" ? "Highlight" : c.kind === "hotkey" ? "Hotkey" : "Edited"} · {Math.round(c.end - c.start)}s
                    {missing.has(c.file) && " · only in cloud"}
                  </span>
                </button>
              )}
              <span className="clip-actions">
                <button className="icon-btn" title="Rename" onClick={() => setRenaming(c.file)}>
                  <Pencil size={15} />
                </button>
                {cloudEnabled && (
                  <CloudButton
                    status={uploadOf(uploads, record.id, `clips/${c.file}`)}
                    uploaded={inCloud(c)}
                    onUpload={() => uploadClip(record.id, c.file)}
                    onDelete={async () => {
                      await deleteCloud(record.id, [`clips/${c.file}`]);
                      reload();
                    }}
                    local={!missing.has(c.file)}
                    onDownload={() => downloadCloud(record.id, `clips/${c.file}`)}
                    download={uploadOf(downloads, record.id, `clips/${c.file}`)}
                  />
                )}
                {!missing.has(c.file) && (
                  <>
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
                  </>
                )}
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

const NOTES_SAVE_MS = 800;

/** The player's notes on the game, and markers at moments of the recording. */
function NotesCard(props: {
  gameId: string;
  notes: string;
  markers: Marker[];
  time: number;
  canMark: boolean;
  onChange: (notes: string, markers: Marker[]) => void;
  onSeek: (t: number) => void;
}) {
  const { gameId, notes, markers, time, canMark, onChange, onSeek } = props;
  const [status, setStatus] = useState<"saved" | "saving" | string>("saved");
  const [focusIndex, setFocusIndex] = useState<number | null>(null);
  const pending = useRef<{ notes: string; markers: Marker[] } | null>(null);
  const timer = useRef<number | undefined>(undefined);

  const flush = useCallback(() => {
    window.clearTimeout(timer.current);
    const p = pending.current;
    if (!p) return;
    pending.current = null;
    setStatus("saving");
    saveNotes(gameId, p.notes, p.markers)
      .then(() => setStatus((s) => (pending.current ? s : "saved")))
      .catch((e) => setStatus(String(e)));
  }, [gameId]);

  // Save what's left when leaving the game.
  useEffect(() => () => flush(), [flush]);

  const change = (n: string, m: Marker[]) => {
    onChange(n, m);
    pending.current = { notes: n, markers: m };
    setStatus("saving");
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, NOTES_SAVE_MS);
  };

  const sorted = markers.map((m, i) => ({ m, i })).sort((a, b) => a.m.time - b.m.time);

  const addMarker = () => {
    const next = [...markers, { time, text: "" }];
    setFocusIndex(next.length - 1);
    change(notes, next);
  };

  return (
    <section className="pane notes-card">
      <h4>
        Notes
        <span className={status === "saved" || status === "saving" ? "" : "error"}>
          {status === "saving" ? "Saving…" : status === "saved" ? "" : `Not saved: ${status}`}
        </span>
      </h4>
      <textarea
        className="input notes-text"
        placeholder="What went well, what to work on…"
        value={notes}
        rows={3}
        maxLength={10000}
        onChange={(e) => change(e.target.value, markers)}
        onBlur={flush}
      />
      <div className="markers-head">
        <span className="tile-label">Markers{sorted.length > 0 ? ` · ${sorted.length}` : ""}</span>
        {canMark && (
          <button className="btn ghost small" onClick={addMarker} title="Add a marker at the current video time">
            <Plus size={13} /> Add at {formatTime(time)}
          </button>
        )}
      </div>
      {sorted.length === 0 ? (
        <p className="muted small">
          {canMark ? "Mark moments to look at again, or press the marker hotkey during a game." : "No markers."}
        </p>
      ) : (
        <ul className="marker-list">
          {sorted.map(({ m, i }) => (
            <li key={i}>
              <button className="marker-time num" title="Jump to it" onClick={() => onSeek(m.time)}>
                {formatTime(m.time)}
              </button>
              <input
                type="text"
                className="marker-text"
                value={m.text}
                placeholder="Add a note…"
                maxLength={500}
                autoFocus={focusIndex === i}
                onFocus={() => setFocusIndex(null)}
                onChange={(e) => change(notes, markers.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))}
                onBlur={flush}
              />
              <button
                className="icon-btn danger marker-remove"
                title="Remove marker"
                onClick={() => change(notes, markers.filter((_, j) => j !== i))}
              >
                <X size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Both teams in lane order: yours on the left, the enemy on the right. */
function TeamsPane({ teams, me }: { teams: { ally: string[]; enemy: string[] }; me: string | null }) {
  if (teams.ally.length <= 1 && teams.enemy.length === 0) return null;
  return (
    <div className="pane">
      <h4>Teams</h4>
      <div className="teams">
        <div aria-label="Your team">
          {teams.ally.map((c, i) => (
            <span key={i} className={c === me ? "me" : ""} title={c}>
              <ChampionIcon name={c} size={c === me ? 30 : 22} />
            </span>
          ))}
        </div>
        <div aria-label="Enemy team">
          {teams.enemy.map((c, i) => (
            <span key={i} title={c}>
              <ChampionIcon name={c} size={22} />
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Final items, keystone, runes and summoner spells (from the last live data). */
function ItemsAndBuild({ detail: { record: r } }: { detail: GameDetail }) {
  const me: Json = r.liveSnapshot?.allPlayers?.find(
    (p: Json) => p.riotId === r.player || p.summonerName === r.player,
  );
  const items: Json[] = (me?.items ?? []).filter((i: Json) => i.displayName);
  const runes = me?.runes;
  const spells = me?.summonerSpells;
  if (items.length === 0 && !runes && !spells) return null;
  return (
    <div className="pane">
      <h4>Build</h4>
      {items.length > 0 && (
        <ul className="items pane-body">
          {items.map((i) => (
            <li key={i.slot}>
              <ItemIcon id={i.itemID} name={i.displayName} />
            </li>
          ))}
        </ul>
      )}
      {runes?.keystone && (
        <div className="stat">
          <span>Keystone</span>
          <span>{runes.keystone.displayName}</span>
        </div>
      )}
      {runes?.primaryRuneTree && (
        <div className="stat">
          <span>Runes</span>
          <span>
            {runes.primaryRuneTree.displayName} / {runes.secondaryRuneTree?.displayName}
          </span>
        </div>
      )}
      {spells && (
        <div className="stat">
          <span>Spells</span>
          <span>
            {spells.summonerSpellOne?.displayName} + {spells.summonerSpellTwo?.displayName}
          </span>
        </div>
      )}
    </div>
  );
}
