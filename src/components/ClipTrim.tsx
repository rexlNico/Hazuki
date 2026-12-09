import { useEffect, useState, type RefObject } from "react";
import { ImagePlay, LoaderCircle, Scissors } from "lucide-react";
import { formatBytes, gifClip, GIF_MAX_SECONDS, MAX_CLIP_LABEL, trimClip } from "../api";
import { isTyping } from "./VideoPlayer";

/** Height, label, and roughly how many MB a second of game footage takes. */
const GIF_SIZES: [number, string, number][] = [
  [320, "Small GIF (320p)", 1],
  [480, "Medium GIF (480p)", 2],
  [720, "Large GIF (720p)", 5],
];
const GIF_SIZE_KEY = "hazuki.clips.gifSize";
/** Shortest part that can be saved. */
const MIN_PART = 0.5;

/** 75.25 → "1:15.2" */
const stamp = (t: number) => {
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s < 10 ? "0" : ""}${s.toFixed(1)}`;
};

function loadGifSize() {
  try {
    const v = Number(localStorage.getItem(GIF_SIZE_KEY));
    return GIF_SIZES.some(([h]) => h === v) ? v : 480;
  } catch {
    return 480;
  }
}

/**
 * Start/end marks for the playing clip: save the part as a new clip, or as a
 * GIF on the clipboard. I and O set the marks at the current time.
 */
export default function ClipTrim({
  game,
  file,
  label,
  length,
  videoRef,
  onSaved,
  onNotice,
  onError,
}: {
  game: string;
  file: string;
  /** Name of the clip being trimmed. */
  label: string;
  /** Clip length in seconds. */
  length: number;
  videoRef: RefObject<HTMLVideoElement | null>;
  onSaved: () => void;
  onNotice: (msg: string) => void;
  onError: (msg: string) => void;
}) {
  const [from, setFrom] = useState(0);
  const [to, setTo] = useState(length);
  const [busy, setBusy] = useState<"trim" | "gif" | null>(null);
  const [gifSize, setGifSize] = useState(loadGifSize);
  const [now, setNow] = useState(0);
  /** Name for the saved part; empty = "<clip name> (trimmed)". */
  const [name, setName] = useState("");
  const defaultName = `${label.replace(/ \(trimmed\)$/, "")} (trimmed)`;

  const trimmed = from > 0.05 || to < length - 0.05;
  const part = to - from;

  const now_ = () => videoRef.current?.currentTime ?? 0;
  const markStart = () => {
    const t = Math.min(now_(), to - MIN_PART);
    setFrom(Math.max(0, t));
  };
  const markEnd = () => {
    const t = Math.max(now_(), from + MIN_PART);
    setTo(Math.min(length, t));
  };
  const reset = () => {
    setFrom(0);
    setTo(length);
  };

  // Follow the playhead; while a part is marked, play only that part (looped).
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const tick = () => {
      setNow(v.currentTime);
      if (trimmed && !v.paused && (v.currentTime >= to || v.currentTime < from - 0.25)) v.currentTime = from;
    };
    v.addEventListener("timeupdate", tick);
    return () => v.removeEventListener("timeupdate", tick);
  }, [videoRef, trimmed, from, to]);

  const keys = { markStart, markEnd };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e.target) || e.ctrlKey || e.altKey || e.metaKey) return;
      if (e.key === "i" || e.key === "I") keys.markStart();
      else if (e.key === "o" || e.key === "O") keys.markEnd();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const run = async (kind: "trim" | "gif", fn: () => Promise<void>) => {
    setBusy(kind);
    try {
      await fn();
    } catch (e) {
      onError(String(e));
    } finally {
      setBusy(null);
    }
  };

  const saveTrim = () =>
    run("trim", async () => {
      const clip = await trimClip(game, file, from, to, name);
      setName("");
      onNotice(`Saved “${clip.label}” (${Math.round(part)}s).`);
      onSaved();
    });

  const makeGif = () =>
    run("gif", async () => {
      const bytes = await gifClip(game, file, from, to, gifSize);
      onNotice(`The GIF (${formatBytes(bytes)}) is copied — paste it anywhere with Ctrl+V.`);
    });

  const pickGifSize = (h: number) => {
    setGifSize(h);
    try {
      localStorage.setItem(GIF_SIZE_KEY, String(h));
    } catch {
      /* not remembered */
    }
  };

  /** Drag one end of the part; the video follows so the frame shows. */
  const dragEnd = (which: "start" | "end") => (e: React.PointerEvent<HTMLSpanElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const handle = e.currentTarget;
    const track = handle.parentElement;
    if (!track) return;
    handle.setPointerCapture(e.pointerId);
    videoRef.current?.pause();
    let [a, b] = [from, to];
    const move = (ev: PointerEvent) => {
      const rect = track.getBoundingClientRect();
      const t = Math.min(length, Math.max(0, ((ev.clientX - rect.left) / rect.width) * length));
      if (which === "start") {
        a = Math.min(t, b - MIN_PART);
        setFrom(a);
      } else {
        b = Math.max(t, a + MIN_PART);
        setTo(b);
      }
      const v = videoRef.current;
      if (v) v.currentTime = which === "start" ? a : b;
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  };

  const pct = (t: number) => `${(Math.min(Math.max(t / (length || 1), 0), 1) * 100).toFixed(2)}%`;
  const gifTooLong = part > GIF_MAX_SECONDS + 0.05;
  const gifMb = Math.max(1, Math.round(part * (GIF_SIZES.find(([h]) => h === gifSize)?.[2] ?? 2)));

  return (
    <div className="trim-bar">
      <div
        className="trim-track"
        title="Click to jump there; drag the yellow handles to set the part"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          const v = videoRef.current;
          const rect = e.currentTarget.getBoundingClientRect();
          if (v) v.currentTime = Math.min(length, Math.max(0, ((e.clientX - rect.left) / rect.width) * length));
        }}
      >
        <div className="trim-sel" style={{ left: pct(from), width: `calc(${pct(to)} - ${pct(from)})` }} />
        <div className="trim-head" style={{ left: pct(now) }} />
        {(["start", "end"] as const).map((which) => {
          const t = which === "start" ? from : to;
          return (
            <span
              key={which}
              className={`range-handle ${which}`}
              style={{ left: pct(t) }}
              role="slider"
              aria-label={which === "start" ? "Part start" : "Part end"}
              aria-valuenow={Number(t.toFixed(1))}
              title={`${which === "start" ? "Start" : "End"} ${stamp(t)} (drag to move)`}
              onPointerDown={dragEnd(which)}
            />
          );
        })}
      </div>
      <div className="trim-controls">
        <button className="btn ghost small" onClick={markStart} title="Start the part here (I)">
          Start here
        </button>
        <span className="num small trim-range">
          {stamp(from)} – {stamp(to)} <span className="muted">· {part.toFixed(1)}s</span>
        </span>
        <button className="btn ghost small" onClick={markEnd} title="End the part here (O)">
          End here
        </button>
        {trimmed && (
          <button className="btn ghost small" onClick={reset}>
            Reset
          </button>
        )}
        <span className="trim-spacer" />
        <input
          className="input small trim-name"
          value={name}
          placeholder={defaultName}
          maxLength={MAX_CLIP_LABEL}
          aria-label="Name of the saved part"
          title="Name of the saved part"
          disabled={!trimmed}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter" && trimmed && busy === null) saveTrim();
          }}
        />
        <button
          className="btn small"
          disabled={!trimmed || busy !== null}
          title={trimmed ? "Save the marked part as a new clip" : "Mark a part first (Start here / End here)"}
          onClick={saveTrim}
        >
          {busy === "trim" ? <LoaderCircle size={14} className="spin" /> : <Scissors size={14} />} Save part
        </button>
        <select
          className="input small"
          value={gifSize}
          aria-label="GIF size"
          onChange={(e) => pickGifSize(Number(e.target.value))}
        >
          {GIF_SIZES.map(([h, label]) => (
            <option key={h} value={h}>
              {label}
            </option>
          ))}
        </select>
        <button
          className="btn ghost small"
          disabled={gifTooLong || busy !== null}
          title={
            gifTooLong
              ? `A GIF can be at most ${GIF_MAX_SECONDS}s. Mark a shorter part.`
              : `Make a GIF of the marked part (about ${gifMb} MB) and copy it`
          }
          onClick={makeGif}
        >
          {busy === "gif" ? <LoaderCircle size={14} className="spin" /> : <ImagePlay size={14} />} GIF
        </button>
      </div>
    </div>
  );
}
