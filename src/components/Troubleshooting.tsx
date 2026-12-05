import { useState } from "react";
import { Bug, FolderOpen } from "lucide-react";
import { openLogFolder, reportProblem } from "../api";

export default function Troubleshooting() {
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<{ busy: boolean; path?: string }>({ busy: false });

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
      {error && <p className="error small">{error}</p>}
    </section>
  );
}
