import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Maximize2, ZoomIn, ZoomOut } from "lucide-react";
import { MomentIcon } from "./Icons";
import { formatTime, type Moment } from "../api";

interface Span {
  start: number;
  end: number;
  best?: boolean;
}

/** Marker diameter plus a small gap. */
const MARKER_PX = 22;
const MAX_LANES = 3;
const LANE_PX = 24;
/** Zoom steps; the largest shows about a minute across the view. */
const ZOOM_STEP = 1.5;
const TICK_STEPS = [5, 10, 15, 30, 60, 120, 300, 600, 900];
const MIN_TICK_PX = 64;
/** Shortest clip range the handles allow, in seconds. */
const MIN_RANGE = 1;
/** Don't auto-follow the playhead right after the user scrolled. */
const FOLLOW_PAUSE_MS = 3000;

/** Put markers into rows so none overlap (up to MAX_LANES rows). */
function assignLanes(xs: number[]): number[] {
  const order = xs.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]);
  const laneEnd: number[] = [];
  const lanes = new Array<number>(xs.length).fill(0);
  for (const [x, i] of order) {
    let lane = laneEnd.findIndex((end) => x - end >= MARKER_PX);
    if (lane === -1) {
      if (laneEnd.length < MAX_LANES) lane = laneEnd.length;
      // All rows busy: use the one that frees up first (markers overlap a bit).
      else lane = laneEnd.indexOf(Math.min(...laneEnd));
    }
    laneEnd[lane] = x;
    lanes[i] = lane;
  }
  return lanes;
}

export default function Timeline(props: {
  duration: number;
  time: number;
  highlights: Span[];
  moments: Moment[];
  range: Span | null;
  /** Note markers (video seconds). */
  notes?: { time: number; text: string }[];
  onSeek: (t: number) => void;
  /** Makes the clip range's ends draggable. */
  onRangeChange?: (r: Span) => void;
}) {
  const { duration, time, highlights, moments, range, notes = [], onSeek, onRangeChange } = props;
  const scroller = useRef<HTMLDivElement>(null);
  const [viewWidth, setViewWidth] = useState(0);
  const [zoom, setZoom] = useState(1);
  /** Time and screen offset to keep in place across a zoom change. */
  const anchor = useRef<{ t: number; offset: number } | null>(null);
  const lastUserScroll = useRef(0);
  const programmatic = useRef(false);

  const maxZoom = Math.max(1, Math.min(60, duration / 60));
  const width = viewWidth * zoom;
  const x = (t: number) => (Math.min(duration, Math.max(0, t)) / duration) * width;

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setViewWidth(e.contentRect.width));
    ro.observe(el);
    setViewWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const setZoomAround = (next: number, t: number, offset: number) => {
    const z = Math.min(maxZoom, Math.max(1, next));
    if (z === zoom) return;
    anchor.current = { t, offset };
    setZoom(z);
  };

  // Keep the anchored moment under the cursor (or the playhead) after zooming.
  useLayoutEffect(() => {
    const el = scroller.current;
    const a = anchor.current;
    if (!el || !a) return;
    anchor.current = null;
    programmatic.current = true;
    el.scrollLeft = (a.t / duration) * width - a.offset;
  }, [zoom, width, duration]);

  // Ctrl + wheel zooms around the cursor; the wheel scrolls sideways when zoomed in.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const rect = el.getBoundingClientRect();
      const offset = e.clientX - rect.left;
      if (e.ctrlKey) {
        e.preventDefault();
        const t = ((el.scrollLeft + offset) / (viewWidth * zoom)) * duration;
        setZoomAround(zoom * (e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP), t, offset);
      } else if (zoom > 1 && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        el.scrollLeft += e.deltaY;
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  });

  // Follow the playhead while playing, unless the user is looking elsewhere.
  useEffect(() => {
    const el = scroller.current;
    if (!el || zoom === 1 || Date.now() - lastUserScroll.current < FOLLOW_PAUSE_MS) return;
    const px = x(time);
    if (px < el.scrollLeft || px > el.scrollLeft + el.clientWidth - 24) {
      programmatic.current = true;
      el.scrollLeft = px - el.clientWidth * 0.1;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [time, zoom, width]);

  const zoomButton = (factor: number) => {
    const el = scroller.current;
    if (!el) return;
    // Zoom around the playhead if it's in view, else around the middle.
    const px = x(time) - el.scrollLeft;
    const offset = px >= 0 && px <= el.clientWidth ? px : el.clientWidth / 2;
    const t = ((el.scrollLeft + offset) / width) * duration;
    setZoomAround(factor === 0 ? 1 : zoom * factor, t, offset);
  };

  const xs = useMemo(
    // Kept a half icon inside the ends, so none sticks out (that made a scrollbar).
    () =>
      moments.map((m) =>
        Math.min(width - MARKER_PX / 2, Math.max(MARKER_PX / 2, (Math.min(duration, Math.max(0, m.videoTime)) / duration) * width)),
      ),
    [moments, duration, width],
  );
  const lanes = useMemo(() => assignLanes(xs), [xs]);
  const laneCount = Math.max(1, ...lanes.map((l) => l + 1));
  const trackHeight = Math.max(40, laneCount * LANE_PX + 12);
  // Rows of dots, centred in the track.
  const laneTop = (trackHeight - laneCount * LANE_PX) / 2;

  const tickStep = TICK_STEPS.find((s) => (s / duration) * width >= MIN_TICK_PX) ?? 1800;
  const ticks: number[] = [];
  // Leave out a label that would stick out past the end.
  for (let t = 0; t <= duration && width > 0; t += tickStep) if (x(t) <= width - 36) ticks.push(t);

  const onClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    onSeek(((e.clientX - rect.left) / rect.width) * duration);
  };

  const span = (r: Span) => ({ left: x(r.start), width: Math.max(2, x(r.end) - x(r.start)) });

  /** Drag one end of the clip range; the video follows so the frame shows. */
  const dragEnd = (which: "start" | "end") => (e: React.PointerEvent<HTMLSpanElement>) => {
    if (!range || !onRangeChange || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const handle = e.currentTarget;
    const track = handle.closest(".timeline") as HTMLElement | null;
    if (!track) return;
    handle.setPointerCapture(e.pointerId);
    let current = { start: range.start, end: range.end };
    const move = (ev: PointerEvent) => {
      const rect = track.getBoundingClientRect();
      const t = Math.min(duration, Math.max(0, ((ev.clientX - rect.left) / rect.width) * duration));
      current =
        which === "start"
          ? { start: Math.min(t, current.end - MIN_RANGE), end: current.end }
          : { start: current.start, end: Math.max(t, current.start + MIN_RANGE) };
      onRangeChange(current);
      onSeek(current[which]);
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

  return (
    <div className="timeline-wrap">
      <div
        className={`timeline-scroll ${zoom <= 1.001 ? "fit" : ""}`}
        ref={scroller}
        onScroll={() => {
          if (programmatic.current) programmatic.current = false;
          else lastUserScroll.current = Date.now();
        }}
      >
        <div
          className="timeline"
          style={{ width: width || "100%", height: trackHeight }}
          onClick={onClick}
          role="slider"
          aria-label="Recording timeline"
          aria-valuenow={Math.round(time)}
          aria-valuemax={Math.round(duration)}
        >
          <div className="timeline-track" style={{ height: trackHeight }}>
            {highlights.map((h, i) => (
              <span key={i} className={`segment ${h.best ? "best" : ""}`} style={span(h)} />
            ))}
            {range && <span className="segment edit-range" style={span(range)} />}
            {range &&
              onRangeChange &&
              (["start", "end"] as const).map((which) => (
                <span
                  key={which}
                  className={`range-handle ${which}`}
                  style={{ left: x(range[which]) }}
                  role="slider"
                  aria-label={which === "start" ? "Clip start" : "Clip end"}
                  aria-valuenow={Math.round(range[which])}
                  title={`${which === "start" ? "Clip start" : "Clip end"} ${formatTime(range[which])} (drag to move)`}
                  onPointerDown={dragEnd(which)}
                  onClick={(e) => e.stopPropagation()}
                />
              ))}
            {notes.map((n, i) => (
              <button
                key={`n${i}`}
                className="note-pin"
                style={{ left: x(n.time) }}
                title={`${formatTime(n.time)} · ${n.text || "Marker"}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onSeek(Math.max(0, n.time - 3));
                }}
              />
            ))}
            {moments.map((m, i) => (
              <button
                key={i}
                className={`marker ${m.kind}`}
                style={{ left: xs[i], top: laneTop + lanes[i] * LANE_PX + LANE_PX / 2 }}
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
          </div>
          <div className="timeline-axis">
            {ticks.map((t) => (
              <span key={t} className="tick" style={{ left: x(t) }}>
                {formatTime(t)}
              </span>
            ))}
          </div>
          <span className="playhead" style={{ left: x(time), height: trackHeight + 6 }} />
        </div>
      </div>
      <div className="timeline-zoom">
        <button className="icon-btn" title="Zoom out" onClick={() => zoomButton(1 / ZOOM_STEP)} disabled={zoom <= 1}>
          <ZoomOut size={15} />
        </button>
        <span className="muted small num zoom-level" title="Ctrl + mouse wheel zooms too">
          {zoom < 1.05 ? "Fit" : `${zoom.toFixed(1)}×`}
        </span>
        <button className="icon-btn" title="Zoom in" onClick={() => zoomButton(ZOOM_STEP)} disabled={zoom >= maxZoom}>
          <ZoomIn size={15} />
        </button>
        <button className="icon-btn" title="Fit whole game" onClick={() => zoomButton(0)} disabled={zoom <= 1}>
          <Maximize2 size={14} />
        </button>
      </div>
    </div>
  );
}
