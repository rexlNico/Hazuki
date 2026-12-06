import { useEffect, useState } from "react";
import { KeyRound, PlugZap } from "lucide-react";
import {
  hasCloudSecret,
  setCloudSecret,
  testCloud,
  type CloudProvider,
  type CloudSettings as Cloud,
  type Settings,
} from "../api";

type Update = (fn: (s: Settings) => Settings) => void;

export default function CloudSettings({ draft, update }: { draft: Settings; update: Update }) {
  const cloud = draft.cloud;
  const provider = cloud.provider;
  const [secret, setSecret] = useState("");
  const [secretSaved, setSecretSaved] = useState(false);
  const [state, setState] = useState<{ busy: boolean; message?: string; error?: boolean }>({ busy: false });

  useEffect(() => {
    setSecret("");
    setState({ busy: false });
    if (provider !== "none") hasCloudSecret(provider).then(setSecretSaved);
  }, [provider]);

  const set = (fn: (c: Cloud) => Cloud) => update((s) => ({ ...s, cloud: fn(s.cloud) }));
  const setNc = (patch: Partial<Cloud["nextcloud"]>) => set((c) => ({ ...c, nextcloud: { ...c.nextcloud, ...patch } }));
  const setS3 = (patch: Partial<Cloud["s3"]>) => set((c) => ({ ...c, s3: { ...c.s3, ...patch } }));

  /** Store a newly typed secret in the Windows Credential Manager. */
  const storeSecret = async () => {
    if (!secret) return;
    await setCloudSecret(provider, secret);
    setSecret("");
    setSecretSaved(true);
  };

  const runTest = async () => {
    setState({ busy: true, message: "Connecting…" });
    try {
      await storeSecret();
      const message = await testCloud(cloud);
      setState({ busy: false, message });
    } catch (e) {
      setState({ busy: false, message: String(e), error: true });
    }
  };

  const secretLabel = provider === "nextcloud" ? "App password" : "Secret access key";

  return (
    <section className="card">
      <h2>Cloud backup</h2>
      <p className="muted small">
        Upload clips and full recordings to your own storage. Passwords and keys are kept in the Windows Credential
        Manager, never in the settings file.
      </p>

      <div className="form">
        <label htmlFor="cloud-provider">Storage</label>
        <select
          id="cloud-provider"
          value={provider}
          onChange={(e) => set((c) => ({ ...c, provider: e.target.value as CloudProvider }))}
        >
          <option value="none">Off</option>
          <option value="nextcloud">Nextcloud</option>
          <option value="s3">S3-compatible (AWS S3, Cloudflare R2, MinIO)</option>
        </select>

        {provider === "nextcloud" && (
          <>
            <label htmlFor="nc-url">Server URL</label>
            <input
              id="nc-url"
              className="input"
              placeholder="https://cloud.example.com"
              value={cloud.nextcloud.url}
              onChange={(e) => setNc({ url: e.target.value })}
            />
            <label htmlFor="nc-user">Username</label>
            <input
              id="nc-user"
              className="input"
              autoComplete="off"
              value={cloud.nextcloud.username}
              onChange={(e) => setNc({ username: e.target.value })}
            />
            <label htmlFor="nc-folder">Folder</label>
            <input
              id="nc-folder"
              className="input"
              value={cloud.nextcloud.folder}
              onChange={(e) => setNc({ folder: e.target.value })}
            />
          </>
        )}

        {provider === "s3" && (
          <>
            <label htmlFor="s3-endpoint">Endpoint</label>
            <input
              id="s3-endpoint"
              className="input"
              placeholder="https://<account-id>.r2.cloudflarestorage.com"
              value={cloud.s3.endpoint}
              onChange={(e) => setS3({ endpoint: e.target.value })}
            />
            <label htmlFor="s3-region">Region</label>
            <input
              id="s3-region"
              className="input"
              placeholder="auto (R2) or e.g. eu-central-1"
              value={cloud.s3.region}
              onChange={(e) => setS3({ region: e.target.value })}
            />
            <label htmlFor="s3-bucket">Bucket</label>
            <input id="s3-bucket" className="input" value={cloud.s3.bucket} onChange={(e) => setS3({ bucket: e.target.value })} />
            <label htmlFor="s3-key">Access key ID</label>
            <input
              id="s3-key"
              className="input"
              autoComplete="off"
              value={cloud.s3.accessKeyId}
              onChange={(e) => setS3({ accessKeyId: e.target.value })}
            />
            <label htmlFor="s3-prefix">Folder (prefix)</label>
            <input id="s3-prefix" className="input" value={cloud.s3.prefix} onChange={(e) => setS3({ prefix: e.target.value })} />
            <label htmlFor="s3-path">Addressing</label>
            <div className="checks">
              <label>
                <input
                  id="s3-path"
                  type="checkbox"
                  checked={cloud.s3.pathStyle}
                  onChange={(e) => setS3({ pathStyle: e.target.checked })}
                />
                Path-style URLs (needed for R2 and MinIO)
              </label>
            </div>
          </>
        )}

        {provider !== "none" && (
          <>
            <label htmlFor="cloud-secret">{secretLabel}</label>
            <div className="inline">
              <input
                id="cloud-secret"
                className="input secret"
                type="password"
                autoComplete="new-password"
                placeholder={secretSaved ? "•••••••• (saved, type to replace)" : ""}
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
              />
              <button className="btn ghost" disabled={!secret} onClick={() => storeSecret().catch((e) => setState({ busy: false, message: String(e), error: true }))}>
                <KeyRound size={14} /> Save
              </button>
            </div>
          </>
        )}
      </div>

      {provider === "nextcloud" && (
        <p className="muted small">
          Create an app password in Nextcloud under Settings → Security → Devices &amp; sessions. Large files are
          uploaded in 50 MB chunks.
        </p>
      )}

      {provider !== "none" && (
        <>
          <div className="player-controls">
            <button className="btn" onClick={runTest} disabled={state.busy}>
              <PlugZap size={14} /> {state.busy ? "Testing…" : "Test connection"}
            </button>
            {state.message && !state.busy && (
              <span className={state.error ? "error small" : "ok-text small"}>{state.message}</span>
            )}
          </div>

          <div className="form cloud-options">
            <label htmlFor="cloud-limit">Upload speed limit</label>
            <div className="inline">
              <input
                id="cloud-limit"
                className="input num"
                type="number"
                min={0}
                step={0.5}
                value={cloud.maxUploadMbps}
                onChange={(e) => set((c) => ({ ...c, maxUploadMbps: Math.max(0, Number(e.target.value) || 0) }))}
              />
              <span>Mbit/s</span>
              <span className="muted small">0 = no limit · applies immediately, also to running uploads</span>
            </div>
            <label htmlFor="cloud-down-limit">Download speed limit</label>
            <div className="inline">
              <input
                id="cloud-down-limit"
                className="input num"
                type="number"
                min={0}
                step={0.5}
                value={cloud.maxDownloadMbps ?? 0}
                onChange={(e) => set((c) => ({ ...c, maxDownloadMbps: Math.max(0, Number(e.target.value) || 0) }))}
              />
              <span>Mbit/s</span>
              <span className="muted small">0 = no limit</span>
            </div>
          </div>

          <div className="checks cloud-options">
            <label>
              <input
                type="checkbox"
                checked={cloud.autoUploadClips}
                onChange={(e) => set((c) => ({ ...c, autoUploadClips: e.target.checked }))}
              />
              Upload new clips automatically
            </label>
            <label>
              <input
                type="checkbox"
                checked={cloud.autoUploadRecordings}
                onChange={(e) => set((c) => ({ ...c, autoUploadRecordings: e.target.checked }))}
              />
              Upload full recordings automatically after each game (large: about 1–2 GB per game)
            </label>
            <label>
              <input
                type="checkbox"
                checked={cloud.pauseWhilePlaying}
                onChange={(e) => set((c) => ({ ...c, pauseWhilePlaying: e.target.checked }))}
              />
              Pause uploads while a game is being recorded (avoids lag)
            </label>
          </div>
          <p className="muted small">
            Recordings still waiting to upload are never removed by storage cleanup. Once uploaded, the local copy
            can be cleaned up as usual — the backup stays in your cloud.
          </p>
        </>
      )}
    </section>
  );
}
