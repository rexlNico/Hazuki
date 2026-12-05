import { useEffect, useMemo, useState } from "react";
import { ChampionIcon, ItemIcon } from "./Icons";
import { ActivityBars, GameBars, PercentLine, type Bar, type LinePoint, type StackDay } from "./Charts";
import { useDDragon } from "../ddragon";
import { formatTime, gameStats, modeName, onGameSaved, queueName, type GameStats } from "../api";

type Period = "all" | "30d" | "7d" | "last20";
type Group = "champion" | "mode" | "queue";
type SortKey = "name" | "games" | "winRate" | "kda" | "csMin" | "damage" | "vision";
type Metric = "kda" | "csMin" | "damage" | "vision" | "goldMin";

const PERIODS: { value: Period; label: string }[] = [
  { value: "all", label: "All time" },
  { value: "30d", label: "30 days" },
  { value: "7d", label: "7 days" },
  { value: "last20", label: "Last 20" },
];

const GROUPS: { value: Group; label: string }[] = [
  { value: "champion", label: "Champion" },
  { value: "mode", label: "Game mode" },
  { value: "queue", label: "Queue" },
];

const METRICS: { value: Metric; label: string; of: (g: GameStats) => number | null; format: (v: number) => string }[] = [
  { value: "kda", label: "KDA", of: (g) => (g.kills == null ? null : ((g.kills ?? 0) + (g.assists ?? 0)) / Math.max(1, g.deaths ?? 0)), format: (v) => v.toFixed(1) },
  { value: "csMin", label: "CS/min", of: (g) => perMin(g.cs, g), format: (v) => v.toFixed(1) },
  { value: "damage", label: "Damage", of: (g) => g.damage, format: (v) => (v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k` : String(Math.round(v))) },
  { value: "vision", label: "Vision", of: (g) => g.vision, format: (v) => v.toFixed(0) },
  { value: "goldMin", label: "Gold/min", of: (g) => perMin(g.gold, g), format: (v) => v.toFixed(0) },
];

/** Games shorter than this are remakes and don't count. */
const REMAKE_SECONDS = 300;
const FORM_GAMES = 20;
const TREND_WINDOW = 10;
const BAR_GAMES = 40;
const ACTIVITY_DAYS = 30;

function perMin(v: number | null, g: GameStats) {
  return v == null || !g.duration ? null : v / (g.duration / 60);
}

interface Totals {
  games: number;
  wins: number;
  /** Games with a known result. */
  decided: number;
  kills: number;
  deaths: number;
  assists: number;
  cs: number;
  csMinutes: number;
  damage: number;
  damageGames: number;
  vision: number;
  visionMinutes: number;
  gold: number;
  goldMinutes: number;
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
  vision: 0,
  visionMinutes: 0,
  gold: 0,
  goldMinutes: 0,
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
  const minutes = g.duration ? g.duration / 60 : 0;
  if (g.cs != null && minutes) {
    t.cs += g.cs;
    t.csMinutes += minutes;
  }
  if (g.vision != null && minutes) {
    t.vision += g.vision;
    t.visionMinutes += minutes;
  }
  if (g.gold != null && minutes) {
    t.gold += g.gold;
    t.goldMinutes += minutes;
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
const visionMin = (t: Totals) => (t.visionMinutes ? t.vision / t.visionMinutes : null);
const goldMin = (t: Totals) => (t.goldMinutes ? t.gold / t.goldMinutes : null);
const avgDamage = (t: Totals) => (t.damageGames ? t.damage / t.damageGames : null);
const pct = (v: number | null) => (v == null ? "—" : `${Math.round(v * 100)}%`);
const avg = (sum: number, n: number) => (n ? (sum / n).toFixed(1) : "—");
const fixed = (v: number | null, digits = 1) => (v == null ? "—" : v.toFixed(digits));
const outcome = (g: GameStats) => (g.result === "Win" ? "win" : g.result === "Lose" ? "loss" : "unknown");
const shortDate = (d: Date) => d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

export default function StatsPage({ onOpenGame }: { onOpenGame: (id: string) => void }) {
  const dd = useDDragon();
  const [all, setAll] = useState<GameStats[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [period, setPeriod] = useState<Period>("all");
  const [mode, setMode] = useState("all");
  const [queue, setQueue] = useState("all");
  const [champion, setChampion] = useState("all");
  const [group, setGroup] = useState<Group>("champion");
  const [sort, setSort] = useState<SortKey>("games");
  const [metric, setMetric] = useState<Metric>("kda");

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
  const modes = useMemo(() => [...new Set(played.map((g) => g.gameMode ?? ""))].sort(), [played]);
  const queues = useMemo(
    () => [...new Set(played.filter((g) => mode === "all" || (g.gameMode ?? "") === mode).map((g) => g.queueId))],
    [played, mode],
  );
  const champions = useMemo(
    () => [...new Set(played.map((g) => g.champion).filter((c): c is string => !!c))].sort(),
    [played],
  );

  /** Newest first, after all filters. */
  const games = useMemo(() => {
    const now = Date.now();
    const days = period === "30d" ? 30 : period === "7d" ? 7 : null;
    const list = played.filter(
      (g) =>
        (mode === "all" || (g.gameMode ?? "") === mode) &&
        (queue === "all" || String(g.queueId) === queue) &&
        (champion === "all" || g.champion === champion) &&
        (days == null || now - Date.parse(g.startedAt) <= days * 86_400_000),
    );
    return period === "last20" ? list.slice(0, 20) : list;
  }, [played, mode, queue, period, champion]);

  const totals = useMemo(() => {
    const t = emptyTotals();
    games.forEach((g) => add(t, g));
    return t;
  }, [games]);

  const groupKey = (g: GameStats) =>
    group === "champion" ? (g.champion ?? "Unknown") : group === "mode" ? (g.gameMode ?? "") : String(g.queueId);
  const groupLabel = (key: string) =>
    group === "mode" ? modeName(key) : group === "queue" ? queueName(key === "null" ? null : Number(key)) : key;

  const rows = useMemo(() => {
    const map = new Map<string, Totals>();
    for (const g of games) {
      const k = groupKey(g);
      if (!map.has(k)) map.set(k, emptyTotals());
      add(map.get(k)!, g);
    }
    const value = (t: Totals): number => {
      switch (sort) {
        case "name":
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
        case "vision":
          return visionMin(t) ?? -1;
      }
    };
    const list = [...map.entries()];
    if (sort === "name") return list.sort((a, b) => groupLabel(a[0]).localeCompare(groupLabel(b[0])));
    return list.sort((a, b) => value(b[1]) - value(a[1]) || b[1].games - a[1].games);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [games, sort, group]);

  /** Rolling win rate, oldest → newest. */
  const trend = useMemo((): LinePoint[] => {
    const decided = games.filter((g) => g.result === "Win" || g.result === "Lose").reverse();
    return decided.map((g, i) => {
      const window = decided.slice(Math.max(0, i - TREND_WINDOW + 1), i + 1);
      const wins = window.filter((x) => x.result === "Win").length;
      const value = wins / window.length;
      return {
        value,
        label: shortDate(new Date(g.startedAt)),
        tip: (
          <>
            <strong>{Math.round(value * 100)}%</strong>
            <span>
              {wins}W {window.length - wins}L in the last {window.length}
            </span>
            <span className="muted">
              {g.champion ?? "Unknown"} · {g.result} · {shortDate(new Date(g.startedAt))}
            </span>
          </>
        ),
      };
    });
  }, [games]);

  const metricDef = METRICS.find((m) => m.value === metric)!;
  const bars = useMemo((): Bar[] => {
    return games
      .slice(0, BAR_GAMES)
      .reverse()
      .flatMap((g) => {
        const v = metricDef.of(g);
        if (v == null) return [];
        return [
          {
            key: g.id,
            value: v,
            kind: outcome(g),
            tip: (
              <>
                <strong>
                  {metricDef.format(v)} {metricDef.label}
                </strong>
                <span>
                  {g.champion ?? "Unknown"} · {g.kills ?? "–"}/{g.deaths ?? "–"}/{g.assists ?? "–"} ·{" "}
                  {g.result ?? "No result"}
                </span>
                <span className="muted">
                  {new Date(g.startedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })} · click
                  to open
                </span>
              </>
            ),
          },
        ];
      });
  }, [games, metricDef]);

  const activity = useMemo((): StackDay[] => {
    const days: StackDay[] = [];
    const index = new Map<string, StackDay>();
    const today = new Date();
    for (let i = ACTIVITY_DAYS - 1; i >= 0; i--) {
      const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
      const day: StackDay = {
        label: d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" }),
        short: shortDate(d),
        wins: 0,
        losses: 0,
        other: 0,
      };
      days.push(day);
      index.set(dayKey(d), day);
    }
    for (const g of games) {
      const day = index.get(dayKey(new Date(g.startedAt)));
      if (!day) continue;
      if (g.result === "Win") day.wins++;
      else if (g.result === "Lose") day.losses++;
      else day.other++;
    }
    return days;
  }, [games]);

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
    return [...map.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 10);
  }, [games, dd]);

  const form = games.slice(0, FORM_GAMES).reverse();
  const filtered = mode !== "all" || queue !== "all" || champion !== "all" || period !== "all";

  if (error) return <main className="app"><p className="error">{error}</p></main>;
  if (!all) return <main className="app"><p className="muted">Loading…</p></main>;
  if (played.length === 0)
    return (
      <main className="app">
        <p className="muted card">No games yet. Stats appear here once Hazuki has recorded a few games.</p>
      </main>
    );

  const sortHeader = (key: SortKey, label: string, num = true) => (
    <th aria-sort={sort === key ? (key === "name" ? "ascending" : "descending") : "none"} className={num ? "num" : ""}>
      <button className={`th-btn ${sort === key ? "active" : ""}`} onClick={() => setSort(key)}>
        {label}
        <span className="sort-arrow">{sort === key ? (key === "name" ? "↑" : "↓") : ""}</span>
      </button>
    </th>
  );

  const selectRow = (key: string) => {
    if (group === "champion") setChampion(champion === key ? "all" : key);
    else if (group === "mode") setMode(mode === key ? "all" : key);
    else setQueue(queue === key ? "all" : key);
  };
  const rowSelected = (key: string) =>
    group === "champion" ? champion === key : group === "mode" ? mode === key : queue === key;

  const wr = winRate(totals);

  return (
    <main className="app stats-page">
      <div className="stats-toolbar">
        <div className="segmented" role="group" aria-label="Time range">
          {PERIODS.map((p) => (
            <button key={p.value} className={period === p.value ? "active" : ""} onClick={() => setPeriod(p.value)}>
              {p.label}
            </button>
          ))}
        </div>
        <select
          value={mode}
          onChange={(e) => {
            setMode(e.target.value);
            setQueue("all");
          }}
          aria-label="Game mode"
        >
          <option value="all">All modes</option>
          {modes.map((m) => (
            <option key={m} value={m}>
              {modeName(m)}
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
        {filtered && (
          <button
            className="btn ghost small"
            onClick={() => {
              setMode("all");
              setQueue("all");
              setChampion("all");
              setPeriod("all");
            }}
          >
            Clear filters
          </button>
        )}
      </div>

      {games.length === 0 ? (
        <p className="muted card">No games match these filters.</p>
      ) : (
        <>
          <section className="stats-hero card">
            <div className="hero-summary">
              <span className="tile-label">Win rate</span>
              <span className={`hero-value num ${wr == null ? "" : wr >= 0.5 ? "good" : "bad"}`}>{pct(wr)}</span>
              <span className="hero-record num">
                <span className="win-text">{totals.wins}W</span> <span className="loss-text">{totals.decided - totals.wins}L</span>
                <span className="muted"> · {totals.games} games</span>
              </span>
              <div className="form-head">
                <span className="tile-label">Recent form</span>
              </div>
              <ol className="form-strip" aria-label="Recent results, oldest to newest">
                {form.map((g) => (
                  <li key={g.id}>
                    <button
                      className={`form-pip ${outcome(g)}`}
                      onClick={() => onOpenGame(g.id)}
                      title={`${g.champion ?? "Unknown"} · ${g.result ?? "No result"} · ${g.kills ?? "–"}/${g.deaths ?? "–"}/${g.assists ?? "–"} · ${new Date(g.startedAt).toLocaleString()}`}
                    >
                      <ChampionIcon name={g.champion} size={24} />
                    </button>
                  </li>
                ))}
              </ol>
            </div>
            <div className="hero-chart">
              <div className="chart-head">
                <h2>Win rate trend</h2>
                <span className="muted small">rolling, last {TREND_WINDOW} games</span>
              </div>
              {trend.length > 1 ? (
                <PercentLine points={trend} />
              ) : (
                <p className="muted small chart-empty">Needs at least two finished games.</p>
              )}
            </div>
          </section>

          <section className="tiles">
            <Tile
              label="KDA"
              value={kda(totals).toFixed(2)}
              sub={`${avg(totals.kills, totals.games)} / ${avg(totals.deaths, totals.games)} / ${avg(totals.assists, totals.games)}`}
            />
            <Tile label="CS / min" value={fixed(csMin(totals))} />
            <Tile
              label="Damage / game"
              value={avgDamage(totals) == null ? "—" : Math.round(avgDamage(totals)!).toLocaleString()}
            />
            <Tile
              label="Vision / min"
              value={fixed(visionMin(totals), 2)}
              sub={totals.visionMinutes ? `${avg(totals.vision, games.filter((g) => g.vision != null).length)} per game` : undefined}
            />
            <Tile label="Gold / min" value={fixed(goldMin(totals), 0)} />
            <Tile
              label="Game length"
              value={totals.durationGames ? formatTime(totals.duration / totals.durationGames) : "—"}
              sub="average"
            />
          </section>

          <section className="card">
            <div className="chart-head">
              <h2>Per game</h2>
              <div className="segmented small" role="group" aria-label="Metric">
                {METRICS.map((m) => (
                  <button key={m.value} className={metric === m.value ? "active" : ""} onClick={() => setMetric(m.value)}>
                    {m.label}
                  </button>
                ))}
              </div>
            </div>
            {bars.length ? (
              <>
                <GameBars bars={bars} format={metricDef.format} onSelect={onOpenGame} />
                <Legend />
              </>
            ) : (
              <p className="muted small chart-empty">No {metricDef.label} data for these games.</p>
            )}
          </section>

          <div className="stats-split">
            <section className="card">
              <div className="chart-head">
                <h2>Breakdown</h2>
                <div className="segmented small" role="group" aria-label="Group by">
                  {GROUPS.map((g) => (
                    <button key={g.value} className={group === g.value ? "active" : ""} onClick={() => setGroup(g.value)}>
                      {g.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="table-wrap">
                <table className="champ-table">
                  <thead>
                    <tr>
                      {sortHeader("name", GROUPS.find((g) => g.value === group)!.label, false)}
                      {sortHeader("games", "Games")}
                      {sortHeader("winRate", "Win rate")}
                      {sortHeader("kda", "KDA")}
                      {sortHeader("csMin", "CS/min")}
                      {sortHeader("damage", "Damage")}
                      {sortHeader("vision", "Vision/min")}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map(([key, t]) => {
                      const r = winRate(t);
                      const label = groupLabel(key);
                      return (
                        <tr key={key} className={rowSelected(key) ? "selected" : ""}>
                          <td>
                            <button
                              className="champ-cell"
                              title={rowSelected(key) ? "Remove this filter" : `Only ${label}`}
                              onClick={() => selectRow(key)}
                            >
                              {group === "champion" && <ChampionIcon name={key} size={26} />}
                              <span>{label}</span>
                            </button>
                          </td>
                          <td className="num">{t.games}</td>
                          <td className="num">
                            <span className="wr" title={`${t.wins} wins of ${t.decided}`}>
                              <span className="wr-bar">
                                <span style={{ width: `${(r ?? 0) * 100}%` }} className={r != null && r >= 0.5 ? "good" : ""} />
                              </span>
                              <span>{pct(r)}</span>
                            </span>
                          </td>
                          <td className="num" title={`${avg(t.kills, t.games)} / ${avg(t.deaths, t.games)} / ${avg(t.assists, t.games)}`}>
                            {kda(t).toFixed(2)}
                          </td>
                          <td className="num">{fixed(csMin(t))}</td>
                          <td className="num">
                            {avgDamage(t) == null ? "—" : Math.round(avgDamage(t)!).toLocaleString()}
                          </td>
                          <td className="num">{fixed(visionMin(t), 2)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            <div className="stats-side">
              <section className="card">
                <div className="chart-head">
                  <h2>Activity</h2>
                  <span className="muted small">games per day, last {ACTIVITY_DAYS} days</span>
                </div>
                <ActivityBars days={activity} />
                <Legend />
              </section>

              {items.length > 0 && (
                <section className="card">
                  <div className="chart-head">
                    <h2>Most built</h2>
                    <span className="muted small">
                      {dd?.finishedItems?.length ? "finished items" : "items"} at game end
                    </span>
                  </div>
                  <ul className="item-stats">
                    {items.map(([id, e]) => {
                      const name = dd?.itemNames?.[id] ?? `Item ${id}`;
                      const rate = e.decided ? e.wins / e.decided : null;
                      return (
                        <li key={id} title={`${name}: ${e.wins} wins of ${e.decided} games`}>
                          <ItemIcon id={id} name={name} size={30} />
                          <span className="item-name">{name}</span>
                          <span className="item-count num muted small">
                            {e.count} game{e.count === 1 ? "" : "s"}
                          </span>
                          <span className="wr">
                            <span className="wr-bar">
                              <span style={{ width: `${(rate ?? 0) * 100}%` }} className={rate != null && rate >= 0.5 ? "good" : ""} />
                            </span>
                            <span className="num small">{pct(rate)}</span>
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}
            </div>
          </div>
        </>
      )}
    </main>
  );
}

function Legend() {
  return (
    <div className="chart-legend">
      <span>
        <i className="key win" /> Win
      </span>
      <span>
        <i className="key loss" /> Loss
      </span>
    </div>
  );
}

function Tile({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="tile">
      <span className="tile-label">{label}</span>
      <span className="tile-value num">{value}</span>
      <span className="muted small num">{sub ?? " "}</span>
    </div>
  );
}
