# Hazuki

Automatic League of Legends game recorder for Windows. It records every game, cuts highlight clips, and lets you review games with stats and event markers.

See [docs/SPEC.md](docs/SPEC.md) for the full specification and roadmap.

## Development

Requirements: Node 22+, Rust (stable), Visual Studio C++ Build Tools, Windows 10 2004+.

```sh
npm install
npm run tauri dev
```

The first build downloads the OBS runtime (`src-tauri/obs-build/`) and a pinned, checksum-verified ffmpeg (`src-tauri/ffmpeg-build/`), then places both next to the built executable.

`hazuki.exe --test-recording [folder]` records 5 seconds with the real pipeline, which is useful for checking a machine's capture and encoder setup.

## Releases and auto-update

Installed copies check `https://github.com/rexlNico/Hazuki/releases/latest/download/latest.json` for updates. Update bundles are signed, and the app only installs updates signed with the matching key.

### One-time setup

1. Create the GitHub repository `rexlNico/Hazuki` and push this code.
2. Add the repository secret `TAURI_SIGNING_PRIVATE_KEY` (Settings → Secrets and variables → Actions) containing `%USERPROFILE%\.tauri\hazuki.key`. The key has no password.

**Keep `hazuki.key` private and backed up.** If it's lost, existing installs can't be updated anymore, and everyone has to reinstall manually.

### Publishing a version

1. Bump `version` in `package.json` and `src-tauri/Cargo.toml`. `tauri.conf.json` reads it from `package.json`.
2. Commit and push to `main`.
3. The **Release** workflow sees a version that has no release yet. It builds the installer and creates a **draft** release `v<version>`, including the tag. Pushes that don't change the version don't start a build.
4. Test the installer from the draft, then click **Publish**. Running copies offer the update from then on.

Builds run on `main` so they reuse cached Rust dependencies and the OBS and ffmpeg downloads. A build where only Hazuki's code changed takes a few minutes instead of over ten.

### Building locally

```sh
npm run release
```

This produces `src-tauri/target/release/bundle/nsis/Hazuki_<version>_x64-setup.exe`, plus a `.sig` file, signed with `%USERPROFILE%\.tauri\hazuki.key`. The installer installs per user (no admin needed) and bundles the OBS runtime and ffmpeg.

## License

Hazuki is licensed under the [GNU General Public License v3.0 or later](LICENSE). The installer bundles OBS Studio (GPL-2.0-or-later) and FFmpeg (GPL-3.0); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Hazuki isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games and all associated properties are trademarks or registered trademarks of Riot Games, Inc.
