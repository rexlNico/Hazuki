import { useEffect, useMemo, useState } from "react";
import { ChampionIcon, ItemIcon } from "./Icons";
import { useDDragon } from "../ddragon";
import { formatTime, gameStats, onGameSaved, queueName, type GameStats } from "../api";

type Period = "all" | "30d" | "7d" | "last20";
type SortKey = "games" | "winRate" | "kda" | "csMin" | "damage";

const PERIODS: { value: Period; label: string }[] = [
  { value: "all", label: "All time" },
  { value: "30d", label: "Last 30 days" },
  { value: "7d", label: "Last 7 days" },
  { value: "last20", label: "Last 20 games" },
];

/** Games shorter than this are remakes and don't count. */
const REMAKE_SECONDS = 300;
const FORM_GAMES = 20;

interface Totals {
  games: number;
  wins: number;
  /** Games with a known result. */
  decided: number;
  kills: number;
  deaths: number;
  assists: number;
  cs: number;
  /** Minutes of games that have CS. */
  csMinutes: number;
  damage: number;
  damageGames: number;
  duration: number;
  durationGames: number;
}

const emptyTotals = (): Totals => ({
  games: 0,
  wins: 0,
  decided: 0,
  kills: 0,
  deaths: 0,
  assists: 0,
  cs: 0,
  csMinutes: 0,
  damage: 0,
  damageGames: 0,
  duration: 0,
  durationGames: 0,
});

function add(t: Totals, g: GameStats) {
  t.games++;
  if (g.result === "Win" || g.result === "Lose") {
    t.decided++;
    if (g.result === "Win") t.wins++;
  }
  t.kills += g.kills ?? 0;
  t.deaths += g.deaths ?? 0;
  t.assists += g.assists ?? 0;
  if (g.cs != null && g.duration) {
    t.cs += g.cs;
    t.csMinutes += g.duration / 60;
  }
  if (g.damage != null) {
    t.damage += g.damage;
    t.damageGames++;
  }
  if (g.duration) {
    t.duration += g.duration;
    t.durationGames++;
  }
}

const winRate = (t: Totals) => (t.decided ? t.wins / t.decided : null);
const kda = (t: Totals) => (t.kills + t.assists) / Math.max(1, t.deaths);
const csMin = (t: Totals) => (t.csMinutes ? t.cs / t.csMinutes : null);
const avgDamage = (t: Totals) => (t.damageGames ? t.damage / t.damageGames : null);
const pct = (v: number | null) => (v == null ? "—" : `${Math.round(v * 100)}%`);
const avg = (sum: number, n: number) => (n ? (sum / n).toFixed(1) : "—");

export default function StatsPage({ onOpenGame }: { onOpenGame: (id: string) => void }) {
  const dd = useDDragon();
  const [all, setAll] = useState<GameStats[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [queue, setQueue] = useState("all");
  const [period, setPeriod] = useState<Period>("all");
  const [champion, setChampion] = useState("all");
  const [sort, setSort] = useState<SortKey>("games");

  useEffect(() => {
    const load = () =>
      gameStats()
        .then(setAll)
        .catch((e) => setError(String(e)));
    load();
    const unlisten = onGameSaved(load);
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  const played = useMemo(
    () => (all ?? []).filter((g) => g.duration == null || g.duration >= REMAKE_SECONDS),
    [all],
  );
  const queues = useMemo(() => [...new Set(played.map((g) => g.queueId))], [played]);
  const champions = useMemo(
    () => [...new Set(played.map((g) => g.champion).filter((c): c is string => !!c))].sort(),
    [played],
  );

  /** Newest first, after queue/period/champion filters. */
  const games = useMemo(() => {
    const now = Date.now();
    const days = period === "30d" ? 30 : period === "7d" ? 7 : null;
    const list = played.filter(
      (g) =>
        (queue === "all" || String(g.queueId) === queue) &&
        (champion === "all" || g.champion === champion) &&
        (days == null || now - Date.parse(g.startedAt) <= days * 86_400_000),
    );
    return period === "last20" ? list.slice(0, 20) : list;
  }, [played, queue, period, champion]);

  const totals = useMemo(() => {
    const t = emptyTotals();
    games.forEach((g) => add(t, g));
    return t;
  }, [games]);

  const byChampion = useMemo(() => {
    const map = new Map<string, Totals>();
    for (const g of games) {
      const name = g.champion ?? "Unknown";
      if (!map.has(name)) map.set(name, emptyTotals());
      add(map.get(name)!, g);
    }
    const value = (t: Totals): number => {
      switch (sort) {
        case "games":
          return t.games;
        case "winRate":
          return winRate(t) ?? -1;
        case "kda":
          return kda(t);
        case "csMin":
          return csMin(t) ?? -1;
        case "damage":
          return avgDamage(t) ?? -1;
      }
    };
    return [...map.entries()].sort((a, b) => value(b[1]) - value(a[1]) || b[1].games - a[1].games);
  }, [games, sort]);

  const items = useMemo(() => {
    const finished = dd?.finishedItems?.length ? new Set(dd.finishedItems) : null;
    const map = new Map<number, { count: number; wins: number; decided: number }>();
    for (const g of games) {
      for (const id of new Set(g.items)) {
        if (finished && !finished.has(id)) continue;
        const e = map.get(id) ?? { count: 0, wins: 0, decided: 0 };
        e.count++;
        if (g.result === "Win" || g.result === "Lose") {
          e.decided++;
          if (g.result === "Win") e.wins++;
        }
        map.set(id, e);
      }
    }
    return [...map.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 12);
  }, [games, dd]);

  const form = games.slice(0, FORM_GAMES).reverse();

  if (error) return <main className="app"><p className="error">{error}</p></main>;
  if (!all) return <main className="app"><p className="muted">Loading…</p></main>;
  if (played.length === 0)
    return (
      <main className="app">
        <p className="muted card">No games yet. Stats appear here once Hazuki has recorded a few games.</p>
      </main>
    );

  const sortHeader = (key: SortKey, label: string) => (
    <th aria-sort={sort === key ? "descending" : "none"}>
      <button className={`th-btn ${sort === key ? "active" : ""}`} onClick={() => setSort(key)}>
        {label}
        {sort === key ? " ↓" : ""}
      </button>
    </th>
  );

  return (
    <main className="app stats-page">
      <div className="filters">
        <select value={period} onChange={(e) => setPeriod(e.target.value as Period)} aria-label="Time range">
          {PERIODS.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </select>
        <select value={queue} onChange={(e) => setQueue(e.target.value)} aria-label="Queue">
          <option value="all">All queues</option>
          {queues.map((q) => (
            <option key={String(q)} value={String(q)}>
              {queueName(q)}
            </option>
          ))}
        </select>
        <select value={champion} onChange={(e) => setChampion(e.target.value)} aria-label="Champion">
          <option value="all">All champions</option>
          {champions.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
        {(queue !== "all" || champion !== "all" || period !== "all") && (
          <button
            className="btn ghost"
            onClick={() => {
              setQueue("all");
              setChampion("all");
              setPeriod("all");
            }}
          >
            Reset
          </button>
        )}
      </div>

      {games.length === 0 ? (
        <p className="muted card">No games match these filters.</p>
      ) : (
        <>
          <section className="tiles">
            <Tile label="Games" value={String(totals.games)} sub={`${totals.wins}W ${totals.decided - totals.wins}L`} />
            <Tile label="Win rate" value={pct(winRate(totals))} />
            <Tile
              label="KDA"
              value={kda(totals).toFixed(2)}
              sub={`${avg(totals.kills, totals.games)} / ${avg(totals.deaths, totals.games)} / ${avg(totals.assists, totals.games)}`}
            />
            <Tile label="CS / min" value={csMin(totals)?.toFixed(1) ?? "—"} />
            <Tile
              label="Damage / game"
              value={avgDamage(totals) == null ? "—" : Math.round(avgDamage(totals)!).toLocaleString()}
            />
            <Tile
              label="Game length"
              value={totals.durationGames ? formatTime(totals.duration / totals.durationGames) : "—"}
              sub="average"
            />
          </section>

          <section className="card">
            <div className="card-head">
              <h2>Recent form</h2>
              <span className="muted small">
                last {form.length} game{form.length === 1 ? "" : "s"}, oldest → newest
              </span>
            </div>
            <ol className="form-strip">
              {form.map((g) => {
                const r = g.result === "Win" ? "win" : g.result === "Lose" ? "loss" : "unknown";
                return (
                  <li key={g.id}>
                    <button
                      className={`form-cell ${r}`}
                      onClick={() => onOpenGame(g.id)}
                      title={`${g.champion ?? "Unknown"} · ${g.result ?? "No result"} · ${g.kills ?? "–"}/${g.deaths ?? "–"}/${g.assists ?? "–"} · ${new Date(g.startedAt).toLocaleString()}`}
                    >
                      <ChampionIcon name={g.champion} size={28} />
                      <span className="form-letter">{r === "win" ? "W" : r === "loss" ? "L" : "–"}</span>
                    </button>
                  </li>
                );
              })}
            </ol>
          </section>

          <section className="card">
            <h2>Champions</h2>
            <div className="table-wrap">
              <table className="champ-table">
                <thead>
                  <tr>
                    <th>Champion</th>
                    {sortHeader("games", "Games")}
                    {sortHeader("winRate", "Win rate")}
                    {sortHeader("kda", "KDA")}
                    <th>K / D / A</th>
                    {sortHeader("csMin", "CS/min")}
                    {sortHeader("damage", "Damage")}
                  </tr>
                </thead>
                <tbody>
                  {byChampion.map(([name, t]) => {
                    const wr = winRate(t);
                    return (
                      <tr key={name}>
                        <td>
                          <button
                            className="champ-cell"
                            title={champion === name ? "Show all champions" : `Only ${name}`}
                            onClick={() => setChampion(champion === name ? "all" : name)}
                          >
                            <ChampionIcon name={name} size={26} />
                            <span>{name}</span>
                          </button>
                        </td>
                        <td className="num">{t.games}</td>
                        <td>
                          <span className="wr" title={`${t.wins} wins of ${t.decided}`}>
                            <span className="wr-bar">
                              <span style={{ width: `${(wr ?? 0) * 100}%` }} />
                            </span>
                            <span className="num">{pct(wr)}</span>
                          </span>
                        </td>
                        <td className="num">{kda(t).toFixed(2)}</td>
                        <td className="num muted">
                          {avg(t.kills, t.games)} / {avg(t.deaths, t.games)} / {avg(t.assists, t.games)}
                        </td>
                        <td className="num">{csMin(t)?.toFixed(1) ?? "—"}</td>
                        <td className="num">
                          {avgDamage(t) == null ? "—" : Math.round(avgDamage(t)!).toLocaleString()}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {items.length > 0 && (
            <section className="card">
              <div className="card-head">
                <h2>Most built items</h2>
                <span className="muted small">{dd?.finishedItems?.length ? "finished items" : "all items"} in the final inventory</span>
              </div>
              <ul className="item-stats">
                {items.map(([id, e]) => (
                  <li key={id} title={`${e.wins} wins of ${e.decided} games with this item`}>
                    <ItemIcon id={id} name={`Item ${id}`} />
                    <span className="num">{e.count}×</span>
                    <span className="muted small num">{pct(e.decided ? e.wins / e.decided : null)} WR</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </main>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="tile">
      <span className="tile-label">{label}</span>
      <span className="tile-value num">{value}</span>
      {sub && <span className="muted small num">{sub}</span>}
    </div>
  );
}
