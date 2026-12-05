// Champion and item icons from Riot's Data Dragon CDN.
//
// The latest patch version and the champion name → asset id map are cached in
// localStorage for a few hours. Images themselves are cached by the webview.
// Everything degrades to text when offline.

import { useEffect, useState } from "react";

const BASE = "https://ddragon.leagueoflegends.com";
const CACHE_KEY = "hazuki.ddragon.v3";
const TTL_MS = 6 * 60 * 60 * 1000;

export interface DDragon {
  version: string;
  /** Normalized display name / asset id → asset id (e.g. "wukong" → "MonkeyKing"). */
  champions: Record<string, string>;
  /** Ids of completed items (nothing builds out of them, 1000+ gold). */
  finishedItems: number[];
  /** Item id → display name. */
  itemNames: Record<number, string>;
}

/** "Cho'Gath" → "chogath", "Nunu & Willump" → "nunuwillump". */
const normalize = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, "");

function readCache(): DDragon | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const { savedAt, data } = JSON.parse(raw);
    return Date.now() - savedAt < TTL_MS ? data : null;
  } catch {
    return null;
  }
}

function writeCache(data: DDragon) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ savedAt: Date.now(), data }));
  } catch {
    // Storage full or unavailable: just refetch next time.
  }
}

async function fetchDDragon(): Promise<DDragon> {
  const versions: string[] = await (await fetch(`${BASE}/api/versions.json`)).json();
  const version = versions[0];
  const res = await fetch(`${BASE}/cdn/${version}/data/en_US/champion.json`);
  const data: Record<string, { id: string; name: string }> = (await res.json()).data;
  const champions: Record<string, string> = {};
  for (const c of Object.values(data)) {
    champions[normalize(c.name)] = c.id;
    champions[normalize(c.id)] = c.id;
  }
  let finishedItems: number[] = [];
  const itemNames: Record<number, string> = {};
  try {
    const items: Record<string, { name: string; into?: string[]; gold?: { total: number; purchasable: boolean } }> = (
      await (await fetch(`${BASE}/cdn/${version}/data/en_US/item.json`)).json()
    ).data;
    finishedItems = Object.entries(items)
      .filter(([, i]) => !i.into?.length && i.gold?.purchasable && i.gold.total >= 1000)
      .map(([id]) => Number(id));
    for (const [id, i] of Object.entries(items)) itemNames[Number(id)] = i.name;
  } catch {
    // Item data is optional (finished items and names).
  }
  return { version, champions, finishedItems, itemNames };
}

let loading: Promise<DDragon | null> | null = null;

export function loadDDragon(): Promise<DDragon | null> {
  const cached = readCache();
  if (cached) return Promise.resolve(cached);
  loading ??= fetchDDragon()
    .then((d) => {
      writeCache(d);
      return d;
    })
    .catch(() => {
      loading = null; // allow a retry later (e.g. came back online)
      return null;
    });
  return loading;
}

/** Data Dragon info, or null while loading / offline. */
export function useDDragon(): DDragon | null {
  const [dd, setDd] = useState<DDragon | null>(readCache);
  useEffect(() => {
    if (!dd) loadDDragon().then(setDd);
  }, [dd]);
  return dd;
}

export function championIconUrl(dd: DDragon | null, name: string | null | undefined): string | null {
  if (!dd || !name) return null;
  const id = dd.champions[normalize(name)];
  return id ? `${BASE}/cdn/${dd.version}/img/champion/${id}.png` : null;
}

export function itemIconUrl(dd: DDragon | null, itemId: number | null | undefined): string | null {
  if (!dd || !itemId) return null;
  return `${BASE}/cdn/${dd.version}/img/item/${itemId}.png`;
}
