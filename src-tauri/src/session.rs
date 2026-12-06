//! The persisted record of one game: metadata, in-game events and stats.
//! Saved as `<recordings>/<id>/game.json` next to the video.

use std::path::{Path, PathBuf};

use anyhow::Result;
use chrono::{DateTime, Local, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::clips::Clip;
use crate::items::BuildEntry;
use crate::live::GameEvent;

pub const RECORD_FILE: &str = "game.json";

/// Chat-server credentials in the end-of-game block; never persisted.
const SENSITIVE_EOG_KEYS: &[&str] = &["mucJwtDto", "multiUserChatPassword", "multiUserChatId"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameRecord {
    /// Folder name, also the stable id: `YYYY-MM-DD_HH-MM-SS`.
    pub id: String,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    pub game_id: Option<u64>,
    pub queue_id: Option<i64>,
    pub game_mode: Option<String>,
    pub map_id: Option<i64>,
    /// Riot ID of the recording player (`Name#TAG`).
    pub player: Option<String>,
    pub champion: Option<String>,
    /// `"Win"` / `"Lose"` when known.
    pub result: Option<String>,
    /// Video file name inside the game folder, once a real recorder is wired in.
    pub video_file: Option<String>,
    /// `video_seconds = event.time + game_time_offset`.
    pub game_time_offset: Option<f64>,
    pub events: Vec<GameEvent>,
    /// Last `allgamedata` snapshot (final scoreboard, items, runes).
    pub live_snapshot: Option<Value>,
    /// LCU end-of-game stats block.
    pub eog_stats: Option<Value>,
    /// Clips cut from this game (files in `clips/`).
    #[serde(default)]
    pub clips: Vec<Clip>,
    /// Favourites are never removed by storage cleanup.
    #[serde(default)]
    pub favorite: bool,
    /// The full recording was deleted (manually or by storage cleanup).
    #[serde(default)]
    pub video_removed: bool,
    /// Clip hotkey presses, in video seconds.
    #[serde(default)]
    pub bookmarks: Vec<f64>,
    /// Item purchases in order (reconstructed from inventory polling).
    #[serde(default)]
    pub build: Vec<BuildEntry>,
    /// Files backed up to cloud storage.
    #[serde(default)]
    pub uploaded: Vec<crate::uploads::UploadedFile>,
    /// Sources of the separate audio tracks after the combined track 0
    /// (`game`, `mic`, `discord`). `None` for recordings made before this was saved.
    #[serde(default)]
    pub audio_tracks: Option<Vec<String>>,
    /// Recording started when the game clock did, so there's no loading
    /// screen in the video.
    #[serde(default)]
    pub starts_in_game: bool,
    /// Loading screen cut and the MP4 index moved to the front (`finalize`).
    #[serde(default)]
    pub video_finalized: bool,
    /// Ranked standing when the game started / after it (if the client had
    /// already updated it when stats arrived).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rank_before: Option<Vec<crate::rank::RankEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rank_after: Option<Vec<crate::rank::RankEntry>>,
    /// The recording was re-encoded smaller (storage settings).
    #[serde(default)]
    pub video_shrunk: bool,
    /// The player's own notes on the game.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub notes: String,
    /// Notes at a moment in the recording (also set with the marker hotkey).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub markers: Vec<Marker>,
    /// The recording was downloaded back from the cloud at this time; storage
    /// cleanup leaves it alone for a while afterwards.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub downloaded_at: Option<DateTime<Utc>>,
    /// Client version the game was played on (`16.23.712.1234`), from match history.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub game_version: Option<String>,
}

impl GameRecord {
    /// Downloaded from the cloud recently enough to be kept out of storage cleanup.
    pub fn recently_downloaded(&self) -> bool {
        self.downloaded_at
            .is_some_and(|at| Utc::now() - at < chrono::Duration::days(crate::storage::KEEP_DOWNLOADED_DAYS))
    }
}

/// A note at a moment of the recording.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Marker {
    /// Video seconds.
    pub time: f64,
    pub text: String,
}

impl GameRecord {
    pub fn new(session: &Value) -> Self {
        let now = Local::now();
        let game = &session["gameData"];
        Self {
            id: now.format("%Y-%m-%d_%H-%M-%S").to_string(),
            started_at: now.with_timezone(&Utc),
            ended_at: None,
            game_id: game["gameId"].as_u64().filter(|id| *id != 0),
            queue_id: game["queue"]["id"].as_i64(),
            game_mode: game["queue"]["gameMode"]
                .as_str()
                .or_else(|| session["map"]["gameMode"].as_str())
                .map(str::to_owned),
            map_id: session["map"]["id"].as_i64(),
            player: None,
            champion: None,
            result: None,
            video_file: None,
            game_time_offset: None,
            events: Vec::new(),
            live_snapshot: None,
            eog_stats: None,
            clips: Vec::new(),
            favorite: false,
            video_removed: false,
            bookmarks: Vec::new(),
            build: Vec::new(),
            uploaded: Vec::new(),
            audio_tracks: None,
            starts_in_game: false,
            video_finalized: false,
            rank_before: None,
            rank_after: None,
            video_shrunk: false,
            notes: String::new(),
            markers: Vec::new(),
            downloaded_at: None,
            game_version: None,
        }
    }

    pub fn dir(&self, root: &Path) -> PathBuf {
        root.join(&self.id)
    }

    /// Fill player/champion from an `allgamedata` snapshot.
    pub fn apply_snapshot(&mut self, snapshot: Value) {
        let active = &snapshot["activePlayer"];
        let me = active["riotId"]
            .as_str()
            .or_else(|| active["summonerName"].as_str())
            .map(str::to_owned);
        if let Some(me) = &me {
            let champion = snapshot["allPlayers"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|p| {
                    p["riotId"].as_str() == Some(me) || p["summonerName"].as_str() == Some(me)
                })
                .and_then(|p| p["championName"].as_str())
                .map(str::to_owned);
            self.champion = champion.or(self.champion.take());
        }
        self.player = me.or(self.player.take());
        self.live_snapshot = Some(snapshot);
    }

    /// The recording player's entry in a snapshot's `allPlayers`.
    pub fn my_player<'a>(&self, snapshot: &'a Value) -> Option<&'a Value> {
        let me = self.player.as_deref()?;
        snapshot["allPlayers"]
            .as_array()?
            .iter()
            .find(|p| p["riotId"].as_str() == Some(me) || p["summonerName"].as_str() == Some(me))
    }

    /// The recording player's `scores` (kills/deaths/assists/creepScore) from the snapshot.
    pub fn my_scores(&self) -> Option<&Value> {
        let me = self.player.as_deref()?;
        self.live_snapshot.as_ref()?["allPlayers"]
            .as_array()?
            .iter()
            .find(|p| p["riotId"].as_str() == Some(me) || p["summonerName"].as_str() == Some(me))
            .map(|p| &p["scores"])
    }

    /// Store end-of-game stats, minus the chat credentials the client includes.
    pub fn set_eog_stats(&mut self, mut stats: Option<Value>) {
        if let Some(Value::Object(map)) = &mut stats {
            for key in SENSITIVE_EOG_KEYS {
                map.remove(*key);
            }
        }
        self.eog_stats = stats;
    }

    /// Determine win/loss from the `GameEnd` event or the end-of-game stats.
    pub fn resolve_result(&mut self) {
        if self.result.is_some() {
            return;
        }
        self.result = self
            .events
            .iter()
            .find(|e| e.name == "GameEnd")
            .and_then(|e| e.data.get("Result"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        if self.result.is_none()
            && let Some(eog) = &self.eog_stats {
                let my_team = eog["localPlayer"]["teamId"].as_i64();
                let won = eog["teams"].as_array().into_iter().flatten().find_map(|t| {
                    (t["teamId"].as_i64() == my_team && my_team.is_some())
                        .then(|| t["isWinningTeam"].as_bool())
                        .flatten()
                });
                self.result = won.map(|w| if w { "Win" } else { "Lose" }.to_string());
            }
    }

    pub fn save(&self, root: &Path) -> Result<PathBuf> {
        let dir = self.dir(root);
        std::fs::create_dir_all(&dir)?;
        let path = dir.join(RECORD_FILE);
        let tmp = dir.join(format!("{RECORD_FILE}.tmp"));
        std::fs::write(&tmp, serde_json::to_vec_pretty(self)?)?;
        std::fs::rename(&tmp, &path)?;
        Ok(path)
    }
}

/// Default recordings root: `<Videos>/Hazuki`.
/// Read `<root>/<id>/game.json`.
pub fn load(root: &Path, id: &str) -> Result<GameRecord> {
    Ok(serde_json::from_slice(&std::fs::read(root.join(id).join(RECORD_FILE))?)?)
}

pub fn default_recordings_root() -> PathBuf {
    dirs::video_dir()
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("."))
        .join("Hazuki")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_session_and_snapshot() {
        let session = json!({
            "gameData": {"gameId": 42, "queue": {"id": 420, "gameMode": "CLASSIC"}},
            "map": {"id": 11}
        });
        let mut rec = GameRecord::new(&session);
        assert_eq!(rec.game_id, Some(42));
        assert_eq!(rec.queue_id, Some(420));
        assert_eq!(rec.game_mode.as_deref(), Some("CLASSIC"));

        rec.apply_snapshot(json!({
            "activePlayer": {"riotId": "Me#EUW"},
            "allPlayers": [
                {"riotId": "Other#EUW", "championName": "Zed"},
                {"riotId": "Me#EUW", "championName": "Ahri"}
            ]
        }));
        assert_eq!(rec.player.as_deref(), Some("Me#EUW"));
        assert_eq!(rec.champion.as_deref(), Some("Ahri"));
    }

    #[test]
    fn strips_chat_credentials() {
        let mut rec = GameRecord::new(&json!({}));
        rec.set_eog_stats(Some(json!({"gameLength": 190, "mucJwtDto": {"jwt": "x"}, "multiUserChatPassword": "p"})));
        let eog = rec.eog_stats.unwrap();
        assert_eq!(eog["gameLength"], 190);
        assert!(eog.get("mucJwtDto").is_none() && eog.get("multiUserChatPassword").is_none());
    }

    #[test]
    fn result_from_eog_when_no_game_end_event() {
        let mut rec = GameRecord::new(&json!({}));
        rec.eog_stats = Some(json!({
            "localPlayer": {"teamId": 200},
            "teams": [
                {"teamId": 100, "isWinningTeam": true},
                {"teamId": 200, "isWinningTeam": false}
            ]
        }));
        rec.resolve_result();
        assert_eq!(rec.result.as_deref(), Some("Lose"));
    }
}
