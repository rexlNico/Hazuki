import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Check,
  Headphones,
  LoaderCircle,
  Maximize,
  Minimize,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  StepBack,
  StepForward,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import { formatTime } from "../api";

export interface PlayerMarker {
  start: number;
  end: number;
  best?: boolean;
  /** A note marker (drawn as a pin). */
  note?: boolean;
}

/** Resync the separate audio track when it drifts this far (seconds). */
const MAX_DRIFT = 0.2;
const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];
const FRAME = 1 / 60;
const HIDE_AFTER_MS = 2500;
const PREFS_KEY = "hazuki.player";

interface Prefs {
  volume: number;
  muted: boolean;
  rate: number;
}

function loadPrefs(): Prefs {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}");
    return {
      volume: typeof p.volume === "number" ? Math.min(1, Math.max(0, p.volume)) : 1,
      muted: !!p.muted,
      rate: SPEEDS.includes(p.rate) ? p.rate : 1,
    };
  } catch {
    return { volume: 1, muted: false, rate: 1 };
  }
}

function savePrefs(p: Prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    /* private mode etc. */
  }
}

export const isTyping = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName));

/**
 * Video with Hazuki's own controls: scrub bar with highlight marks, frame
 * stepping, speed, volume, fullscreen and keyboard shortcuts.
 */
export default function VideoPlayer(props: {
  src: string;
  videoRef: RefObject<HTMLVideoElement | null>;
  autoPlay?: boolean;
  markers?: PlayerMarker[];
  /** Shown over the video, top left (e.g. the death review banner). */
  overlay?: ReactNode;
  /** Audio tracks to choose from; index 0 is the video's own sound. */
  tracks?: string[];
  /** URL of an audio-only copy of track `i` (made on first use). */
  loadTrack?: (i: number) => Promise<string>;
  onLoadedMetadata?: (duration: number) => void;
  onTimeUpdate?: () => void;
}) {
  const { src, videoRef, markers = [] } = props;
  const box = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const [prefs, setPrefs] = useState(loadPrefs);
  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [hoverX, setHoverX] = useState<number | null>(null);
  const [scrubbing, setScrubbing] = useState(false);
  const [idle, setIdle] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [speedOpen, setSpeedOpen] = useState(false);
  const [flash, setFlash] = useState<{ icon: "play" | "pause"; key: number } | null>(null);
  const hideTimer = useRef<number>(undefined);
  const audio = useRef<HTMLAudioElement>(null);
  const [trackOpen, setTrackOpen] = useState(false);
  const [track, setTrack] = useState(0);
  const [trackSrc, setTrackSrc] = useState<string | null>(null);
  const [trackLoading, setTrackLoading] = useState<number | null>(null);
  const [trackError, setTrackError] = useState<string | null>(null);
  const tracks = props.tracks ?? [];
  /** A separate audio element plays the chosen track; the video stays muted. */
  const external = track > 0 && !!trackSrc;

  const v = () => videoRef.current;

  // Apply volume/speed to the element and remember them.
  useEffect(() => {
    const el = v();
    if (el) {
      el.volume = prefs.volume;
      el.muted = prefs.muted || external;
      el.playbackRate = prefs.rate;
    }
    const a = audio.current;
    if (a) {
      a.volume = prefs.volume;
      a.muted = prefs.muted;
      a.playbackRate = prefs.rate;
    }
    savePrefs(prefs);
  }, [prefs, src, external]); // eslint-disable-line react-hooks/exhaustive-deps

  // A new video (e.g. a clip) brings its own sound.
  useEffect(() => {
    setTrack(0);
    setTrackSrc(null);
    setTrackError(null);
  }, [src]);

  /** Line the separate audio up with the video and match play/pause. */
  const syncAudio = useCallback((force = false) => {
    const el = v();
    const a = audio.current;
    if (!el || !a) return;
    if (force || Math.abs(a.currentTime - el.currentTime) > MAX_DRIFT) a.currentTime = el.currentTime;
    if (el.paused || el.seeking || el.readyState < 3) a.pause();
    else if (a.paused) a.play().catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (external) syncAudio(true);
  }, [external, trackSrc, syncAudio]);

  const pickTrack = async (i: number) => {
    setTrackOpen(false);
    setTrackError(null);
    if (i === 0 || !props.loadTrack) {
      audio.current?.pause();
      setTrack(0);
      setTrackSrc(null);
      return;
    }
    setTrackLoading(i);
    try {
      const url = await props.loadTrack(i);
      setTrackSrc(url);
      setTrack(i);
    } catch (e) {
      setTrackError(String(e));
    } finally {
      setTrackLoading(null);
    }
  };

  // Smooth progress while playing (timeupdate only fires ~4 times a second).
  useEffect(() => {
    if (!playing || scrubbing) return;
    let raf = 0;
    const step = () => {
      const el = v();
      if (el) setTime(el.currentTime);
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing, scrubbing]); // eslint-disable-line react-hooks/exhaustive-deps

  const poke = useCallback(() => {
    setIdle(false);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setIdle(true), HIDE_AFTER_MS);
  }, []);
  useEffect(() => () => window.clearTimeout(hideTimer.current), []);

  const toggle = useCallback(() => {
    const el = v();
    if (!el) return;
    if (el.paused || el.ended) {
      el.play().catch(() => {});
      setFlash({ icon: "play", key: Date.now() });
    } else {
      el.pause();
      setFlash({ icon: "pause", key: Date.now() });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const seekTo = useCallback((t: number) => {
    const el = v();
    if (!el || !Number.isFinite(el.duration)) return;
    el.currentTime = Math.min(el.duration, Math.max(0, t));
    setTime(el.currentTime);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const skip = useCallback((delta: number) => seekTo((v()?.currentTime ?? 0) + delta), [seekTo]);

  const frameStep = useCallback(
    (dir: 1 | -1) => {
      v()?.pause();
      skip(dir * FRAME);
    },
    [skip],
  );

  const toggleFullscreen = useCallback(async () => {
    const win = getCurrentWindow();
    if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => {});
      await win.setFullscreen(false).catch(() => {});
    } else if (box.current) {
      await box.current.requestFullscreen().catch(() => {});
      // Fill the monitor, not just the window.
      await win.setFullscreen(true).catch(() => {});
    }
  }, []);

  useEffect(() => {
    const onChange = () => {
      const on = document.fullscreenElement === box.current;
      setFullscreen(on);
      if (!on) getCurrentWindow().setFullscreen(false).catch(() => {});
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const setVolume = (volume: number) => setPrefs((p) => ({ ...p, volume, muted: volume === 0 }));
  const setRate = (rate: number) => {
    setPrefs((p) => ({ ...p, rate }));
    setSpeedOpen(false);
  };

  // Keyboard shortcuts, unless typing somewhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e.target) || e.ctrlKey || e.altKey || e.metaKey) return;
      const handled = (() => {
        switch (e.key) {
          case " ":
          case "k":
            toggle();
            return true;
          case "ArrowLeft":
            skip(-5);
            return true;
          case "ArrowRight":
            skip(5);
            return true;
          case "j":
            skip(-10);
            return true;
          case "l":
            skip(10);
            return true;
          case ",":
            frameStep(-1);
            return true;
          case ".":
            frameStep(1);
            return true;
          case "ArrowUp":
            setPrefs((p) => ({ ...p, volume: Math.min(1, p.volume + 0.1), muted: false }));
            return true;
          case "ArrowDown":
            setPrefs((p) => ({ ...p, volume: Math.max(0, p.volume - 0.1) }));
            return true;
          case "m":
            setPrefs((p) => ({ ...p, muted: !p.muted }));
            return true;
          case "f":
            toggleFullscreen();
            return true;
          case "<":
          case ">": {
            const i = SPEEDS.indexOf(v()?.playbackRate ?? 1);
            const next = SPEEDS[Math.min(SPEEDS.length - 1, Math.max(0, (i < 0 ? 3 : i) + (e.key === ">" ? 1 : -1)))];
            setPrefs((p) => ({ ...p, rate: next }));
            return true;
          }
        }
        return false;
      })();
      if (handled) {
        e.preventDefault();
        poke();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggle, skip, frameStep, toggleFullscreen, poke]); // eslint-disable-line react-hooks/exhaustive-deps

  // Scrubbing on the progress bar.
  const timeAt = (clientX: number) => {
    const r = bar.current?.getBoundingClientRect();
    if (!r || !duration) return 0;
    return (Math.min(r.width, Math.max(0, clientX - r.left)) / r.width) * duration;
  };
  const onBarDown = (e: React.PointerEvent) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    setScrubbing(true);
    seekTo(timeAt(e.clientX));
  };
  const onBarMove = (e: React.PointerEvent) => {
    const r = bar.current?.getBoundingClientRect();
    if (r) setHoverX(Math.min(r.width, Math.max(0, e.clientX - r.left)));
    if (scrubbing) seekTo(timeAt(e.clientX));
  };
  const onBarUp = () => setScrubbing(false);

  const pct = (t: number) => (duration ? `${(Math.min(duration, Math.max(0, t)) / duration) * 100}%` : "0%");
  const VolumeIcon = prefs.muted || prefs.volume === 0 ? VolumeX : prefs.volume < 0.5 ? Volume1 : Volume2;
  const showControls = !playing || !idle || scrubbing || speedOpen || trackOpen;

  return (
    <div
      ref={box}
      className={`player ${showControls ? "" : "idle"} ${fullscreen ? "fullscreen" : ""}`}
      onPointerMove={poke}
      onPointerLeave={() => playing && setIdle(true)}
    >
      <video
        key={src}
        ref={videoRef}
        className="player-video"
        src={src}
        autoPlay={props.autoPlay}
        preload="metadata"
        onClick={toggle}
        onDoubleClick={toggleFullscreen}
        onPlay={() => {
          setPlaying(true);
          poke();
        }}
        onPause={() => {
          setPlaying(false);
          if (external) syncAudio();
        }}
        onWaiting={() => {
          setWaiting(true);
          if (external) audio.current?.pause();
        }}
        onPlaying={() => {
          setWaiting(false);
          if (external) syncAudio(true);
        }}
        onCanPlay={() => setWaiting(false)}
        onSeeking={() => external && syncAudio(true)}
        onSeeked={() => {
          setWaiting(false);
          if (external) syncAudio(true);
        }}
        onLoadedMetadata={(e) => {
          const el = e.currentTarget;
          setDuration(el.duration);
          el.volume = prefs.volume;
          el.muted = prefs.muted || external;
          el.playbackRate = prefs.rate;
          props.onLoadedMetadata?.(el.duration);
        }}
        onTimeUpdate={(e) => {
          if (!playing) setTime(e.currentTarget.currentTime);
          if (external) syncAudio();
          props.onTimeUpdate?.();
        }}
        onProgress={(e) => {
          const el = e.currentTarget;
          const t = el.currentTime;
          for (let i = 0; i < el.buffered.length; i++) {
            if (el.buffered.start(i) <= t + 0.5 && el.buffered.end(i) >= t) return setBuffered(el.buffered.end(i));
          }
        }}
        onRateChange={(e) => {
          const rate = e.currentTarget.playbackRate;
          if (audio.current) audio.current.playbackRate = rate;
          if (rate !== prefs.rate && SPEEDS.includes(rate)) setPrefs((p) => ({ ...p, rate }));
        }}
      />

      {external && trackSrc && (
        <audio
          ref={audio}
          src={trackSrc}
          preload="auto"
          onLoadedMetadata={(e) => {
            const a = e.currentTarget;
            a.volume = prefs.volume;
            a.muted = prefs.muted;
            a.playbackRate = v()?.playbackRate ?? prefs.rate;
            syncAudio(true);
          }}
        />
      )}

      {props.overlay && <div className="player-overlay">{props.overlay}</div>}

      {waiting && (
        <div className="player-center" aria-hidden>
          <LoaderCircle size={38} className="spin" />
        </div>
      )}
      {flash && !waiting && (
        <div key={flash.key} className="player-center flash" aria-hidden onAnimationEnd={() => setFlash(null)}>
          {flash.icon === "play" ? <Play size={30} /> : <Pause size={30} />}
        </div>
      )}

      <div className="player-controls-bar" onDoubleClick={(e) => e.stopPropagation()}>
        <div
          ref={bar}
          className={`player-progress ${scrubbing ? "scrubbing" : ""}`}
          onPointerDown={onBarDown}
          onPointerMove={onBarMove}
          onPointerUp={onBarUp}
          onPointerCancel={onBarUp}
          onPointerLeave={() => setHoverX(null)}
          role="slider"
          aria-label="Seek"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(time)}
        >
          <div className="player-rail">
            <span className="player-buffered" style={{ width: pct(buffered) }} />
            {markers.map((m, i) => (
              <span
                key={i}
                className={`player-mark ${m.best ? "best" : ""} ${m.note ? "note" : ""}`}
                style={{ left: pct(m.start), width: `max(3px, calc(${pct(m.end)} - ${pct(m.start)}))` }}
              />
            ))}
            <span className="player-played" style={{ width: pct(time) }} />
          </div>
          <span className="player-thumb" style={{ left: pct(time) }} />
          {hoverX != null && duration > 0 && bar.current && (
            <span
              className="player-hover-time num"
              style={{ left: Math.min(bar.current.clientWidth - 24, Math.max(24, hoverX)) }}
            >
              {formatTime((hoverX / bar.current.clientWidth) * duration)}
            </span>
          )}
        </div>

        <div className="player-buttons">
          <button className="player-btn" title={playing ? "Pause (Space)" : "Play (Space)"} onClick={toggle}>
            {playing ? <Pause size={18} /> : <Play size={18} />}
          </button>
          <button className="player-btn" title="Back 10 s (J)" onClick={() => skip(-10)}>
            <RotateCcw size={16} />
          </button>
          <button className="player-btn" title="Forward 10 s (L)" onClick={() => skip(10)}>
            <RotateCw size={16} />
          </button>
          <button className="player-btn" title="Previous frame (,)" onClick={() => frameStep(-1)}>
            <StepBack size={16} />
          </button>
          <button className="player-btn" title="Next frame (.)" onClick={() => frameStep(1)}>
            <StepForward size={16} />
          </button>

          <div className="player-volume">
            <button
              className="player-btn"
              title={prefs.muted ? "Unmute (M)" : "Mute (M)"}
              onClick={() => setPrefs((p) => ({ ...p, muted: !p.muted, volume: p.volume || 0.5 }))}
            >
              <VolumeIcon size={17} />
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={prefs.muted ? 0 : prefs.volume}
              onChange={(e) => setVolume(Number(e.target.value))}
              aria-label="Volume"
              style={{ "--fill": `${(prefs.muted ? 0 : prefs.volume) * 100}%` } as React.CSSProperties}
            />
          </div>

          <span className="player-time num">
            {formatTime(time)} <span className="dim">/ {formatTime(duration)}</span>
          </span>

          <span className="player-spacer" />

          {trackError && (
            <span className="player-error" title={trackError}>
              Couldn't switch audio
            </span>
          )}
          {tracks.length > 1 && (
            <div className="player-speed">
              <button
                className={`player-btn text ${track > 0 ? "on" : ""}`}
                title="Audio track"
                aria-expanded={trackOpen}
                onClick={() => {
                  setTrackOpen((o) => !o);
                  setSpeedOpen(false);
                }}
              >
                {trackLoading != null ? <LoaderCircle size={15} className="spin" /> : <Headphones size={16} />}
                <span className="player-track-name">{tracks[track]}</span>
              </button>
              {trackOpen && (
                <ul className="player-menu wide" role="menu">
                  {tracks.map((name, i) => (
                    <li key={i}>
                      <button
                        className={i === track ? "active" : ""}
                        role="menuitemradio"
                        aria-checked={i === track}
                        disabled={trackLoading != null}
                        onClick={() => pickTrack(i)}
                      >
                        <span className="menu-check">{i === track && <Check size={13} />}</span>
                        {name}
                        {trackLoading === i && <LoaderCircle size={12} className="spin" />}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="player-speed">
            <button
              className={`player-btn text ${prefs.rate !== 1 ? "on" : ""}`}
              title="Playback speed (< >)"
              aria-expanded={speedOpen}
              onClick={() => {
                setSpeedOpen((o) => !o);
                setTrackOpen(false);
              }}
            >
              {prefs.rate}×
            </button>
            {speedOpen && (
              <ul className="player-menu" role="menu">
                {SPEEDS.map((s) => (
                  <li key={s}>
                    <button className={s === prefs.rate ? "active" : ""} role="menuitemradio" aria-checked={s === prefs.rate} onClick={() => setRate(s)}>
                      {s === 1 ? "Normal" : `${s}×`}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <button className="player-btn" title={fullscreen ? "Exit fullscreen (F)" : "Fullscreen (F)"} onClick={toggleFullscreen}>
            {fullscreen ? <Minimize size={17} /> : <Maximize size={17} />}
          </button>
        </div>
      </div>
    </div>
  );
}
