/** Filter choices shared by the Library/Stats tabs and their defaults in Settings. */

export type Period = "all" | "30d" | "7d" | "last20";
export type Group = "champion" | "opponent" | "role" | "mode" | "queue" | "length" | "patch" | "season";
export type Metric = "kda" | "csMin" | "damage" | "vision" | "goldMin";
export type ResultFilter = "all" | "Win" | "Lose";
export type DateFilter = "all" | "today" | "week" | "month";

export const PERIODS: { value: Period; label: string }[] = [
  { value: "all", label: "All time" },
  { value: "30d", label: "30 days" },
  { value: "7d", label: "7 days" },
  { value: "last20", label: "Last 20" },
];

export const GROUPS: { value: Group; label: string }[] = [
  { value: "champion", label: "Champion" },
  { value: "opponent", label: "Matchup" },
  { value: "role", label: "Role" },
  { value: "mode", label: "Game mode" },
  { value: "queue", label: "Queue" },
  { value: "length", label: "Game length" },
  { value: "patch", label: "Patch" },
  { value: "season", label: "Season" },
];

export const METRIC_LABELS: Record<Metric, string> = {
  kda: "KDA",
  csMin: "CS/min",
  damage: "Damage",
  vision: "Vision",
  goldMin: "Gold/min",
};

export const RESULTS: { value: ResultFilter; label: string }[] = [
  { value: "all", label: "Wins & losses" },
  { value: "Win", label: "Wins" },
  { value: "Lose", label: "Losses" },
];

export const DATES: { value: DateFilter; label: string }[] = [
  { value: "all", label: "Any time" },
  { value: "today", label: "Today" },
  { value: "week", label: "Last 7 days" },
  { value: "month", label: "Last 30 days" },
];
