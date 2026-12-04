import { useState } from "react";
import {
  Bug,
  Castle,
  Crown,
  Eye,
  Flame,
  Gem,
  Handshake,
  Keyboard,
  Scissors,
  Skull,
  Sparkles,
  Sword,
  Swords,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { championIconUrl, itemIconUrl, useDDragon } from "../ddragon";
import type { ClipKind, Moment } from "../api";

const MOMENT_ICONS: Record<string, LucideIcon> = {
  kill: Sword,
  multikill: Swords,
  death: Skull,
  assist: Handshake,
  dragon: Flame,
  baron: Crown,
  herald: Eye,
  voidgrub: Bug,
  atakhan: Zap,
  turret: Castle,
  inhibitor: Gem,
};

/** Small glyph for a highlight moment (sword, skull, flame, tower, ...). */
export function MomentIcon({ icon, size = 12 }: { icon: Moment["icon"]; size?: number }) {
  const Glyph = MOMENT_ICONS[icon] ?? Sparkles;
  return <Glyph size={size} strokeWidth={2.25} aria-hidden />;
}

const CLIP_ICONS: Record<ClipKind, [LucideIcon, string]> = {
  auto: [Sparkles, "Automatic highlight clip"],
  manual: [Scissors, "Exported from the clip editor"],
  hotkey: [Keyboard, "Saved with the clip hotkey"],
};

export function ClipKindIcon({ kind }: { kind: ClipKind }) {
  const [Glyph, title] = CLIP_ICONS[kind];
  return (
    <span className="clip-kind" title={title}>
      <Glyph size={14} aria-hidden />
    </span>
  );
}

/** Square champion portrait; initials if the icon can't be loaded. */
export function ChampionIcon({ name, size = 32 }: { name: string | null | undefined; size?: number }) {
  const dd = useDDragon();
  const [failed, setFailed] = useState(false);
  const url = championIconUrl(dd, name);
  const style = { width: size, height: size };

  if (!url || failed) {
    return (
      <span className="champ-icon fallback" style={{ ...style, fontSize: size * 0.4 }} title={name ?? undefined}>
        {(name ?? "?").slice(0, 2)}
      </span>
    );
  }
  return (
    <img
      className="champ-icon"
      src={url}
      alt={name ?? ""}
      title={name ?? undefined}
      style={style}
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}

/** Item icon with its name as tooltip; a text chip if the icon is missing (e.g. new Arena items). */
export function ItemIcon({ id, name, size = 36 }: { id: number; name: string; size?: number }) {
  const dd = useDDragon();
  const [failed, setFailed] = useState(false);
  const url = itemIconUrl(dd, id);

  if (!url || failed) {
    return <span className="item-fallback">{name}</span>;
  }
  return (
    <img
      className="item-icon"
      src={url}
      alt={name}
      title={name}
      style={{ width: size, height: size }}
      loading="lazy"
      onError={() => setFailed(true)}
    />
  );
}
