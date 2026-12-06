import { useMemo, useState } from "react";
import { POSITIONS, type GameStats } from "../api";
import { ChampionIcon } from "./Icons";

const pct = (v: number | null) => (v == null ? "—" : `${Math.round(v * 100)}%`);
const avg = (sum: number, n: number) => (n ? sum / n : null);
const fixed = (v: number | null, digits = 1) => (v == null ? "—" : v.toFixed(digits));

/** Rows in the vision table. */
const VISION_ROWS = 6;

type VisionGroup = "role" | "champion";

interface VisionTotals {
  games: number;
  vision: number;
  minutes: number;
  placed: number;
  killed: number;
  control: number;
}

const emptyVision = (): VisionTotals => ({ games: 0, vision: 0, minutes: 0, placed: 0, killed: 0, control: 0 });

/** Vision score per minute and wards per game, by role or champion. */
export function VisionCard({ games }: { games: GameStats[] }) {
  const [group, setGroup] = useState<VisionGroup>("role");

  const { all, rows } = useMemo(() => {
    const all = emptyVision();
    const map = new Map<string, VisionTotals>();
    for (const g of games) {
      // Ward counts only come with the end-of-game stats.
      if (g.wardsPlaced == null || g.vision == null || !g.duration) continue;
      const key = group === "role" ? g.position : g.champion;
      const add = (t: VisionTotals) => {
        t.games++;
        t.vision += g.vision!;
        t.minutes += g.duration! / 60;
        t.placed += g.wardsPlaced!;
        t.killed += g.wardsKilled ?? 0;
        t.control += g.controlWards ?? 0;
      };
      add(all);
      if (key) {
        const t = map.get(key) ?? emptyVision();
        add(t);
        map.set(key, t);
      }
    }
    const rows = [...map.entries()].sort((a, b) => b[1].games - a[1].games).slice(0, VISION_ROWS);
    return { all, rows };
  }, [games, group]);

  if (all.games === 0) return null;
  const perMin = (t: VisionTotals) => (t.minutes ? t.vision / t.minutes : null);

  return (
    <section className="card">
      <div className="chart-head">
        <h2>Vision</h2>
        <div className="segmented small" role="group" aria-label="Vision by">
          {(
            [
              ["role", "By role"],
              ["champion", "By champion"],
            ] as [VisionGroup, string][]
          ).map(([v, label]) => (
            <button key={v} className={group === v ? "active" : ""} onClick={() => setGroup(v)}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="vision-tiles">
        <span>
          <strong className="num">{fixed(perMin(all), 2)}</strong>
          <span className="tile-label">Vision / min</span>
        </span>
        <span>
          <strong className="num">{fixed(avg(all.placed, all.games))}</strong>
          <span className="tile-label">Wards placed</span>
        </span>
        <span>
          <strong className="num">{fixed(avg(all.killed, all.games))}</strong>
          <span className="tile-label">Wards cleared</span>
        </span>
        <span>
          <strong className="num">{fixed(avg(all.control, all.games))}</strong>
          <span className="tile-label">Control wards</span>
        </span>
      </div>
      {rows.length > 0 && (
        <table className="vision-table">
          <thead>
            <tr>
              <th>{group === "role" ? "Role" : "Champion"}</th>
              <th className="num" title="Vision score per minute">
                Vis/min
              </th>
              <th className="num" title="Wards placed per game">
                Placed
              </th>
              <th className="num" title="Enemy wards cleared per game">
                Cleared
              </th>
              <th className="num" title="Control wards bought per game">
                Control
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([key, t]) => (
              <tr key={key}>
                <td>
                  <span className="vision-name">
                    {group === "champion" && <ChampionIcon name={key} size={20} />}
                    {group === "role" ? POSITIONS[key] ?? key : key}
                    <span className="muted small"> · {t.games}</span>
                  </span>
                </td>
                <td className="num">{fixed(perMin(t), 2)}</td>
                <td className="num">{fixed(avg(t.placed, t.games))}</td>
                <td className="num">{fixed(avg(t.killed, t.games))}</td>
                <td className="num">{fixed(avg(t.control, t.games))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="muted small">Averages per game, from {all.games} game{all.games === 1 ? "" : "s"} with end-of-game stats.</p>
    </section>
  );
}

/** Days the champion pool looks back. */
const POOL_DAYS = 30;
/** Champions listed before "+N more". */
const POOL_ROWS = 8;
/** Warn when ranked games are spread over at least this many champions… */
const POOL_WARN_CHAMPIONS = 6;
/** …and the three most played make up less than this share of them. */
const POOL_WARN_TOP3 = 0.6;
/** Too few ranked games to say anything about the pool. */
const POOL_MIN_GAMES = 10;

const isRanked = (g: GameStats) => g.queueId === 420 || g.queueId === 440;

type PoolScope = "ranked" | "all";

/** Champions played in the last 30 days, with a warning when the ranked pool is wide. */
export function ChampionPoolCard({ played, onPick }: { played: GameStats[]; onPick: (champion: string) => void }) {
  const hasRanked = useMemo(() => played.some(isRanked), [played]);
  const [scope, setScope] = useState<PoolScope>("ranked");
  const active: PoolScope = hasRanked ? scope : "all";

  const pool = useMemo(() => {
    const since = Date.now() - POOL_DAYS * 86_400_000;
    const map = new Map<string, { games: number; wins: number; decided: number }>();
    let total = 0;
    for (const g of played) {
      if (Date.parse(g.startedAt) < since || !g.champion) continue;
      if (active === "ranked" && !isRanked(g)) continue;
      total++;
      const e = map.get(g.champion) ?? { games: 0, wins: 0, decided: 0 };
      e.games++;
      if (g.result === "Win" || g.result === "Lose") {
        e.decided++;
        if (g.result === "Win") e.wins++;
      }
      map.set(g.champion, e);
    }
    const list = [...map.entries()].sort((a, b) => b[1].games - a[1].games);
    const top3 = list.slice(0, 3).reduce((sum, [, e]) => sum + e.games, 0);
    return { list, total, top3Share: total ? top3 / total : 0 };
  }, [played, active]);

  if (pool.total === 0 && !hasRanked) return null;
  const wide =
    active === "ranked" &&
    pool.total >= POOL_MIN_GAMES &&
    pool.list.length >= POOL_WARN_CHAMPIONS &&
    pool.top3Share < POOL_WARN_TOP3;
  const max = pool.list[0]?.[1].games ?? 1;
  const more = pool.list.length - POOL_ROWS;

  return (
    <section className="card">
      <div className="chart-head">
        <h2>Champion pool</h2>
        {hasRanked && (
          <div className="segmented small" role="group" aria-label="Games">
            {(
              [
                ["ranked", "Ranked"],
                ["all", "All games"],
              ] as [PoolScope, string][]
            ).map(([v, label]) => (
              <button key={v} className={active === v ? "active" : ""} onClick={() => setScope(v)}>
                {label}
              </button>
            ))}
          </div>
        )}
      </div>
      {pool.total === 0 ? (
        <p className="muted small chart-empty">No ranked games in the last {POOL_DAYS} days.</p>
      ) : (
        <>
          <p className="small">
            <strong>{pool.list.length}</strong> champion{pool.list.length === 1 ? "" : "s"} in {pool.total} game
            {pool.total === 1 ? "" : "s"} <span className="muted">(last {POOL_DAYS} days)</span>
            {pool.list.length > 3 && (
              <span className="muted"> · top 3: {pct(pool.top3Share)} of games</span>
            )}
          </p>
          {wide && (
            <p className="pool-warning small">
              Your ranked games are spread over {pool.list.length} champions. Sticking to 2–3 usually makes climbing
              easier, since you learn their matchups faster.
            </p>
          )}
          <ul className="pool-list">
            {pool.list.slice(0, POOL_ROWS).map(([name, e]) => {
              const wr = e.decided ? e.wins / e.decided : null;
              return (
                <li key={name}>
                  <button className="pool-row" title={`Only ${name} games`} onClick={() => onPick(name)}>
                    <ChampionIcon name={name} size={24} />
                    <span className="pool-name">{name}</span>
                    <span className="pool-bar">
                      <span style={{ width: `${(e.games / max) * 100}%` }} />
                    </span>
                    <span className="num small">{e.games}</span>
                    <span className={`num small ${wr == null ? "muted" : wr >= 0.5 ? "win-text" : "loss-text"}`}>
                      {pct(wr)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {more > 0 && (
            <p className="muted small">
              +{more} more champion{more === 1 ? "" : "s"}
            </p>
          )}
        </>
      )}
    </section>
  );
}
