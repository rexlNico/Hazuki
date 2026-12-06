import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ChampionPoolCard, VisionCard } from "./StatsExtras";
import { ArrowUpRight } from "lucide-react";
import { ChampionIcon, ItemIcon } from "./Icons";
import { ActivityBars, GameBars, PercentLine, RankLine, type Bar, type LinePoint, type RankPoint, type StackDay } from "./Charts";
import { useDDragon } from "../ddragon";
import { GROUPS, METRIC_LABELS, PERIODS, type Group, type Metric, type Period } from "../viewOptions";
import {
  divisionAt,
  formatTime,
  gameStats,
  getViewDefaults,
  modeName,
  onGameSaved,
  POSITIONS,
  queueName,
  rankName,
  rankQueueName,
  rankScore,
  type GameStats,
  type RankEntry,
} from "../api";

type SortKey = "name" | "games" | "winRate" | "kda" | "csMin" | "damage" | "vision";

const METRICS: { value: Metric; label: string; of: (g: GameStats) => number | null; format: (v: number) => string }[] = [
  { value: "kda", label: METRIC_LABELS.kda, of: (g) => (g.kills == null ? null : ((g.kills ?? 0) + (g.assists ?? 0)) / Math.max(1, g.deaths ?? 0)), format: (v) => v.toFixed(1) },
  { value: "csMin", label: METRIC_LABELS.csMin, of: (g) => perMin(g.cs, g), format: (v) => v.toFixed(1) },
  { value: "damage", label: METRIC_LABELS.damage, of: (g) => g.damage, format: (v) => (v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1)}k` : String(Math.round(v))) },
  { value: "vision", label: METRIC_LABELS.vision, of: (g) => g.vision, format: (v) => v.toFixed(0) },
  { value: "goldMin", label: METRIC_LABELS.goldMin, of: (g) => perMin(g.gold, g), format: (v) => v.toFixed(0) },
];

/** Games shorter than this are remakes and don't count. */
const REMAKE_SECONDS = 300;
const FORM_GAMES = 20;
const TREND_WINDOW = 10;
const BAR_GAMES = 40;
const ACTIVITY_DAYS = 30;

/** Game length buckets (upper bounds in minutes) for the breakdown. */
const LENGTH_BUCKETS = [20, 25, 30, 35];
/** Bucket index as text, "" when the length isn't known. */
function lengthKey(g: GameStats): string {
  if (!g.duration) return "";
  const min = g.duration / 60;
  const i = LENGTH_BUCKETS.findIndex((b) => min < b);
  return String(i < 0 ? LENGTH_BUCKETS.length : i);
}
function lengthName(key: string): string {
  if (key === "") return "Unknown length";
  const i = Number(key);
  if (i === 0) return `Under ${LENGTH_BUCKETS[0]} min`;
  if (i >= LENGTH_BUCKETS.length) return `${LENGTH_BUCKETS[LENGTH_BUCKETS.length - 1]}+ min`;
  return `${LENGTH_BUCKETS[i - 1]}–${LENGTH_BUCKETS[i]} min`;
}

/** Recent games compared with the ones before them. */
const RECENT_GAMES = 10;
/** Fewest games on each side of the comparison. */
const MIN_COMPARE = 5;
/** Fewest finished games against an opponent to rank the matchup. */
const MIN_MATCHUP_GAMES = 3;
/** Rows per list in the enemies card. */
const ENEMY_ROWS = 6;
/** Games together before a teammate counts as someone you play with. */
const MIN_DUO_GAMES = 3;
const DUO_ROWS = 6;

/** "16.9" < "16.23": compare patches as numbers, newest first. */
function comparePatch(a: string, b: string) {
  const [am, an] = a.split(".").map(Number);
  const [bm, bn] = b.split(".").map(Number);
  return bm - am || bn - an;
}
const seasonOf = (g: GameStats) => String(new Date(g.startedAt).getFullYear());

type EnemyView = "deaths" | "best" | "worst";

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
const roleName = (p: string) => POSITIONS[p] ?? "No role";
const ROLE_ORDER = Object.keys(POSITIONS);

/** Ranked standings over time for one queue, oldest first, without repeats. */
function rankHistory(games: GameStats[], queueType: string): (RankPoint & { entry: RankEntry })[] {
  const snaps: { entry: RankEntry; at: number; game: GameStats; after: boolean }[] = [];
  for (const g of [...games].reverse()) {
    const at = Date.parse(g.startedAt);
    const before = g.rankBefore?.find((r) => r.queueType === queueType);
    const after = g.rankAfter?.find((r) => r.queueType === queueType);
    if (before) snaps.push({ entry: before, at, game: g, after: false });
    if (after) snaps.push({ entry: after, at: at + (g.duration ?? 0) * 1000, game: g, after: true });
  }
  const points: (RankPoint & { entry: RankEntry })[] = [];
  let prev: RankEntry | null = null;
  for (const s of snaps) {
    const e = s.entry;
    const value = rankScore(e);
    if (!Number.isFinite(value)) continue;
    if (prev && prev.wins === e.wins && prev.losses === e.losses && prev.lp === e.lp && prev.tier === e.tier && prev.division === e.division)
      continue;
    const delta = prev ? value - rankScore(prev) : null;
    const kind = !prev ? "unknown" : e.wins > prev.wins ? "win" : e.losses > prev.losses ? "loss" : "unknown";
    const date = new Date(s.at);
    points.push({
      entry: e,
      value,
      label: shortDate(date),
      kind,
      tip: (
        <>
          <strong>{rankName(e)}</strong>
          {delta != null && delta !== 0 && (
            <span className={delta > 0 ? "win-text" : "loss-text"}>
              {delta > 0 ? "+" : ""}
              {delta} LP
            </span>
          )}
          <span>
            {e.wins}W {e.losses}L
          </span>
          <span className="muted">
            {s.after ? `after ${s.game.champion ?? "a game"}` : "before a game"} ·{" "}
            {date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
          </span>
        </>
      ),
    });
    prev = e;
  }
  return points;
}

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

export default function StatsPage({ onOpenGame }: { onOpenGame: (id: string) => void }) {
  const dd = useDDragon();
  const [all, setAll] = useState<GameStats[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [period, setPeriod] = useState<Period>("all");
  const [mode, setMode] = useState("all");
  const [queue, setQueue] = useState("all");
  const [champion, setChampion] = useState("all");
  const [role, setRole] = useState("all");
  const [opponent, setOpponent] = useState("all");
  const [length, setLength] = useState("all");
  const [patch, setPatch] = useState("all");
  const [season, setSeason] = useState("all");
  const [duo, setDuo] = useState("all");
  const [rankQueue, setRankQueue] = useState<string | null>(null);
  const [group, setGroup] = useState<Group>("champion");
  const [sort, setSort] = useState<SortKey>("games");
  const [metric, setMetric] = useState<Metric>("kda");
  const [enemyView, setEnemyView] = useState<EnemyView>("deaths");
  /** Champion whose own page is open. */
  const [champPage, setChampPage] = useState<string | null>(null);

  // Start with the default filters from the settings.
  useEffect(() => {
    getViewDefaults().then(({ stats: d }) => {
      if (!d) return;
      if (d.period && PERIODS.some((p) => p.value === d.period)) setPeriod(d.period as Period);
      if (d.mode) setMode(d.mode);
      if (d.queue) setQueue(d.queue);
      if (d.role) setRole(d.role);
      if (d.group && GROUPS.some((g) => g.value === d.group)) setGroup(d.group as Group);
      if (d.metric && METRICS.some((m) => m.value === d.metric)) setMetric(d.metric as Metric);
    });
  }, []);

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
  // A default filter stays selectable even before a matching game exists.
  const modes = useMemo(() => {
    const list = new Set(played.map((g) => g.gameMode ?? ""));
    if (mode !== "all") list.add(mode);
    return [...list].sort();
  }, [played, mode]);
  const queues = useMemo(() => {
    const list = new Set(played.filter((g) => mode === "all" || (g.gameMode ?? "") === mode).map((g) => g.queueId));
    if (queue !== "all" && !list.has(Number(queue))) list.add(Number(queue));
    return [...list];
  }, [played, mode, queue]);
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
        (role === "all" || (g.position ?? "") === role) &&
        (opponent === "all" || (g.opponent ?? "") === opponent) &&
        (length === "all" || lengthKey(g) === length) &&
        (patch === "all" || (g.patch ?? "") === patch) &&
        (season === "all" || seasonOf(g) === season) &&
        (duo === "all" || (g.allies ?? []).some((a) => a.name === duo)) &&
        (days == null || now - Date.parse(g.startedAt) <= days * 86_400_000),
    );
    return period === "last20" ? list.slice(0, 20) : list;
  }, [played, mode, queue, period, champion, role, opponent, length, patch, season, duo]);

  /** Patches seen, newest first. */
  const patches = useMemo(() => {
    const list = new Set(played.map((g) => g.patch).filter((p): p is string => !!p));
    if (patch !== "all" && patch) list.add(patch);
    return [...list].sort(comparePatch);
  }, [played, patch]);

  const roles = useMemo(
    () => ROLE_ORDER.filter((r) => r === role || played.some((g) => g.position === r)),
    [played, role],
  );

  /** Ranked queues seen in the stored standings, most data first. */
  const rankQueues = useMemo(() => {
    const count = new Map<string, number>();
    for (const g of played)
      for (const r of [...(g.rankBefore ?? []), ...(g.rankAfter ?? [])]) count.set(r.queueType, (count.get(r.queueType) ?? 0) + 1);
    return [...count.entries()]
      .sort((a, b) => (b[0] === "RANKED_SOLO_5x5" ? 1 : 0) - (a[0] === "RANKED_SOLO_5x5" ? 1 : 0) || b[1] - a[1])
      .map(([q]) => q);
  }, [played]);
  const activeRankQueue = rankQueue && rankQueues.includes(rankQueue) ? rankQueue : rankQueues[0] ?? null;

  /** Rank history follows the time range only (not champion/queue filters). */
  const rank = useMemo(() => {
    if (!activeRankQueue) return [];
    const now = Date.now();
    const days = period === "30d" ? 30 : period === "7d" ? 7 : null;
    const inRange = (all ?? []).filter((g) => days == null || now - Date.parse(g.startedAt) <= days * 86_400_000);
    return rankHistory(period === "last20" ? inRange.slice(0, 20) : inRange, activeRankQueue);
  }, [all, period, activeRankQueue]);

  const totals = useMemo(() => {
    const t = emptyTotals();
    games.forEach((g) => add(t, g));
    return t;
  }, [games]);

  const groupKey = (g: GameStats) => {
    switch (group) {
      case "champion":
        return g.champion ?? "Unknown";
      case "opponent":
        return g.opponent ?? "";
      case "role":
        return g.position ?? "";
      case "mode":
        return g.gameMode ?? "";
      case "queue":
        return String(g.queueId);
      case "length":
        return lengthKey(g);
      case "patch":
        return g.patch ?? "";
      case "season":
        return seasonOf(g);
    }
  };
  const groupLabel = (key: string) => {
    switch (group) {
      case "opponent":
        return key ? `vs ${key}` : "No lane opponent";
      case "role":
        return roleName(key);
      case "mode":
        return modeName(key);
      case "queue":
        return queueName(key === "null" ? null : Number(key));
      case "length":
        return lengthName(key);
      case "patch":
        return key ? `Patch ${key}` : "Patch not known yet";
      case "season":
        return `Season ${key}`;
      default:
        return key;
    }
  };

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
    // Length buckets read best shortest → longest.
    if (sort === "name" && group === "length")
      return list.sort((a, b) => (a[0] === "" ? 99 : Number(a[0])) - (b[0] === "" ? 99 : Number(b[0])));
    // Patches and seasons read best newest first, unknown last.
    if (sort === "name" && (group === "patch" || group === "season"))
      return list.sort((a, b) => (!a[0] ? 1 : !b[0] ? -1 : group === "patch" ? comparePatch(a[0], b[0]) : Number(b[0]) - Number(a[0])));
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

  /** Each metric: average of the last games vs the games before them. */
  const progress = useMemo(() => {
    const recent = games.slice(0, RECENT_GAMES);
    const earlier = games.slice(RECENT_GAMES);
    const mean = (list: GameStats[], of: (g: GameStats) => number | null) => {
      const vals = list.map(of).filter((v): v is number => v != null);
      return vals.length >= MIN_COMPARE ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    };
    return METRICS.map((m) => ({ metric: m, now: mean(recent, m.of), before: mean(earlier, m.of) })).filter(
      (p) => p.now != null && p.before != null,
    ) as { metric: (typeof METRICS)[number]; now: number; before: number }[];
  }, [games]);

  /** Lane opponents with the best and worst win rates (ignores the matchup filter). */
  const matchups = useMemo(() => {
    const map = new Map<string, Totals>();
    for (const g of games) {
      if (!g.opponent) continue;
      if (!map.has(g.opponent)) map.set(g.opponent, emptyTotals());
      add(map.get(g.opponent)!, g);
    }
    const ranked = [...map.entries()]
      .filter(([, t]) => t.decided >= MIN_MATCHUP_GAMES)
      .map(([name, t]) => ({ name, t, wr: winRate(t)! }));
    const best = ranked
      .filter((m) => m.wr >= 0.5)
      .sort((a, b) => b.wr - a.wr || b.t.decided - a.t.decided)
      .slice(0, 3);
    const worst = ranked
      .filter((m) => m.wr < 0.5)
      .sort((a, b) => a.wr - b.wr || b.t.decided - a.t.decided)
      .slice(0, 3);
    return { best, worst };
  }, [games]);

  /** Who kills you most, and your win rate against each enemy champion. */
  const enemies = useMemo(() => {
    const deaths = new Map<string, number>();
    const faced = new Map<string, { games: number; decided: number; wins: number }>();
    for (const g of games) {
      for (const c of g.killedBy ?? []) deaths.set(c, (deaths.get(c) ?? 0) + 1);
      for (const c of new Set(g.enemies ?? [])) {
        const e = faced.get(c) ?? { games: 0, decided: 0, wins: 0 };
        e.games++;
        if (g.result === "Win" || g.result === "Lose") {
          e.decided++;
          if (g.result === "Win") e.wins++;
        }
        faced.set(c, e);
      }
    }
    const killers = [...deaths.entries()]
      .map(([name, count]) => ({ name, count, games: faced.get(name)?.games ?? 0 }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, ENEMY_ROWS);
    const rated = [...faced.entries()]
      .filter(([, e]) => e.decided >= MIN_MATCHUP_GAMES)
      .map(([name, e]) => ({ name, ...e, wr: e.wins / e.decided }));
    const best = rated
      .filter((e) => e.wr >= 0.5)
      .sort((a, b) => b.wr - a.wr || b.decided - a.decided)
      .slice(0, ENEMY_ROWS);
    const worst = rated
      .filter((e) => e.wr < 0.5)
      .sort((a, b) => a.wr - b.wr || b.decided - a.decided)
      .slice(0, ENEMY_ROWS);
    const totalDeaths = [...deaths.values()].reduce((a, b) => a + b, 0);
    return { killers, best, worst, totalDeaths, hasData: faced.size > 0 || deaths.size > 0 };
  }, [games]);

  /** Teammates you played with several times (duo partners, friends). */
  const partners = useMemo(() => {
    const map = new Map<string, { games: number; decided: number; wins: number; champions: Map<string, number> }>();
    for (const g of games) {
      for (const a of g.allies ?? []) {
        const e = map.get(a.name) ?? { games: 0, decided: 0, wins: 0, champions: new Map() };
        e.games++;
        if (g.result === "Win" || g.result === "Lose") {
          e.decided++;
          if (g.result === "Win") e.wins++;
        }
        if (a.champion) e.champions.set(a.champion, (e.champions.get(a.champion) ?? 0) + 1);
        map.set(a.name, e);
      }
    }
    return [...map.entries()]
      .filter(([name, e]) => e.games >= MIN_DUO_GAMES || name === duo)
      .map(([name, e]) => ({
        name,
        ...e,
        wr: e.decided ? e.wins / e.decided : null,
        main: [...e.champions.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
      }))
      .sort((a, b) => b.games - a.games || (b.wr ?? 0) - (a.wr ?? 0))
      .slice(0, DUO_ROWS);
  }, [games, duo]);

  const form = games.slice(0, FORM_GAMES).reverse();
  const filtered =
    mode !== "all" ||
    queue !== "all" ||
    champion !== "all" ||
    period !== "all" ||
    role !== "all" ||
    opponent !== "all" ||
    length !== "all" ||
    patch !== "all" ||
    season !== "all" ||
    duo !== "all";

  if (error) return <main className="app"><p className="error">{error}</p></main>;
  if (!all) return <main className="app"><p className="muted">Loading…</p></main>;
  if (played.length === 0)
    return (
      <main className="app">
        <p className="muted card">No games yet. Stats appear here once Hazuki has recorded a few games.</p>
      </main>
    );

  if (champPage)
    return (
      <ChampionPage
        champion={champPage}
        games={played.filter((g) => g.champion === champPage)}
        onBack={() => setChampPage(null)}
        onOpenGame={onOpenGame}
      />
    );

  const sortHeader = (key: SortKey, label: string, num = true) => (
    <th aria-sort={sort === key ? (key === "name" ? "ascending" : "descending") : "none"} className={num ? "num" : ""}>
      <button className={`th-btn ${sort === key ? "active" : ""}`} onClick={() => setSort(key)}>
        {label}
        <span className="sort-arrow">{sort === key ? (key === "name" ? "↑" : "↓") : ""}</span>
      </button>
    </th>
  );

  const filterOf: Record<Group, [string, (v: string) => void]> = {
    champion: [champion, setChampion],
    opponent: [opponent, setOpponent],
    role: [role, setRole],
    mode: [mode, setMode],
    queue: [queue, setQueue],
    length: [length, setLength],
    patch: [patch, setPatch],
    season: [season, setSeason],
  };
  const selectRow = (key: string) => {
    const [value, set] = filterOf[group];
    set(value === key ? "all" : key);
  };
  const rowSelected = (key: string) => filterOf[group][0] === key;

  const latestRank = rank.length ? rank[rank.length - 1] : null;
  const rankChange = rank.length > 1 ? rank[rank.length - 1].value - rank[0].value : null;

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
        {roles.length > 0 && (
          <select value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role">
            <option value="all">All roles</option>
            {roles.map((r) => (
              <option key={r} value={r}>
                {roleName(r)}
              </option>
            ))}
          </select>
        )}
        {patches.length > 0 && (
          <select value={patch} onChange={(e) => setPatch(e.target.value)} aria-label="Patch">
            <option value="all">All patches</option>
            {patches.map((p) => (
              <option key={p} value={p}>
                Patch {p}
              </option>
            ))}
          </select>
        )}
        {season !== "all" && (
          <button className="btn ghost small filter-chip" title="Remove this filter" onClick={() => setSeason("all")}>
            Season {season} ×
          </button>
        )}
        {duo !== "all" && (
          <button className="btn ghost small filter-chip" title="Remove this filter" onClick={() => setDuo("all")}>
            with {duo.split("#")[0]} ×
          </button>
        )}
        {opponent !== "all" && (
          <button className="btn ghost small filter-chip" title="Remove this filter" onClick={() => setOpponent("all")}>
            <ChampionIcon name={opponent || null} size={18} /> {opponent ? `vs ${opponent}` : "No lane opponent"} ×
          </button>
        )}
        {length !== "all" && (
          <button className="btn ghost small filter-chip" title="Remove this filter" onClick={() => setLength("all")}>
            {lengthName(length)} ×
          </button>
        )}
        {champion !== "all" && (
          <button className="btn small" onClick={() => setChampPage(champion)}>
            <ChampionIcon name={champion} size={18} /> {champion} page
          </button>
        )}
        {filtered && (
          <button
            className="btn ghost small"
            onClick={() => {
              setMode("all");
              setQueue("all");
              setChampion("all");
              setPeriod("all");
              setRole("all");
              setOpponent("all");
              setLength("all");
              setPatch("all");
              setSeason("all");
              setDuo("all");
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

          {rankQueues.length > 0 && activeRankQueue && (
            <section className="card rank-card">
              <div className="chart-head">
                <h2>Rank</h2>
                {rankQueues.length > 1 && (
                  <div className="segmented small" role="group" aria-label="Ranked queue">
                    {rankQueues.map((q) => (
                      <button key={q} className={q === activeRankQueue ? "active" : ""} onClick={() => setRankQueue(q)}>
                        {rankQueueName(q)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {rank.length > 0 ? (
                <div className="rank-body">
                  <div className="rank-summary">
                    <span className="tile-label">{rankQueueName(activeRankQueue)}</span>
                    <span className="rank-now">{latestRank && rankName(latestRank.entry)}</span>
                    {rankChange != null && (
                      <span className={`num ${rankChange > 0 ? "win-text" : rankChange < 0 ? "loss-text" : "muted"}`}>
                        {rankChange > 0 ? "+" : ""}
                        {rankChange} LP <span className="muted">in this period</span>
                      </span>
                    )}
                  </div>
                  {rank.length > 1 ? (
                    <RankLine points={rank} axisLabel={divisionAt} />
                  ) : (
                    <p className="muted small chart-empty">The chart fills in as you play more ranked games.</p>
                  )}
                </div>
              ) : (
                <p className="muted small chart-empty">No ranked games in this time range.</p>
              )}
            </section>
          )}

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

          {progress.length > 0 && (
            <section className="card">
              <div className="chart-head">
                <h2>Recent vs earlier</h2>
                <span className="muted small">
                  last {RECENT_GAMES} games compared with the {games.length - RECENT_GAMES} before
                </span>
              </div>
              <div className="progress-grid">
                {progress.map(({ metric: m, now, before }) => {
                  const diff = now - before;
                  const rel = before ? diff / Math.abs(before) : 0;
                  const flat = Math.abs(rel) < 0.03;
                  return (
                    <div key={m.value} className="progress-item">
                      <span className="tile-label">{m.label}</span>
                      <span className="progress-now num">{m.format(now)}</span>
                      <span className={`small num ${flat ? "muted" : diff > 0 ? "win-text" : "loss-text"}`}>
                        {flat ? "≈ same" : `${diff > 0 ? "▲" : "▼"} ${m.format(Math.abs(diff))}`}
                        <span className="muted"> vs {m.format(before)}</span>
                      </span>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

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
                              {(group === "champion" || (group === "opponent" && key)) && <ChampionIcon name={key} size={26} />}
                              <span>{label}</span>
                            </button>
                            {group === "champion" && key !== "Unknown" && (
                              <button className="icon-btn champ-open" title={`Open the ${label} page`} onClick={() => setChampPage(key)}>
                                <ArrowUpRight size={15} />
                              </button>
                            )}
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
              {enemies.hasData && (
                <section className="card">
                  <div className="chart-head">
                    <h2>Enemies</h2>
                    <div className="segmented small" role="group" aria-label="Enemy list">
                      {(
                        [
                          ["deaths", "Died to"],
                          ["best", "Best vs"],
                          ["worst", "Worst vs"],
                        ] as [EnemyView, string][]
                      ).map(([v, label]) => (
                        <button key={v} className={enemyView === v ? "active" : ""} onClick={() => setEnemyView(v)}>
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                  {enemyView === "deaths" ? (
                    enemies.killers.length === 0 ? (
                      <p className="muted small chart-empty">No deaths to champions in these games.</p>
                    ) : (
                      <ul className="enemy-list">
                        {enemies.killers.map((k) => (
                          <li key={k.name}>
                            <ChampionIcon name={k.name} size={24} />
                            <span className="enemy-name">{k.name}</span>
                            <span className="enemy-bar" aria-hidden>
                              <span style={{ width: `${(k.count / enemies.killers[0].count) * 100}%` }} />
                            </span>
                            <span className="num loss-text">{k.count}</span>
                            <span className="muted small num" title="Deaths per game with this champion on the enemy team">
                              {k.games ? `${(k.count / k.games).toFixed(1)}/game` : ""}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )
                  ) : (enemyView === "best" ? enemies.best : enemies.worst).length === 0 ? (
                    <p className="muted small chart-empty">
                      {enemyView === "best"
                        ? `No champion you beat at least half the time yet (${MIN_MATCHUP_GAMES}+ games against them).`
                        : `No champion you lose to more often than not (${MIN_MATCHUP_GAMES}+ games against them).`}
                    </p>
                  ) : (
                    <ul className="enemy-list">
                      {(enemyView === "best" ? enemies.best : enemies.worst).map((e) => (
                        <li key={e.name}>
                          <ChampionIcon name={e.name} size={24} />
                          <span className="enemy-name">{e.name}</span>
                          <span className="enemy-bar wr" aria-hidden>
                            <span className={e.wr >= 0.5 ? "good" : ""} style={{ width: `${e.wr * 100}%` }} />
                          </span>
                          <span className={`num ${e.wr >= 0.5 ? "win-text" : "loss-text"}`}>{pct(e.wr)}</span>
                          <span className="muted small num">
                            {e.wins}W {e.decided - e.wins}L
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <p className="muted small enemy-note">
                    {enemyView === "deaths"
                      ? `${enemies.totalDeaths} deaths to champions in ${games.length} games`
                      : "Any champion on the enemy team, not only your lane opponent"}
                    {champion !== "all" ? ` · playing ${champion}` : ""}
                  </p>
                </section>
              )}
              {partners.length > 0 && (
                <section className="card">
                  <div className="chart-head">
                    <h2>Played with</h2>
                    <span className="muted small">{MIN_DUO_GAMES}+ games on your team</span>
                  </div>
                  <ul className="matchups duo-list">
                    {partners.map((p) => (
                      <li key={p.name}>
                        <button
                          className={`matchup-row ${duo === p.name ? "selected" : ""}`}
                          title={duo === p.name ? "Remove this filter" : `Only games with ${p.name}`}
                          onClick={() => setDuo(duo === p.name ? "all" : p.name)}
                        >
                          <ChampionIcon name={p.main} size={24} />
                          <span className="duo-name">
                            {p.name.split("#")[0]}
                            <span className="muted small">#{p.name.split("#")[1] ?? ""}</span>
                          </span>
                          <span className={`num ${p.wr == null ? "muted" : p.wr >= 0.5 ? "win-text" : "loss-text"}`}>{pct(p.wr)}</span>
                          <span className="muted small num">
                            {p.wins}W {p.decided - p.wins}L
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {(matchups.best.length > 0 || matchups.worst.length > 0) && (
                <section className="card">
                  <div className="chart-head">
                    <h2>Matchups</h2>
                    <span className="muted small">{MIN_MATCHUP_GAMES}+ games</span>
                  </div>
                  <div className="matchups">
                    {[
                      ["Best", matchups.best],
                      ["Hardest", matchups.worst],
                    ].map(([title, list]) =>
                      (list as typeof matchups.best).length === 0 ? null : (
                        <div key={title as string}>
                          <span className="tile-label">{title as string}</span>
                          <ul>
                            {(list as typeof matchups.best).map((m) => (
                              <li key={m.name}>
                                <button
                                  className="matchup-row"
                                  title={`Only games against ${m.name}`}
                                  onClick={() => setOpponent(opponent === m.name ? "all" : m.name)}
                                >
                                  <ChampionIcon name={m.name} size={24} />
                                  <span>vs {m.name}</span>
                                  <span className={`num ${m.wr >= 0.5 ? "win-text" : "loss-text"}`}>{pct(m.wr)}</span>
                                  <span className="muted small num">
                                    {m.t.wins}W {m.t.decided - m.t.wins}L
                                  </span>
                                </button>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ),
                    )}
                  </div>
                </section>
              )}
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
              <VisionCard games={games} />
              <ChampionPoolCard played={played} onPick={(c) => setChampion(champion === c ? "all" : c)} />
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

/** How well a single game went, for "best / worst games": KDA plus a bonus for winning. */
const gameScore = (g: GameStats) =>
  ((g.kills ?? 0) + (g.assists ?? 0)) / Math.max(1, g.deaths ?? 0) + (g.result === "Win" ? 2 : 0);

/** Win/loss bar with games count, used in the champion page lists. */
function WinRow({ t, children, onClick, title }: { t: Totals; children: ReactNode; onClick?: () => void; title?: string }) {
  const r = winRate(t);
  const content = (
    <>
      {children}
      <span className="wr">
        <span className="wr-bar">
          <span style={{ width: `${(r ?? 0) * 100}%` }} className={r != null && r >= 0.5 ? "good" : ""} />
        </span>
        <span className="num small">{pct(r)}</span>
      </span>
      <span className="muted small num">
        {t.wins}W {t.decided - t.wins}L
      </span>
    </>
  );
  return onClick ? (
    <button className="champ-page-row" onClick={onClick} title={title}>
      {content}
    </button>
  ) : (
    <div className="champ-page-row">{content}</div>
  );
}

/** Everything about one champion: totals, roles, patches, matchups, items and the best and worst games. */
function ChampionPage(props: {
  champion: string;
  games: GameStats[];
  onBack: () => void;
  onOpenGame: (id: string) => void;
}) {
  const { champion, games, onBack, onOpenGame } = props;
  const dd = useDDragon();

  const totals = useMemo(() => {
    const t = emptyTotals();
    games.forEach((g) => add(t, g));
    return t;
  }, [games]);

  const by = (key: (g: GameStats) => string | null) => {
    const map = new Map<string, Totals>();
    for (const g of games) {
      const k = key(g);
      if (k == null) continue;
      if (!map.has(k)) map.set(k, emptyTotals());
      add(map.get(k)!, g);
    }
    return [...map.entries()];
  };

  const roles = useMemo(() => by((g) => g.position).sort((a, b) => b[1].games - a[1].games), [games]); // eslint-disable-line react-hooks/exhaustive-deps
  const patches = useMemo(() => by((g) => g.patch ?? null).sort((a, b) => comparePatch(a[0], b[0])), [games]); // eslint-disable-line react-hooks/exhaustive-deps
  const matchups = useMemo(
    () => by((g) => g.opponent).sort((a, b) => b[1].games - a[1].games || (winRate(b[1]) ?? 0) - (winRate(a[1]) ?? 0)),
    [games], // eslint-disable-line react-hooks/exhaustive-deps
  );

  /** Finished items with how often they were built and the win rate with them. */
  const items = useMemo(() => {
    const finished = dd?.finishedItems?.length ? new Set(dd.finishedItems) : null;
    const map = new Map<number, Totals>();
    for (const g of games)
      for (const id of new Set(g.items)) {
        if (finished && !finished.has(id)) continue;
        if (!map.has(id)) map.set(id, emptyTotals());
        add(map.get(id)!, g);
      }
    return [...map.entries()].sort((a, b) => b[1].games - a[1].games).slice(0, 8);
  }, [games, dd]);

  const ranked = useMemo(() => [...games].filter((g) => g.kills != null).sort((a, b) => gameScore(b) - gameScore(a)), [games]);
  const best = ranked.slice(0, 3);
  // Never the same game in both lists.
  const worst = ranked.slice(Math.max(3, ranked.length - 3)).reverse();
  const recent = games.slice(0, 10);

  const gameRow = (g: GameStats) => (
    <li key={g.id}>
      <button className="champ-game" onClick={() => onOpenGame(g.id)} title="Open game">
        <span className={`result-dot ${outcome(g)}`} />
        <span className="num">
          {g.kills ?? "–"}/<span className="loss-text">{g.deaths ?? "–"}</span>/{g.assists ?? "–"}
        </span>
        <span className="champ-game-vs">
          {g.opponent && <ChampionIcon name={g.opponent} size={20} />}
          <span className="muted small">{g.opponent ? `vs ${g.opponent}` : g.position ? roleName(g.position) : ""}</span>
        </span>
        <span className="muted small num">{shortDate(new Date(g.startedAt))}</span>
      </button>
    </li>
  );

  const wr = winRate(totals);

  return (
    <main className="app stats-page">
      <div className="stats-toolbar">
        <button className="btn ghost" onClick={onBack}>
          ← All stats
        </button>
      </div>

      <section className="card champ-hero">
        <ChampionIcon name={champion} size={72} />
        <div className="champ-hero-main">
          <h1>{champion}</h1>
          <span className="muted">
            {totals.games} game{totals.games === 1 ? "" : "s"}
            {roles.length > 0 && ` · mostly ${roleName(roles[0][0])}`}
          </span>
        </div>
        <div className="champ-hero-stats">
          <Tile label="Win rate" value={pct(wr)} sub={`${totals.wins}W ${totals.decided - totals.wins}L`} />
          <Tile
            label="KDA"
            value={kda(totals).toFixed(2)}
            sub={`${avg(totals.kills, totals.games)} / ${avg(totals.deaths, totals.games)} / ${avg(totals.assists, totals.games)}`}
          />
          <Tile label="CS / min" value={fixed(csMin(totals))} />
          <Tile label="Damage / game" value={avgDamage(totals) == null ? "—" : Math.round(avgDamage(totals)!).toLocaleString()} />
        </div>
      </section>

      <div className="champ-grid">
        <section className="card">
          <div className="chart-head">
            <h2>Matchups</h2>
            <span className="muted small">lane opponents</span>
          </div>
          {matchups.length === 0 ? (
            <p className="muted small chart-empty">No lane opponents known for these games.</p>
          ) : (
            <div className="champ-page-list">
              {matchups.slice(0, 10).map(([name, t]) => (
                <WinRow key={name} t={t}>
                  <ChampionIcon name={name} size={24} />
                  <span>
                    vs {name} <span className="muted small">· {t.games}</span>
                  </span>
                </WinRow>
              ))}
            </div>
          )}
        </section>

        <section className="card">
          <div className="chart-head">
            <h2>Items</h2>
            <span className="muted small">{dd?.finishedItems?.length ? "finished items" : "items"} at game end</span>
          </div>
          {items.length === 0 ? (
            <p className="muted small chart-empty">No item data for these games.</p>
          ) : (
            <div className="champ-page-list">
              {items.map(([id, t]) => {
                const name = dd?.itemNames?.[id] ?? `Item ${id}`;
                return (
                  <WinRow key={id} t={t}>
                    <ItemIcon id={id} name={name} size={24} />
                    <span>
                      {name} <span className="muted small">· {t.games}</span>
                    </span>
                  </WinRow>
                );
              })}
            </div>
          )}
        </section>

        <section className="card">
          <div className="chart-head">
            <h2>By patch</h2>
          </div>
          {patches.length === 0 ? (
            <p className="muted small chart-empty">Patches are filled in from the League client's match history while it's open.</p>
          ) : (
            <div className="champ-page-list">
              {patches.map(([p, t]) => (
                <WinRow key={p} t={t}>
                  <span className="champ-page-label">
                    Patch {p} <span className="muted small">· {t.games}</span>
                  </span>
                </WinRow>
              ))}
            </div>
          )}
          {roles.length > 1 && (
            <>
              <div className="chart-head champ-sub-head">
                <h2>By role</h2>
              </div>
              <div className="champ-page-list">
                {roles.map(([r, t]) => (
                  <WinRow key={r} t={t}>
                    <span className="champ-page-label">
                      {roleName(r)} <span className="muted small">· {t.games}</span>
                    </span>
                  </WinRow>
                ))}
              </div>
            </>
          )}
        </section>

        <section className="card">
          <div className="chart-head">
            <h2>Best games</h2>
          </div>
          <ul className="champ-games">{best.map(gameRow)}</ul>
          {worst.length > 0 && (
            <>
              <div className="chart-head champ-sub-head">
                <h2>Worst games</h2>
              </div>
              <ul className="champ-games">{worst.map(gameRow)}</ul>
            </>
          )}
        </section>

        <section className="card">
          <div className="chart-head">
            <h2>Recent games</h2>
            <span className="muted small">last {recent.length}</span>
          </div>
          <ul className="champ-games">{recent.map(gameRow)}</ul>
        </section>
      </div>
    </main>
  );
}
