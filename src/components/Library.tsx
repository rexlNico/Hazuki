import { useEffect, useMemo, useState } from "react";
import { DATES, type DateFilter, type ResultFilter } from "../viewOptions";
import { ChampionIcon } from "./Icons";
import { CloudCheck, CloudOff, StickyNote } from "lucide-react";
import { useCloudEnabled } from "../uploads";
import {
  POSITIONS,
  formatBytes,
  formatDuration,
  formatTime,
  getViewDefaults,
  onGameEvent,
  onGameSaved,
  queueName,
  setFavorite,
  type GameEvent,
  type GameSummary,
  type Status,
} from "../api";

const MAX_FEED = 50;

type SortOrder = "newest" | "oldest" | "biggest";
const SORTS: [SortOrder, string][] = [
  ["newest", "Newest first"],
  ["oldest", "Oldest first"],
  ["biggest", "Biggest recordings"],
];

const RESULT_SEGMENTS: [ResultFilter, string][] = [
  ["all", "All"],
  ["Win", "Wins"],
  ["Lose", "Losses"],
];

const DATE_RANGES: Record<Exclude<DateFilter, "all">, number> = {
  today: 1,
  week: 7,
  month: 30,
};

/** Champion and queue filters live in the app, so the sidebar can set them too. */
export interface LibraryFilter {
  champion: string;
  queue: string;
}

function describeEvent(e: GameEvent): string {
  switch (e.EventName) {
    case "ChampionKill":
      return `${e.KillerName} killed ${e.VictimName}`;
    case "Multikill":
      return `${e.KillerName} multikill ×${e.KillStreak}`;
    case "DragonKill":
      return `${e.KillerName} slew ${e.DragonType ?? ""} dragon`;
    case "BaronKill":
      return `${e.KillerName} slew Baron`;
    case "HeraldKill":
      return `${e.KillerName} slew Herald`;
    case "TurretKilled":
      return `${e.KillerName} destroyed a turret`;
    case "InhibKilled":
      return `${e.KillerName} destroyed an inhibitor`;
    case "GameEnd":
      return `Game ended: ${e.Result}`;
    default:
      return e.EventName;
  }
}

function startOfDay(daysAgo: number) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (daysAgo - 1));
  return d.getTime();
}

/** Losses in a row that count as a tilt warning. */
const TILT_STREAK = 3;

/** The games of one day, newest first. */
interface Day {
  key: string;
  start: number;
  games: GameSummary[];
}

interface Tally {
  wins: number;
  losses: number;
  /** Longest run of losses / wins in a row. */
  lossStreak: number;
  winStreak: number;
  /** The list ends on this many losses in a row. */
  endsOnLosses: number;
  /** LP won or lost, over the games that have it (null when none do). */
  lp: number | null;
}

/** Wins, losses, streaks and LP of some games (newest first). */
function tally(games: GameSummary[]): Tally {
  let run = 0,
    runKind = "",
    lossStreak = 0,
    winStreak = 0;
  for (const g of [...games].reverse()) {
    if (g.result !== "Win" && g.result !== "Lose") continue;
    run = g.result === runKind ? run + 1 : 1;
    runKind = g.result;
    if (runKind === "Lose") lossStreak = Math.max(lossStreak, run);
    else winStreak = Math.max(winStreak, run);
  }
  const lpGames = games.filter((g) => g.lpChange != null);
  return {
    wins: games.filter((g) => g.result === "Win").length,
    losses: games.filter((g) => g.result === "Lose").length,
    lossStreak,
    winStreak,
    endsOnLosses: runKind === "Lose" ? run : 0,
    lp: lpGames.length ? lpGames.reduce((sum, g) => sum + (g.lpChange ?? 0), 0) : null,
  };
}

const minutes = (g: GameSummary) => (g.endedAt ? (Date.parse(g.endedAt) - Date.parse(g.startedAt)) / 60_000 : 0);
const dayKey = (t: number) => new Date(t).toDateString();

/** Games (newest first) → days (newest first). */
function groupDays(games: GameSummary[]): Day[] {
  const out: Day[] = [];
  for (const g of games) {
    const t = Date.parse(g.startedAt);
    const key = dayKey(t);
    const last = out[out.length - 1];
    if (last?.key === key) last.games.push(g);
    else out.push({ key, start: t, games: [g] });
  }
  return out;
}

/** Win rate, KDA, CS per minute and LP of the games shown. */
function LibrarySummary({ games }: { games: GameSummary[] }) {
  const t = tally(games);
  const decided = t.wins + t.losses;
  const k = games.reduce((sum, g) => sum + (g.kills ?? 0) + (g.assists ?? 0), 0);
  const d = games.reduce((sum, g) => sum + (g.deaths ?? 0), 0);
  const withKda = games.some((g) => g.kills != null);
  const withCs = games.filter((g) => g.cs != null && minutes(g) > 0);
  const csMin = withCs.length ? withCs.reduce((sum, g) => sum + g.cs! / minutes(g), 0) / withCs.length : null;
  const rank = games.find((g) => g.rank)?.rank;
  return (
    <div className="kpis num">
      <div className="kpi">
        <span>
          Win rate · {games.length} game{games.length === 1 ? "" : "s"}
        </span>
        <strong>{decided ? `${Math.round((t.wins / decided) * 100)}%` : "—"}</strong>
      </div>
      <div className="kpi">
        <span>KDA</span>
        <strong>{withKda ? (k / Math.max(1, d)).toFixed(2) : "—"}</strong>
      </div>
      <div className="kpi">
        <span>CS / min</span>
        <strong>{csMin != null ? csMin.toFixed(1) : "—"}</strong>
      </div>
      <div className="kpi">
        <span>{rank ?? "Unranked"}</span>
        <strong className={t.lp == null ? "" : t.lp >= 0 ? "w" : "l"}>{t.lp != null ? lpText(t.lp) : "—"}</strong>
      </div>
    </div>
  );
}

/** Days opened or closed by hand, until the app closes. */
const dayOpen = new Map<string, boolean>();
const isToday = (t: number) => dayKey(t) === dayKey(Date.now());
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const lpText = (lp: number) => `${lp > 0 ? "+" : lp < 0 ? "−" : "±"}${Math.abs(lp)} LP`;

function dayLabel(t: number) {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (isToday(t)) return "Today";
  if (dayKey(t) === yesterday.toDateString()) return "Yesterday";
  return new Date(t).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}

export default function Library({
  status,
  games,
  setGames,
  filter,
  setFilter,
  onOpen,
}: {
  status: Status | null;
  games: GameSummary[];
  setGames: (update: (list: GameSummary[]) => GameSummary[]) => void;
  filter: LibraryFilter;
  setFilter: (f: LibraryFilter) => void;
  onOpen: (id: string) => void;
}) {
  const [feed, setFeed] = useState<GameEvent[]>([]);
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [search, setSearch] = useState("");
  const { champion, queue } = filter;
  const [role, setRole] = useState("all");
  const [result, setResult] = useState<ResultFilter>("all");
  const [date, setDate] = useState<DateFilter>("all");
  const [moreFilters, setMoreFilters] = useState(false);
  const [sort, setSort] = useState<SortOrder>("newest");
  // Start with the default filters from the settings (the queue one is set by the app).
  useEffect(() => {
    getViewDefaults().then(({ library: d }) => {
      if (!d) return;
      if (d.role && d.role in POSITIONS) setRole(d.role);
      if (d.result === "Win" || d.result === "Lose") setResult(d.result);
      if (d.date && d.date in DATE_RANGES) setDate(d.date as DateFilter);
      if (d.favoritesOnly) setFavoritesOnly(true);
    });
  }, []);

  useEffect(() => {
    const unlisten = [
      onGameEvent((e) => setFeed((f) => [e, ...f].slice(0, MAX_FEED))),
      onGameSaved(() => setFeed([])),
    ];
    return () => unlisten.forEach((p) => p.then((fn) => fn()));
  }, []);

  const cloudEnabled = useCloudEnabled();

  const toggleFavorite = async (g: GameSummary) => {
    await setFavorite(g.id, !g.favorite);
    setGames((list) => list.map((x) => (x.id === g.id ? { ...x, favorite: !g.favorite } : x)));
  };

  const champions = useMemo(
    () => [...new Set(games.map((g) => g.champion).filter(Boolean) as string[])].sort(),
    [games],
  );
  const queues = useMemo(() => {
    const list = new Set(games.map((g) => g.queueId).filter((q) => q != null) as number[]);
    // Keep a default queue selectable even before a game of it exists.
    if (queue !== "all") list.add(Number(queue));
    return [...list];
  }, [games, queue]);

  const matching = games.filter(
    (g) =>
      (!favoritesOnly || g.favorite) &&
      matches(g, search) &&
      (champion === "all" || g.champion === champion) &&
      (queue === "all" || String(g.queueId) === queue) &&
      (role === "all" || g.position === role) &&
      (result === "all" || g.result === result) &&
      (date === "all" || Date.parse(g.startedAt) >= startOfDay(DATE_RANGES[date])),
  );
  const filtered =
    sort === "oldest"
      ? [...matching].reverse()
      : sort === "biggest"
        ? [...matching].sort((a, b) => (b.videoBytes ?? 0) - (a.videoBytes ?? 0))
        : matching;
  // Days only make sense in time order (newest first).
  const grouped = sort === "newest";
  const inGame = status?.gameId != null;
  const cols = 9 + (cloudEnabled ? 1 : 0);

  const row = (g: GameSummary) => {
    const mins = minutes(g);
    const t = Date.parse(g.startedAt);
    return (
      <tr key={g.id} className="g" onClick={() => onOpen(g.id)}>
        <td>
          <span className={`res ${g.result === "Win" ? "win" : g.result === "Lose" ? "loss" : ""}`} aria-label={g.result ?? "No result"} />
        </td>
        <td>
          <div className="champ">
            <ChampionIcon name={g.champion} size={22} />
            <span>{g.champion ?? "Unknown"}</span>
            {g.opponent && <span className="faint">vs {g.opponent}</span>}
            {(g.notes || g.markerCount > 0) && <StickyNote size={12} className="faint" aria-label="Has notes" />}
            <button
              className={`fav ${g.favorite ? "on" : ""}`}
              title={g.favorite ? "Favourite: click to remove" : "Favourite (never auto-deleted)"}
              aria-pressed={g.favorite}
              onClick={(e) => {
                e.stopPropagation();
                toggleFavorite(g);
              }}
            >
              {g.favorite ? "★" : "☆"}
            </button>
          </div>
        </td>
        <td className="muted">
          {queueName(g.queueId)}
        </td>
        <td className="num">
          {g.kills ?? "–"} / <span className="l">{g.deaths ?? "–"}</span> / {g.assists ?? "–"}
        </td>
        <td className="num muted">
          {g.cs ?? "—"}
          {g.cs != null && mins > 0 && <span className="faint"> ({(g.cs / mins).toFixed(1)})</span>}
        </td>
        <td className="num muted">{formatDuration(g.startedAt, g.endedAt)}</td>
        <td className={`num ${(g.lpChange ?? 0) > 0 ? "w" : "l"}`} title={g.rank ? `${g.rank} after this game` : undefined}>
          {g.lpChange != null ? lpText(g.lpChange) : ""}
        </td>
        <td className="muted num">
          {g.highlightCount} <span className="faint">hl</span> · {g.clipCount} <span className="faint">clips</span>
        </td>
        <td className="muted" title={new Date(t).toLocaleString()}>
          {sort === "biggest"
            ? formatBytes(g.videoBytes)
            : grouped
              ? clock(t)
              : `${new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short" })} ${clock(t)}`}
        </td>
        {cloudEnabled && (
          <td>
            <CloudStatus game={g} />
          </td>
        )}
      </tr>
    );
  };

  // Today starts open, older days closed; with a filter or search on, all
  // start open so the matches aren't hidden.
  const [, rerender] = useState(0);
  const narrowed = matching.length < games.length;
  const isOpen = (d: Day) => dayOpen.get(d.key) ?? (narrowed || isToday(d.start));
  const toggleDay = (d: Day) => {
    dayOpen.set(d.key, !isOpen(d));
    rerender((n) => n + 1);
  };

  const dayRow = (d: Day) => {
    const t = tally(d.games);
    const open = isOpen(d);
    return (
      <tr key={`d-${d.key}`} className="day">
        <td colSpan={cols}>
          <button className="day-toggle" aria-expanded={open} onClick={() => toggleDay(d)} title={open ? "Hide these games" : "Show these games"}>
            <span className="faint">{open ? "▾" : "▸"}</span> {dayLabel(d.start)}
            {!open && (
              <span className="faint">
                {" "}
                · {d.games.length} game{d.games.length === 1 ? "" : "s"}
              </span>
            )}
          </button>
          <span className="day-sum num">
            {t.lossStreak >= TILT_STREAK ? (
              <span
                className="pill l"
                title={t.endsOnLosses >= TILT_STREAK ? "The day ended on a losing streak" : "Longest losing streak this day"}
              >
                {t.lossStreak} losses in a row
              </span>
            ) : t.winStreak >= TILT_STREAK ? (
              <span className="pill w">{t.winStreak} wins in a row</span>
            ) : null}
            {t.wins}W {t.losses}L
            {t.lp != null && (
              <>
                {" · "}
                <span className={t.lp >= 0 ? "w" : "l"}>{lpText(t.lp)}</span>
              </>
            )}
          </span>
        </td>
      </tr>
    );
  };

  const chips: [string, () => void][] = [
    ...(champion !== "all" ? ([[champion, () => setFilter({ ...filter, champion: "all" })]] as [string, () => void][]) : []),
    ...(queue !== "all" ? ([[queueName(Number(queue)), () => setFilter({ ...filter, queue: "all" })]] as [string, () => void][]) : []),
  ];
  const extraFilters = (role !== "all" ? 1 : 0) + (date !== "all" ? 1 : 0) + (sort !== "newest" ? 1 : 0) + (favoritesOnly ? 1 : 0);

  return (
    <div className="page lib">
      {inGame && (
        <section className="pane live-pane">
          <h4>
            Current game <span className="num">{status?.eventCount} events</span>
          </h4>
          <p className="live-game">
            <ChampionIcon name={status?.champion} size={22} />
            {status?.champion ?? "Loading…"} · {queueName(status?.queueId ?? null)}
          </p>
          {feed.length > 0 && (
            <ul className="feed">
              {feed.map((e) => (
                <li key={e.EventID}>
                  <span className="time">{formatTime(e.EventTime)}</span>
                  {describeEvent(e)}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <div className="toolbar">
        <label className="search">
          <span className="faint">⌕</span>
          <input
            id="lib-search"
            value={search}
            placeholder="Search champions, opponents, queues…"
            autoComplete="off"
            onChange={(e) => setSearch(e.target.value)}
          />
          <kbd>Ctrl K</kbd>
        </label>
        <div className="seg" role="group" aria-label="Result">
          {RESULT_SEGMENTS.map(([value, label]) => (
            <button key={value} className={result === value ? "on" : ""} aria-pressed={result === value} onClick={() => setResult(value)}>
              {label}
            </button>
          ))}
        </div>
        {chips.map(([label, clear]) => (
          <button key={label} className="chip on" onClick={clear} title="Remove this filter">
            {label} ✕
          </button>
        ))}
        <button
          className={`chip ${moreFilters || extraFilters ? "on" : ""}`}
          aria-expanded={moreFilters}
          onClick={() => setMoreFilters(!moreFilters)}
          title="Champion, queue, role, date, favourites and order"
        >
          Filters{extraFilters ? <b> {extraFilters}</b> : ""}
        </button>
      </div>

      {moreFilters && (
        <div className="toolbar more-filters">
          <select value={champion} onChange={(e) => setFilter({ ...filter, champion: e.target.value })} aria-label="Champion">
            <option value="all">All champions</option>
            {champions.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
          <select value={queue} onChange={(e) => setFilter({ ...filter, queue: e.target.value })} aria-label="Queue">
            <option value="all">All queues</option>
            {queues.map((q) => (
              <option key={q} value={q}>
                {queueName(q)}
              </option>
            ))}
          </select>
          <select value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role">
            <option value="all">All roles</option>
            {Object.entries(POSITIONS).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <select value={date} onChange={(e) => setDate(e.target.value as DateFilter)} aria-label="Date">
            {DATES.map((d) => (
              <option key={d.value} value={d.value}>
                {d.label}
              </option>
            ))}
          </select>
          <select value={sort} onChange={(e) => setSort(e.target.value as SortOrder)} aria-label="Order">
            {SORTS.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
          <button className={`chip ${favoritesOnly ? "on" : ""}`} aria-pressed={favoritesOnly} onClick={() => setFavoritesOnly(!favoritesOnly)}>
            ★ Favourites only
          </button>
        </div>
      )}

      <LibrarySummary games={filtered} />

      <table className="games">
        <thead>
          <tr>
            <th />
            <th>Champion</th>
            <th>Queue</th>
            <th>KDA</th>
            <th>CS</th>
            <th>Length</th>
            <th>LP</th>
            <th>Moments</th>
            <th>{sort === "biggest" ? "Size" : "Time"}</th>
            {cloudEnabled && <th />}
          </tr>
        </thead>
        <tbody>
          {filtered.length === 0 ? (
            <tr>
              <td colSpan={cols} className="muted empty-row">
                {games.length === 0 ? "No games yet. Start a game and it will appear here." : "No games match these filters."}
              </td>
            </tr>
          ) : grouped ? (
            groupDays(filtered).flatMap((d) => [dayRow(d), ...(isOpen(d) ? d.games.map(row) : [])])
          ) : (
            filtered.map(row)
          )}
        </tbody>
      </table>
    </div>
  );
}

/** Green cloud when the full recording is backed up, grey when it isn't yet; nothing without a recording. */
function CloudStatus({ game: g }: { game: GameSummary }) {
  if (!g.cloudVideo) {
    if (!g.hasVideo) return <span className="cloud-status" />;
    return (
      <span className="cloud-status none" title="Full recording is not in the cloud">
        <CloudOff size={15} />
      </span>
    );
  }
  const clips = g.clipCount ? ` · ${g.cloudClips} of ${g.clipCount} clips too` : "";
  return (
    <span className="cloud-status full" title={`Full recording is in the cloud${clips}`}>
      <CloudCheck size={15} />
    </span>
  );
}

/** Every word of the search appears in the champion, opponent, queue, notes or either team. */
function matches(g: GameSummary, search: string): boolean {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const players = [...(g.teams?.ally ?? []), ...(g.teams?.enemy ?? [])].join(" ");
  const role = g.position ? POSITIONS[g.position] ?? "" : "";
  const text = `${g.champion ?? ""} ${g.opponent ?? ""} ${role} ${queueName(g.queueId)} ${g.notes} ${players}`.toLowerCase();
  return words.every((w) => text.includes(w));
}
