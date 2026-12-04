# Hazuki — Specification

Automatic League of Legends game recorder for Windows. Built for personal use and a small group of friends.

## Stack

| Layer | Choice |
|---|---|
| App shell | Tauri 2 |
| Backend | Rust |
| UI | React + TypeScript (Vite) |
| Capture/encode | libobs embedded (Rust bindings), OBS runtime bundled with the installer |
| Game data | Local only: LCU API (League client) + Live Client Data API (`https://127.0.0.1:2999`) — no Riot API key |

Fallback if libobs proves a blocker: bundled FFmpeg (ddagrab + WASAPI).

## Recording

- **Fully automatic**: detect game start/end via LCU gameflow (`/lol-gameflow/v1/gameflow-phase`), record `InProgress` → `EndOfGame`.
- **Game modes**: all modes recordable, each toggleable in settings (Ranked Solo/Flex, Normals, ARAM, Arena, …).
- **Video**: all settings configurable (resolution, FPS, bitrate/quality). Encoder auto-detected: NVENC → AMF → QSV → x264 fallback.
- **Audio**: separate tracks — game, microphone, Discord (libobs application audio capture).

## Data

- Live Client Data API polled during the game → timestamped events (kills, deaths, assists, objectives).
- LCU end-of-game stats → KDA, CS, damage, items, result.
- Stored per game as JSON metadata next to the video, indexed in a local SQLite DB.

## Highlights

Detected for every game and shown on the timeline:
- Kills & multikills
- Deaths
- Objectives (dragon, baron, herald, voidgrubs, atakhan, towers, inhibitors)
- Assists / teamfights (merged when events are close together)

Highlight clips are cut only on request ("Create from highlights" in the game view), not automatically.

Clip hotkey: bookmarks the moment during a game; the last N seconds are cut into a clip when the game ends.

## Library & viewer

- History list, filterable by champion, queue, win/loss, date.
- Video player with timeline event markers (click to jump).
- Stats panel next to the video.
- Clip editor: trim & export MP4.

## Storage

- Size cap with auto-delete of oldest full recordings.
- Clips are never auto-deleted.
- Favorite/protect games to exempt them from cleanup.
- Pluggable storage backend trait so cloud upload slots in later.

## Desktop integration

- Tray icon reflecting recording status.
- Windows toast notifications ("Recording started", "Game saved — N highlights").
- Launch with Windows (start minimized to tray).
- Installer (NSIS/MSI) + Tauri auto-updater via GitHub Releases.

## Roadmap

- **v1**: everything above.
- **Phase 2**: cloud upload to Nextcloud (WebDAV), S3, Cloudflare R2, with share links.

## Notes

- Screen recording + local client APIs are the same approach used by established tools (Outplayed, Insights) and are compatible with Vanguard.
- Public distribution would require registering the app with Riot; avoid Riot trademarks in branding.
