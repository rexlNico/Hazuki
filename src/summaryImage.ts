// Draws a shareable game summary card (PNG) on a canvas: champion, result,
// KDA, key numbers, final items and both teams. Icons come from Data Dragon,
// which allows cross-origin use, so the canvas stays exportable.

import type { GameDetail } from "./api";
import { queueName } from "./api";
import { championIconUrl, itemIconUrl, loadDDragon } from "./ddragon";

const W = 1200;
const H = 630;
const FONT = '"Segoe UI", system-ui, sans-serif';
const COLORS = {
  bg: "#12141a",
  panel: "#1b1e27",
  text: "#e8eaf0",
  muted: "#8b90a0",
  win: "#3fb984",
  loss: "#e05a5a",
  accent: "#7c8cff",
};

const ROLE: Record<string, string> = { TOP: "Top", JUNGLE: "Jungle", MIDDLE: "Mid", BOTTOM: "Bot", UTILITY: "Support" };

function loadImage(url: string | null): Promise<HTMLImageElement | null> {
  if (!url) return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

function icon(ctx: CanvasRenderingContext2D, img: HTMLImageElement | null, x: number, y: number, size: number, ring?: string) {
  ctx.save();
  roundRect(ctx, x, y, size, size, size * 0.14);
  ctx.fillStyle = COLORS.panel;
  ctx.fill();
  if (img) {
    ctx.clip();
    ctx.drawImage(img, x, y, size, size);
  }
  ctx.restore();
  if (ring) {
    roundRect(ctx, x - 2, y - 2, size + 4, size + 4, size * 0.16);
    ctx.strokeStyle = ring;
    ctx.lineWidth = 3;
    ctx.stroke();
  }
}

const fmt = (n: number | null | undefined) => (n == null ? "—" : Math.round(n).toLocaleString());
const time = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** Render the card and return it as a PNG blob. */
export async function renderSummary(detail: GameDetail): Promise<Blob> {
  const dd = await loadDDragon();
  const s = detail.stats;
  const teams = detail.teams;
  const won = s.result === "Win";
  const lost = s.result === "Lose";
  const resultColor = won ? COLORS.win : lost ? COLORS.loss : COLORS.muted;

  const [champ, items, ally, enemy] = await Promise.all([
    loadImage(championIconUrl(dd, s.champion)),
    Promise.all(s.items.slice(0, 6).map((id) => loadImage(itemIconUrl(dd, id)))),
    Promise.all((teams?.ally ?? []).map((c) => loadImage(championIconUrl(dd, c)))),
    Promise.all((teams?.enemy ?? []).map((c) => loadImage(championIconUrl(dd, c)))),
  ]);

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d")!;

  // Background with a soft glow in the result colour.
  ctx.fillStyle = COLORS.bg;
  ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(160, 120, 20, 160, 120, 700);
  glow.addColorStop(0, `${resultColor}33`);
  glow.addColorStop(1, "transparent");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = resultColor;
  ctx.fillRect(0, 0, 10, H);

  // Header: champion, result, game line.
  icon(ctx, champ, 60, 56, 140, resultColor);
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = COLORS.text;
  ctx.font = `700 56px ${FONT}`;
  ctx.fillText(s.champion ?? "Unknown", 230, 112);
  ctx.fillStyle = resultColor;
  ctx.font = `700 30px ${FONT}`;
  const resultText = won ? "Victory" : lost ? "Defeat" : "No result";
  ctx.fillText(resultText, 232, 156);
  const resultWidth = ctx.measureText(resultText).width;
  ctx.fillStyle = COLORS.muted;
  ctx.font = `400 24px ${FONT}`;
  const line = [
    queueName(s.queueId),
    s.position ? ROLE[s.position] ?? s.position : null,
    s.duration ? time(s.duration) : null,
    new Date(s.startedAt).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }),
    s.patch ? `Patch ${s.patch}` : null,
  ]
    .filter(Boolean)
    .join("  ·  ");
  ctx.fillText(line, 232 + resultWidth + 20, 155);

  // KDA.
  const kda = `${s.kills ?? "–"} / ${s.deaths ?? "–"} / ${s.assists ?? "–"}`;
  ctx.fillStyle = COLORS.text;
  ctx.font = `700 64px ${FONT}`;
  ctx.fillText(kda, 60, 290);
  const ratio = s.kills != null && s.deaths != null && s.assists != null ? (s.kills + s.assists) / Math.max(1, s.deaths) : null;
  ctx.fillStyle = COLORS.muted;
  ctx.font = `400 24px ${FONT}`;
  ctx.fillText(ratio == null ? "KDA" : `${ratio.toFixed(2)} KDA`, 62, 326);

  // Number tiles.
  const minutes = s.duration ? s.duration / 60 : null;
  const tiles: [string, string][] = [
    ["CS", s.cs == null ? "—" : `${s.cs}${minutes ? `  (${(s.cs / minutes).toFixed(1)}/m)` : ""}`],
    ["Damage", fmt(s.damage)],
    ["Gold", fmt(s.gold)],
    ["Vision", fmt(s.vision)],
  ];
  const tileW = 250;
  tiles.forEach(([label, value], i) => {
    const x = 60 + i * (tileW + 16);
    roundRect(ctx, x, 392, tileW, 96, 14);
    ctx.fillStyle = COLORS.panel;
    ctx.fill();
    ctx.fillStyle = COLORS.muted;
    ctx.font = `600 18px ${FONT}`;
    ctx.fillText(label.toUpperCase(), x + 20, 426);
    ctx.fillStyle = COLORS.text;
    ctx.font = `700 32px ${FONT}`;
    ctx.fillText(value, x + 20, 468);
  });

  // Final items.
  items.forEach((img, i) => icon(ctx, img, 60 + i * 66, 516, 56));

  // Teams on the right: yours on top, the enemy below.
  const teamX = W - 60 - 5 * 62 + 6;
  const drawTeam = (imgs: (HTMLImageElement | null)[], names: string[], y: number, color: string, label: string) => {
    if (!names.length) return;
    ctx.fillStyle = color;
    ctx.font = `600 18px ${FONT}`;
    ctx.fillText(label, teamX, y - 12);
    imgs.slice(0, 5).forEach((img, i) =>
      icon(ctx, img, teamX + i * 62, y, 52, names[i] === s.champion && label === "YOUR TEAM" ? COLORS.accent : undefined),
    );
  };
  drawTeam(ally, teams?.ally ?? [], 236, COLORS.win, "YOUR TEAM");
  drawTeam(enemy, teams?.enemy ?? [], 318, COLORS.loss, "ENEMY TEAM");

  // Footer.
  ctx.fillStyle = COLORS.muted;
  ctx.font = `400 18px ${FONT}`;
  ctx.textAlign = "right";
  ctx.fillText("Recorded with Hazuki", W - 60, H - 40);
  ctx.textAlign = "left";

  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("could not create the image"))), "image/png"),
  );
}

/** "Ahri 2026-12-05 Victory" */
export function summaryName(detail: GameDetail): string {
  const s = detail.stats;
  const d = new Date(s.startedAt);
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return `${s.champion ?? "Game"} ${date} ${s.result === "Win" ? "Victory" : s.result === "Lose" ? "Defeat" : ""}`.trim();
}
