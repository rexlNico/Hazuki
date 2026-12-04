import { useState } from "react";
import { formatTime, type BuildEntry } from "../api";
import { ItemIcon } from "./Icons";

/** Purchases this close together count as one shopping trip. */
const TRIP_GAP_SECONDS = 20;

function groupTrips(entries: BuildEntry[]): BuildEntry[][] {
  const trips: BuildEntry[][] = [];
  for (const e of [...entries].sort((a, b) => a.gameTime - b.gameTime)) {
    const last = trips[trips.length - 1];
    if (last && e.gameTime - last[last.length - 1].gameTime <= TRIP_GAP_SECONDS) last.push(e);
    else trips.push([e]);
  }
  return trips;
}

export default function BuildOrder(props: {
  build: BuildEntry[];
  canSeek: boolean;
  onSeek: (gameTime: number) => void;
}) {
  const [showMinor, setShowMinor] = useState(false);
  const { build, canSeek, onSeek } = props;
  if (build.length === 0) return null;

  const minorCount = build.filter((e) => e.minor).length;
  const trips = groupTrips(showMinor ? build : build.filter((e) => !e.minor));

  return (
    <section className="card">
      <div className="card-head">
        <h2>Build order</h2>
        {minorCount > 0 && (
          <label className="toggle small">
            <input type="checkbox" checked={showMinor} onChange={(e) => setShowMinor(e.target.checked)} />
            Consumables
          </label>
        )}
      </div>
      <ol className="build">
        {trips.map((trip) => (
          <li key={trip[0].gameTime}>
            <button
              className="trip"
              disabled={!canSeek}
              title={canSeek ? "Jump to this purchase" : undefined}
              onClick={() => onSeek(trip[0].gameTime)}
            >
              <span className="time">{formatTime(trip[0].gameTime)}</span>
              <span className="trip-items">
                {trip.map((e, i) => (
                  <span
                    key={i}
                    className={`build-item ${e.soldAt != null ? "sold" : ""}`}
                    title={`${e.name}${e.count > 1 ? ` ×${e.count}` : ""}${
                      e.soldAt != null ? ` (sold at ${formatTime(e.soldAt)})` : ""
                    }`}
                  >
                    <ItemIcon id={e.itemId} name={e.name} size={30} />
                    {e.count > 1 && <span className="badge">{e.count}</span>}
                  </span>
                ))}
              </span>
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}
