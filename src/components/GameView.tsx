import { useEffect, useMemo, useRef, useState } from "react";
import {
  formatTime,
  getGame,
  queueName,
  videoSrc,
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

export default function GameView({ id, onBack }: { id: string; onBack: () => void }) {
  const [detail, setDetail] = useState<GameDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getGame(id).then(setDetail).catch((e) => setError(String(e)));
  }, [id]);

  return (
    <main className="app">
      <header className="app-header">
        <button className="btn ghost" onClick={onBack}>
          ← Library
        </button>
        {detail && <GameTitle detail={detail} />}
      </header>
      {error && <p className="error">Could not load game: {error}</p>}
      {detail && <GameBody detail={detail} />}
    </main>
  );
}

function GameTitle({ detail: { record: r } }: { detail: GameDetail }) {
  return (
    <div className="game-title">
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

function GameBody({ detail }: { detail: GameDetail }) {
  const video = useRef<HTMLVideoElement>(null);
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const [highlightsOnly, setHighlightsOnly] = useState(false);
  const { highlights } = detail;

  const moments = useMemo(() => highlights.flatMap((h) => h.moments), [highlights]);
  const current = highlights.findIndex((h) => time >= h.start && time < h.end);

  const seek = (t: number) => {
    if (video.current) {
      video.current.currentTime = t;
      video.current.play().catch(() => {});
    }
  };

  const jump = (dir: 1 | -1) => {
    const list = dir === 1 ? highlights : [...highlights].reverse();
    // Small tolerance so "previous" from inside a highlight goes to the one before.
    const target = list.find((h) => (dir === 1 ? h.start > time + 0.5 : h.start < time - 1));
    if (target) seek(target.start);
  };

  const onTimeUpdate = () => {
    const v = video.current;
    if (!v) return;
    setTime(v.currentTime);
    if (!highlightsOnly || v.paused || highlights.length === 0) return;
    // Outside any highlight: skip ahead to the next one, or stop at the end.
    if (!highlights.some((h) => v.currentTime >= h.start && v.currentTime < h.end)) {
      const next = highlights.find((h) => h.start > v.currentTime);
      if (next) v.currentTime = next.start;
      else v.pause();
    }
  };

  return (
    <div className="game-layout">
      <section className="player-col">
        {detail.videoPath ? (
          <video
            ref={video}
            className="video"
            src={videoSrc(detail.videoPath)}
            controls
            preload="metadata"
            onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
            onTimeUpdate={onTimeUpdate}
          />
        ) : (
          <div className="video placeholder muted">No video was recorded for this game.</div>
        )}

        {duration > 0 && (
          <Timeline
            duration={duration}
            time={time}
            highlights={highlights}
            moments={moments}
            onSeek={seek}
          />
        )}

        {detail.videoPath && highlights.length > 0 && (
          <div className="player-controls">
            <button className="btn" onClick={() => jump(-1)}>
              ‹ Previous
            </button>
            <button className="btn" onClick={() => jump(1)}>
              Next highlight ›
            </button>
            <label className="toggle">
              <input
                type="checkbox"
                checked={highlightsOnly}
                onChange={(e) => setHighlightsOnly(e.target.checked)}
              />
              Play highlights only
            </label>
          </div>
        )}

        <HighlightList highlights={highlights} current={current} onSeek={seek} canSeek={!!detail.videoPath} />
      </section>

      <StatsPanel detail={detail} />
    </div>
  );
}

function Timeline(props: {
  duration: number;
  time: number;
  highlights: Highlight[];
  moments: Moment[];
  onSeek: (t: number) => void;
}) {
  const { duration, time, highlights, moments, onSeek } = props;
  const pct = (t: number) => `${Math.min(100, Math.max(0, (t / duration) * 100))}%`;

  const onClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    onSeek(((e.clientX - rect.left) / rect.width) * duration);
  };

  return (
    <div className="timeline" onClick={onClick} role="slider" aria-valuenow={time} aria-valuemax={duration}>
      {highlights.map((h, i) => (
        <span
          key={i}
          className="segment"
          style={{ left: pct(h.start), width: `calc(${pct(h.end)} - ${pct(h.start)})` }}
        />
      ))}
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
        />
      ))}
      <span className="playhead" style={{ left: pct(time) }} />
    </div>
  );
}

function HighlightList(props: {
  highlights: Highlight[];
  current: number;
  canSeek: boolean;
  onSeek: (t: number) => void;
}) {
  const { highlights, current, canSeek, onSeek } = props;
  if (highlights.length === 0) {
    return <p className="muted card">No highlights in this game.</p>;
  }
  return (
    <section className="card">
      <h2>Highlights</h2>
      <ul className="highlights">
        {highlights.map((h, i) => (
          <li key={i}>
            <button
              className={`highlight-row ${i === current ? "active" : ""}`}
              onClick={() => onSeek(h.start)}
              disabled={!canSeek}
            >
              <span className="time">{formatTime(h.moments[0].gameTime)}</span>
              <span className="highlight-label">{h.label}</span>
              <span className="kinds">
                {[...new Set(h.moments.map((m) => m.kind))].map((k) => (
                  <span key={k} className={`chip ${k}`}>
                    {KIND_LABEL[k]}
                  </span>
                ))}
              </span>
              <span className="muted num">{Math.round(h.end - h.start)}s</span>
            </button>
          </li>
        ))}
      </ul>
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
    <aside className="stats-col">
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
          <ul className="tags">
            {items.map((i) => (
              <li key={i.slot}>{i.displayName}</li>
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
    </aside>
  );
}
