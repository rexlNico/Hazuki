//! Per-game numbers for the stats page. The page aggregates them (by champion,
//! queue, time range) itself, so filters don't need a round trip.

use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::Value;

use crate::session::GameRecord;

const TRINKET_SLOT: i64 = 6;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameStats {
    pub id: String,
    pub started_at: DateTime<Utc>,
    pub queue_id: Option<i64>,
    pub game_mode: Option<String>,
    pub champion: Option<String>,
    /// `"Win"` / `"Lose"`; `None` for remakes or unknown.
    pub result: Option<String>,
    pub kills: Option<i64>,
    pub deaths: Option<i64>,
    pub assists: Option<i64>,
    pub cs: Option<i64>,
    /// Game length in seconds.
    pub duration: Option<f64>,
    pub damage: Option<f64>,
    pub gold: Option<f64>,
    pub vision: Option<f64>,
    /// Final inventory (no consumables or trinket).
    pub items: Vec<u32>,
    /// `TOP`, `JUNGLE`, `MIDDLE`, `BOTTOM`, `UTILITY` when the game has roles.
    pub position: Option<String>,
    /// Enemy champion in the same role.
    pub opponent: Option<String>,
    pub rank_before: Option<Vec<crate::rank::RankEntry>>,
    pub rank_after: Option<Vec<crate::rank::RankEntry>>,
}

impl GameStats {
    pub fn new(r: &GameRecord) -> Self {
        let eog = r.eog_stats.as_ref().map(|e| &e["localPlayer"]["stats"]);
        let eog_num = |key: &str| eog.and_then(|s| s[key].as_f64());
        let me = r.live_snapshot.as_ref().and_then(|s| r.my_player(s));
        let score = |key: &str| me.and_then(|p| p["scores"][key].as_i64());

        let cs = match (eog_num("MINIONS_KILLED"), eog_num("NEUTRAL_MINIONS_KILLED")) {
            (Some(a), b) => Some((a + b.unwrap_or(0.0)) as i64),
            _ => score("creepScore"),
        };
        let duration = r
            .eog_stats
            .as_ref()
            .and_then(|e| e["gameLength"].as_f64())
            .or_else(|| r.live_snapshot.as_ref()?["gameData"]["gameTime"].as_f64())
            .filter(|d| *d > 0.0);

        Self {
            id: r.id.clone(),
            started_at: r.started_at,
            queue_id: r.queue_id,
            game_mode: r.game_mode.clone(),
            champion: r.champion.clone(),
            result: r.result.clone(),
            kills: score("kills").or(eog_num("CHAMPIONS_KILLED").map(|v| v as i64)),
            deaths: score("deaths").or(eog_num("NUM_DEATHS").map(|v| v as i64)),
            assists: score("assists").or(eog_num("ASSISTS").map(|v| v as i64)),
            cs,
            duration,
            damage: eog_num("TOTAL_DAMAGE_DEALT_TO_CHAMPIONS"),
            gold: eog_num("GOLD_EARNED"),
            vision: eog_num("VISION_SCORE").or_else(|| me?["scores"]["wardScore"].as_f64()),
            items: me.map(|p| final_items(&p["items"])).unwrap_or_default(),
            position: None,
            opponent: None,
            rank_before: r.rank_before.clone(),
            rank_after: r.rank_after.clone(),
        }
        .with_matchup(r)
    }

    fn with_matchup(mut self, r: &GameRecord) -> Self {
        if let Some((position, opponent)) = matchup_live(r).or_else(|| matchup_eog(r)) {
            self.position = Some(position);
            self.opponent = opponent;
        }
        self
    }
}

/// Role and lane opponent from the in-game scoreboard.
fn matchup_live(r: &GameRecord) -> Option<(String, Option<String>)> {
    let snapshot = r.live_snapshot.as_ref()?;
    let me = r.my_player(snapshot)?;
    let position = me["position"].as_str().filter(|p| !p.is_empty() && *p != "NONE")?;
    let opponent = snapshot["allPlayers"]
        .as_array()?
        .iter()
        .find(|p| p["team"] != me["team"] && p["position"].as_str() == Some(position))
        .and_then(|p| p["championName"].as_str())
        .map(str::to_owned);
    Some((position.to_string(), opponent))
}

/// Same from the end-of-game block (games without a usable scoreboard).
fn matchup_eog(r: &GameRecord) -> Option<(String, Option<String>)> {
    let eog = r.eog_stats.as_ref()?;
    let my_team = eog["localPlayer"]["teamId"].as_i64()?;
    let pos = |p: &Value| {
        ["selectedPosition", "detectedTeamPosition"]
            .iter()
            .find_map(|k| p[*k].as_str().filter(|v| !v.is_empty() && *v != "NONE" && *v != "INVALID"))
            .map(str::to_owned)
    };
    let position = pos(&eog["localPlayer"])?;
    let opponent = eog["teams"]
        .as_array()?
        .iter()
        .filter(|t| t["teamId"].as_i64() != Some(my_team))
        .flat_map(|t| t["players"].as_array().into_iter().flatten())
        .find(|p| pos(p).as_deref() == Some(position.as_str()))
        .and_then(|p| p["championName"].as_str())
        .map(str::to_owned);
    Some((position, opponent))
}

fn final_items(items: &Value) -> Vec<u32> {
    items
        .as_array()
        .into_iter()
        .flatten()
        .filter(|i| !i["consumable"].as_bool().unwrap_or(false) && i["slot"].as_i64() != Some(TRINKET_SLOT))
        .filter_map(|i| i["itemID"].as_u64().map(|id| id as u32))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn prefers_live_scores_and_eog_details() {
        let mut r = GameRecord::new(&json!({}));
        r.player = Some("Me#EUW".into());
        r.live_snapshot = Some(json!({
            "gameData": {"gameTime": 1500.0},
            "allPlayers": [{
                "riotId": "Me#EUW",
                "scores": {"kills": 7, "deaths": 2, "assists": 9, "creepScore": 180},
                "items": [
                    {"itemID": 3078, "slot": 0},
                    {"itemID": 2003, "slot": 1, "consumable": true},
                    {"itemID": 3340, "slot": 6}
                ]
            }]
        }));
        r.eog_stats = Some(json!({
            "gameLength": 1530,
            "localPlayer": {"stats": {"MINIONS_KILLED": 170, "NEUTRAL_MINIONS_KILLED": 16, "GOLD_EARNED": 12000}}
        }));
        let s = GameStats::new(&r);
        assert_eq!((s.kills, s.deaths, s.assists), (Some(7), Some(2), Some(9)));
        assert_eq!(s.cs, Some(186));
        assert_eq!(s.duration, Some(1530.0));
        assert_eq!(s.gold, Some(12000.0));
        assert_eq!(s.items, vec![3078]);
    }

    #[test]
    fn finds_the_lane_opponent() {
        let mut r = GameRecord::new(&json!({}));
        r.player = Some("Me#EUW".into());
        r.live_snapshot = Some(json!({"allPlayers": [
            {"riotId": "Me#EUW", "team": "ORDER", "position": "MIDDLE", "championName": "Ahri"},
            {"riotId": "A#EUW", "team": "ORDER", "position": "TOP", "championName": "Garen"},
            {"riotId": "B#EUW", "team": "CHAOS", "position": "TOP", "championName": "Darius"},
            {"riotId": "C#EUW", "team": "CHAOS", "position": "MIDDLE", "championName": "Zed"}
        ]}));
        let s = GameStats::new(&r);
        assert_eq!(s.position.as_deref(), Some("MIDDLE"));
        assert_eq!(s.opponent.as_deref(), Some("Zed"));

        // ARAM: no roles.
        r.live_snapshot = Some(json!({"allPlayers": [{"riotId": "Me#EUW", "team": "ORDER", "position": "", "championName": "Ahri"}]}));
        assert_eq!(GameStats::new(&r).opponent, None);
    }
}
