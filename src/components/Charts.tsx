import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** Width of an element, kept up to date (charts draw at real pixel size). */
function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.floor(e.contentRect.width)));
    ro.observe(el);
    setWidth(Math.floor(el.getBoundingClientRect().width));
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

/** Round axis maximum and tick step for `max`. */
function niceScale(max: number, ticks = 4) {
  if (!(max > 0)) return { max: 1, step: 0.25 };
  const raw = max / ticks;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  return { max: Math.ceil(max / step) * step, step };
}

/** Bar with rounded top corners, anchored to the baseline. */
function barPath(x: number, y: number, w: number, h: number, r = 4) {
  if (h <= 0) return "";
  const rr = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
}

export interface Tip {
  x: number;
  y: number;
  content: ReactNode;
}

function Tooltip({ tip, width }: { tip: Tip | null; width: number }) {
  if (!tip) return null;
  const left = Math.min(Math.max(tip.x, 90), width - 90);
  return (
    <div className="chart-tip" style={{ left, top: tip.y }}>
      {tip.content}
    </div>
  );
}

const PAD = { top: 12, right: 12, bottom: 24, left: 40 };

/* ------------------------------------------------------------------ */

export interface LinePoint {
  value: number;
  label: string;
  tip: ReactNode;
}

/** Single-series line on a 0–100 % axis with a dashed 50 % reference. */
export function PercentLine({ points, height = 180 }: { points: LinePoint[]; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const w = width - PAD.left - PAD.right;
  const h = height - PAD.top - PAD.bottom;
  const x = (i: number) => PAD.left + (points.length < 2 ? w / 2 : (i / (points.length - 1)) * w);
  const y = (v: number) => PAD.top + h - v * h;
  const d = points.map((p, i) => `${i ? "L" : "M"}${x(i)},${y(p.value)}`).join("");
  const area = points.length > 1 ? `${d}L${x(points.length - 1)},${y(0)}L${x(0)},${y(0)}Z` : "";

  const onMove = (e: React.PointerEvent) => {
    const r = (e.currentTarget as SVGElement).getBoundingClientRect();
    const rel = (e.clientX - r.left - PAD.left) / Math.max(1, w);
    setHover(Math.round(Math.min(1, Math.max(0, rel)) * (points.length - 1)));
  };

  return (
    <div className="chart" ref={ref}>
      {width > 0 && (
        <svg width={width} height={height} onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
          <defs>
            <linearGradient id="wr-fill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="var(--accent)" stopOpacity="0.22" />
              <stop offset="1" stopColor="var(--accent)" stopOpacity="0" />
            </linearGradient>
          </defs>
          {[0, 0.25, 0.5, 0.75, 1].map((t) => (
            <g key={t}>
              <line
                className={t === 0.5 ? "ref-line" : "grid-line"}
                x1={PAD.left}
                x2={PAD.left + w}
                y1={y(t)}
                y2={y(t)}
              />
              <text className="axis-label" x={PAD.left - 8} y={y(t)} dy="0.32em" textAnchor="end">
                {t * 100}%
              </text>
            </g>
          ))}
          {points.length > 0 && (
            <>
              <text className="axis-label" x={x(0)} y={height - 6} textAnchor="start">
                {points[0].label}
              </text>
              {points.length > 1 && (
                <text className="axis-label" x={x(points.length - 1)} y={height - 6} textAnchor="end">
                  {points[points.length - 1].label}
                </text>
              )}
            </>
          )}
          {area && <path d={area} fill="url(#wr-fill)" />}
          <path d={d} className="series-line" />
          {hover != null && points[hover] && (
            <>
              <line className="crosshair" x1={x(hover)} x2={x(hover)} y1={PAD.top} y2={PAD.top + h} />
              <circle className="series-dot" cx={x(hover)} cy={y(points[hover].value)} r={4.5} />
            </>
          )}
          {points.length > 0 && hover == null && (
            <circle className="series-dot" cx={x(points.length - 1)} cy={y(points[points.length - 1].value)} r={4} />
          )}
        </svg>
      )}
      <Tooltip
        width={width}
        tip={hover != null && points[hover] ? { x: x(hover), y: y(points[hover].value) - 12, content: points[hover].tip } : null}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ */

export interface RankPoint {
  /** `rankScore` of the standing. */
  value: number;
  label: string;
  /** `win` / `loss` (LP went up / down) or `unknown`. */
  kind: string;
  tip: ReactNode;
}

/**
 * LP over time on a rank axis. Grid lines mark divisions, labelled with
 * `axisLabel`; dots show whether that step was a win or a loss.
 */
export function RankLine({
  points,
  axisLabel,
  height = 200,
}: {
  points: RankPoint[];
  axisLabel: (score: number) => string;
  height?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const pad = { ...PAD, left: 78 };
  const w = width - pad.left - pad.right;
  const h = height - pad.top - pad.bottom;
  const values = points.map((p) => p.value);
  const lo = Math.floor((Math.min(...values) - 25) / 100) * 100;
  const hi = Math.max(lo + 100, Math.ceil((Math.max(...values) + 25) / 100) * 100);
  // Divisions when the range is small, whole tiers when it's large.
  const step = hi - lo > 800 ? 400 : 100;
  const ticks: number[] = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi; t += step) ticks.push(t);
  const x = (i: number) => pad.left + (points.length < 2 ? w / 2 : (i / (points.length - 1)) * w);
  const y = (v: number) => pad.top + h - ((v - lo) / (hi - lo)) * h;
  const d = points.map((p, i) => `${i ? "L" : "M"}${x(i)},${y(p.value)}`).join("");

  const onMove = (e: React.PointerEvent) => {
    const r = (e.currentTarget as SVGElement).getBoundingClientRect();
    const rel = (e.clientX - r.left - pad.left) / Math.max(1, w);
    setHover(Math.round(Math.min(1, Math.max(0, rel)) * (points.length - 1)));
  };

  return (
    <div className="chart" ref={ref}>
      {width > 0 && (
        <svg width={width} height={height} onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
          {ticks.map((t) => (
            <g key={t}>
              <line className={t % 400 === 0 ? "ref-line" : "grid-line"} x1={pad.left} x2={pad.left + w} y1={y(t)} y2={y(t)} />
              <text className="axis-label" x={pad.left - 8} y={y(t)} dy="0.32em" textAnchor="end">
                {axisLabel(t)}
              </text>
            </g>
          ))}
          {points.length > 0 && (
            <>
              <text className="axis-label" x={x(0)} y={height - 6} textAnchor="start">
                {points[0].label}
              </text>
              {points.length > 1 && (
                <text className="axis-label" x={x(points.length - 1)} y={height - 6} textAnchor="end">
                  {points[points.length - 1].label}
                </text>
              )}
            </>
          )}
          <path d={d} className="series-line" />
          {points.length <= 60 &&
            points.map((p, i) => <circle key={i} className={`rank-dot ${p.kind}`} cx={x(i)} cy={y(p.value)} r={3} />)}
          {hover != null && points[hover] && (
            <>
              <line className="crosshair" x1={x(hover)} x2={x(hover)} y1={pad.top} y2={pad.top + h} />
              <circle className={`rank-dot ${points[hover].kind} hover`} cx={x(hover)} cy={y(points[hover].value)} r={5} />
            </>
          )}
        </svg>
      )}
      <Tooltip
        width={width}
        tip={hover != null && points[hover] ? { x: x(hover), y: y(points[hover].value) - 12, content: points[hover].tip } : null}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ */

export interface Bar {
  key: string;
  value: number;
  /** CSS class for the fill (`win`, `loss`, `unknown`). */
  kind: string;
  tip: ReactNode;
}

/** One bar per game, with a dashed average line. */
export function GameBars({
  bars,
  format,
  onSelect,
  height = 200,
}: {
  bars: Bar[];
  format: (v: number) => string;
  onSelect?: (key: string) => void;
  height?: number;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const w = width - PAD.left - PAD.right;
  const h = height - PAD.top - PAD.bottom;
  const scale = niceScale(Math.max(0, ...bars.map((b) => b.value)));
  const band = w / Math.max(1, bars.length);
  const barW = Math.max(2, Math.min(28, band - 2));
  const y = (v: number) => PAD.top + h - (v / scale.max) * h;
  const avg = bars.length ? bars.reduce((s, b) => s + b.value, 0) / bars.length : 0;
  const ticks: number[] = [];
  for (let t = 0; t <= scale.max + 1e-9; t += scale.step) ticks.push(t);

  return (
    <div className="chart" ref={ref}>
      {width > 0 && (
        <svg width={width} height={height} onPointerLeave={() => setHover(null)}>
          {ticks.map((t) => (
            <g key={t}>
              <line className="grid-line" x1={PAD.left} x2={PAD.left + w} y1={y(t)} y2={y(t)} />
              <text className="axis-label" x={PAD.left - 8} y={y(t)} dy="0.32em" textAnchor="end">
                {format(t)}
              </text>
            </g>
          ))}
          {bars.map((b, i) => {
            const bx = PAD.left + i * band + (band - barW) / 2;
            return (
              <g
                key={b.key}
                className={`bar-hit ${hover === i ? "hover" : ""} ${onSelect ? "clickable" : ""}`}
                onPointerEnter={() => setHover(i)}
                onClick={() => onSelect?.(b.key)}
              >
                <rect x={PAD.left + i * band} y={PAD.top} width={band} height={h} fill="transparent" />
                <path className={`bar ${b.kind}`} d={barPath(bx, y(b.value), barW, PAD.top + h - y(b.value))} />
              </g>
            );
          })}
          {bars.length > 1 && (
            <g className="avg">
              <line className="ref-line" x1={PAD.left} x2={PAD.left + w} y1={y(avg)} y2={y(avg)} />
              <text className="axis-label strong" x={PAD.left + w} y={y(avg) - 5} textAnchor="end">
                avg {format(avg)}
              </text>
            </g>
          )}
          <text className="axis-label" x={PAD.left} y={height - 6}>
            older
          </text>
          <text className="axis-label" x={PAD.left + w} y={height - 6} textAnchor="end">
            newer
          </text>
        </svg>
      )}
      <Tooltip
        width={width}
        tip={
          hover != null && bars[hover]
            ? { x: PAD.left + (hover + 0.5) * band, y: y(bars[hover].value) - 10, content: bars[hover].tip }
            : null
        }
      />
    </div>
  );
}

/* ------------------------------------------------------------------ */

export interface StackDay {
  label: string;
  short: string;
  wins: number;
  losses: number;
  other: number;
}

/** Games per day, stacked by result. */
export function ActivityBars({ days, height = 160 }: { days: StackDay[]; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const pad = { ...PAD, left: 28 };
  const w = width - pad.left - pad.right;
  const h = height - pad.top - pad.bottom;
  const scale = niceScale(Math.max(1, ...days.map((d) => d.wins + d.losses + d.other)), 3);
  const step = Math.max(1, scale.step);
  const max = Math.ceil(scale.max / step) * step;
  const band = w / Math.max(1, days.length);
  const barW = Math.max(2, Math.min(18, band - 3));
  const px = (v: number) => (v / max) * h;
  const ticks: number[] = [];
  for (let t = 0; t <= max; t += step) ticks.push(t);
  const labelEvery = Math.ceil(days.length / Math.max(1, Math.floor(w / 56)));

  return (
    <div className="chart" ref={ref}>
      {width > 0 && (
        <svg width={width} height={height} onPointerLeave={() => setHover(null)}>
          {ticks.map((t) => (
            <g key={t}>
              <line className="grid-line" x1={pad.left} x2={pad.left + w} y1={pad.top + h - px(t)} y2={pad.top + h - px(t)} />
              <text className="axis-label" x={pad.left - 8} y={pad.top + h - px(t)} dy="0.32em" textAnchor="end">
                {t}
              </text>
            </g>
          ))}
          {days.map((d, i) => {
            const bx = pad.left + i * band + (band - barW) / 2;
            let base = pad.top + h;
            const segs = (
              [
                ["win", d.wins],
                ["loss", d.losses],
                ["unknown", d.other],
              ] as const
            ).filter(([, n]) => n > 0);
            return (
              <g key={d.label} className={`bar-hit ${hover === i ? "hover" : ""}`} onPointerEnter={() => setHover(i)}>
                <rect x={pad.left + i * band} y={pad.top} width={band} height={h} fill="transparent" />
                {segs.map(([kind, n], j) => {
                  const sh = px(n);
                  const top = j === segs.length - 1;
                  // 2px surface gap between stacked segments.
                  const gap = j > 0 ? 2 : 0;
                  const el = top ? (
                    <path key={kind} className={`bar ${kind}`} d={barPath(bx, base - sh + gap, barW, sh - gap)} />
                  ) : (
                    <rect key={kind} className={`bar ${kind}`} x={bx} y={base - sh + gap} width={barW} height={Math.max(0, sh - gap)} />
                  );
                  base -= sh;
                  return el;
                })}
                {i % labelEvery === 0 && (
                  <text className="axis-label" x={pad.left + (i + 0.5) * band} y={height - 6} textAnchor="middle">
                    {d.short}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      )}
      <Tooltip
        width={width}
        tip={
          hover != null && days[hover]
            ? {
                x: pad.left + (hover + 0.5) * band,
                y: pad.top + h - px(days[hover].wins + days[hover].losses + days[hover].other) - 10,
                content: (
                  <>
                    <strong>
                      {days[hover].wins + days[hover].losses + days[hover].other} game
                      {days[hover].wins + days[hover].losses + days[hover].other === 1 ? "" : "s"}
                    </strong>
                    <span>
                      {days[hover].wins}W {days[hover].losses}L
                    </span>
                    <span className="muted">{days[hover].label}</span>
                  </>
                ),
              }
            : null
        }
      />
    </div>
  );
}
