import { useEffect, useMemo, useRef, useState } from "react";
import { Bug, FolderOpen, RefreshCw } from "lucide-react";
import { openLogFolder, readLog, reportProblem } from "../api";

const LINES = 400;

type Level = "all" | "warn";

/** `[2026-12-05][13:01:02][hazuki::watcher][INFO] message` → level. */
const levelOf = (line: string) => /\]\[(ERROR|WARN|INFO|DEBUG|TRACE)\]/.exec(line)?.[1] ?? "INFO";

export default function Troubleshooting() {
  const [lines, setLines] = useState<string[] | null>(null);
  const [level, setLevel] = useState<Level>("all");
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<{ busy: boolean; path?: string }>({ busy: false });
  const box = useRef<HTMLPreElement>(null);

  const load = () => {
    setError(null);
    readLog(LINES)
      .then(setLines)
      .catch((e) => setError(String(e)));
  };

  useEffect(load, []);

  const shown = useMemo(
    () => (lines ?? []).filter((l) => level === "all" || ["WARN", "ERROR"].includes(levelOf(l))),
    [lines, level],
  );

  // Newest lines are at the bottom; keep them in view.
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [shown]);

  const sendReport = async () => {
    setReport({ busy: true });
    setError(null);
    try {
      setReport({ busy: false, path: await reportProblem() });
    } catch (e) {
      setReport({ busy: false });
      setError(String(e));
    }
  };

  return (
    <section className="card">
      <h2>Troubleshooting</h2>
      <p className="muted small">
        Something not working? “Report a problem” saves a report (version, system, settings without your cloud
        details, and the recent log) and opens a GitHub issue. Drag the report file into the issue.
      </p>
      <div className="player-controls">
        <button className="btn" onClick={sendReport} disabled={report.busy}>
          <Bug size={14} /> {report.busy ? "Creating report…" : "Report a problem"}
        </button>
        <button className="btn ghost" onClick={() => openLogFolder().catch((e) => setError(String(e)))}>
          <FolderOpen size={14} /> Open log folder
        </button>
      </div>
      {report.path && (
        <p className="ok-text small">
          Report saved and shown in Explorer: <span className="path-inline">{report.path}</span>
        </p>
      )}

      <div className="card-head log-head">
        <h3>Log</h3>
        <span className="inline">
          <select value={level} onChange={(e) => setLevel(e.target.value as Level)} aria-label="Log level">
            <option value="all">Everything</option>
            <option value="warn">Warnings and errors</option>
          </select>
          <button className="icon-btn" title="Reload" onClick={load}>
            <RefreshCw size={15} />
          </button>
        </span>
      </div>
      {lines === null && !error && <p className="muted small">Loading…</p>}
      {lines !== null && (
        <pre className="log" ref={box}>
          {shown.length === 0
            ? "Nothing to show."
            : shown.map((l, i) => (
                <span key={i} className={`log-line ${levelOf(l).toLowerCase()}`}>
                  {l}
                  {"\n"}
                </span>
              ))}
        </pre>
      )}
      {error && <p className="error small">{error}</p>}
    </section>
  );
}
