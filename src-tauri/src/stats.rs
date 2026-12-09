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
    /// Wards placed / destroyed and control wards bought (end-of-game stats only).
    pub wards_placed: Option<i64>,
    pub wards_killed: Option<i64>,
    pub control_wards: Option<i64>,
    /// Final inventory (no consumables or trinket).
    pub items: Vec<u32>,
    /// `TOP`, `JUNGLE`, `MIDDLE`, `BOTTOM`, `UTILITY` when the game has roles.
    pub position: Option<String>,
    /// Enemy champion in the same role.
    pub opponent: Option<String>,
    pub rank_before: Option<Vec<crate::rank::RankEntry>>,
    pub rank_after: Option<Vec<crate::rank::RankEntry>>,
    /// The enemy champion that got the kill, once per death (deaths to
    /// turrets, minions or monsters are left out).
    pub killed_by: Vec<String>,
    /// Every champion on the enemy team.
    pub enemies: Vec<String>,
    /// `16.23` once known (filled in from the client's match history).
    pub patch: Option<String>,
    /// The other players on the recording player's team.
    pub allies: Vec<Teammate>,
}

/// A teammate, by Riot ID, for "played with" stats.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Teammate {
    /// `Name#TAG`.
    pub name: String,
    pub champion: Option<String>,
}

impl GameStats {
    pub fn new(r: &GameRecord) -> Self {
        let eog = r.eog_stats.as_ref().map(|e| &e["localPlayer"]["stats"]);
        let eog_num = |key: &str| eog.and_then(|s| s[key].as_f64());
        let me = r.live_snapshot.as_ref().and_then(|s| r.my_player(s));
        let score = |key: &str| me.and_then(|p| p["scores"][key].as_i64());

        let cs = cs(r);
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
            wards_placed: eog_num("WARD_PLACED").map(|v| v as i64),
            wards_killed: eog_num("WARD_KILLED").map(|v| v as i64),
            control_wards: eog_num("VISION_WARDS_BOUGHT_IN_GAME").map(|v| v as i64),
            items: me.map(|p| final_items(&p["items"])).unwrap_or_default(),
            position: None,
            opponent: None,
            rank_before: r.rank_before.clone(),
            rank_after: r.rank_after.clone(),
            killed_by: crate::highlights::moments(r)
                .into_iter()
                .filter(|m| m.kind == crate::highlights::MomentKind::Death)
                .filter_map(|m| m.champion)
                .collect(),
            enemies: teams(r).map(|t| t.enemy).unwrap_or_default(),
            patch: r.game_version.as_deref().and_then(crate::patch::patch_of),
            allies: allies(r),
        }
        .with_matchup(r)
    }

    fn with_matchup(mut self, r: &GameRecord) -> Self {
        if let Some((position, opponent)) = matchup(r) {
            self.position = Some(position);
            self.opponent = opponent;
        }
        self
    }
}

/// Minions and monsters killed: end-of-game stats, else the last live score.
pub fn cs(r: &GameRecord) -> Option<i64> {
    let eog = r.eog_stats.as_ref().map(|e| &e["localPlayer"]["stats"]);
    let eog_num = |key: &str| eog.and_then(|s| s[key].as_f64());
    match (eog_num("MINIONS_KILLED"), eog_num("NEUTRAL_MINIONS_KILLED")) {
        (Some(a), b) => Some((a + b.unwrap_or(0.0)) as i64),
        _ => {
            let me = r.live_snapshot.as_ref().and_then(|s| r.my_player(s));
            me.and_then(|p| p["scores"]["creepScore"].as_i64())
        }
    }
}

/// The role played and the enemy champion in the same role.
pub fn matchup(r: &GameRecord) -> Option<(String, Option<String>)> {
    matchup_live(r).or_else(|| matchup_eog(r))
}

/// The role the recording player had (`TOP`, `JUNGLE`, `MIDDLE`, `BOTTOM`, `UTILITY`).
pub fn position(r: &GameRecord) -> Option<String> {
    matchup_live(r).or_else(|| matchup_eog(r)).map(|(p, _)| p)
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

/// Champions of both teams, each in lane order (top, jungle, mid, bot, support).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Teams {
    /// The recording player's team (they are in it).
    pub ally: Vec<String>,
    pub enemy: Vec<String>,
}

const LANE_ORDER: [&str; 5] = ["TOP", "JUNGLE", "MIDDLE", "BOTTOM", "UTILITY"];

/// Sort `(position, champion)` pairs by lane; players without a known lane
/// (ARAM, Arena, remakes) keep their order after the others.
fn lane_sorted(mut players: Vec<(Option<String>, String)>) -> Vec<String> {
    let rank = |p: &Option<String>| p.as_deref().and_then(|p| LANE_ORDER.iter().position(|l| *l == p)).unwrap_or(LANE_ORDER.len());
    players.sort_by_key(|(p, _)| rank(p));
    players.into_iter().map(|(_, c)| c).collect()
}

/// Both teams' champions, from the in-game scoreboard or else the end-of-game stats.
pub fn teams(r: &GameRecord) -> Option<Teams> {
    teams_live(r).or_else(|| teams_eog(r))
}

fn teams_live(r: &GameRecord) -> Option<Teams> {
    let snapshot = r.live_snapshot.as_ref()?;
    let me = r.my_player(snapshot)?;
    let (mut ally, mut enemy) = (Vec::new(), Vec::new());
    for p in snapshot["allPlayers"].as_array()? {
        let Some(champion) = p["championName"].as_str().filter(|c| !c.is_empty()) else { continue };
        let position = p["position"].as_str().filter(|v| !v.is_empty() && *v != "NONE").map(str::to_owned);
        let side = if p["team"] == me["team"] { &mut ally } else { &mut enemy };
        side.push((position, champion.to_string()));
    }
    (!ally.is_empty()).then(|| Teams { ally: lane_sorted(ally), enemy: lane_sorted(enemy) })
}

fn teams_eog(r: &GameRecord) -> Option<Teams> {
    let eog = r.eog_stats.as_ref()?;
    let my_team = eog["localPlayer"]["teamId"].as_i64()?;
    let (mut ally, mut enemy) = (Vec::new(), Vec::new());
    for team in eog["teams"].as_array()? {
        let mine = team["teamId"].as_i64() == Some(my_team);
        for p in team["players"].as_array().into_iter().flatten() {
            let Some(champion) = p["championName"].as_str().filter(|c| !c.is_empty()) else { continue };
            let position = ["selectedPosition", "detectedTeamPosition"]
                .iter()
                .find_map(|k| p[*k].as_str().filter(|v| !v.is_empty() && *v != "NONE" && *v != "INVALID"))
                .map(str::to_owned);
            if mine { &mut ally } else { &mut enemy }.push((position, champion.to_string()));
        }
    }
    (!ally.is_empty()).then(|| Teams { ally: lane_sorted(ally), enemy: lane_sorted(enemy) })
}

/// Teammates (not the recording player, no bots), from the end-of-game
/// stats or else the in-game scoreboard.
pub fn allies(r: &GameRecord) -> Vec<Teammate> {
    allies_eog(r).or_else(|| allies_live(r)).unwrap_or_default()
}

fn allies_eog(r: &GameRecord) -> Option<Vec<Teammate>> {
    let eog = r.eog_stats.as_ref()?;
    let local = &eog["localPlayer"];
    let my_team = local["teamId"].as_i64()?;
    let me = local["puuid"].as_str();
    let out: Vec<Teammate> = eog["teams"]
        .as_array()?
        .iter()
        .filter(|t| t["teamId"].as_i64() == Some(my_team))
        .flat_map(|t| t["players"].as_array().into_iter().flatten())
        .filter(|p| !p["botPlayer"].as_bool().unwrap_or(false) && !p["isLocalPlayer"].as_bool().unwrap_or(false))
        .filter(|p| me.is_none() || p["puuid"].as_str() != me)
        .filter_map(|p| {
            let name = p["riotIdGameName"].as_str().filter(|n| !n.is_empty())?;
            let tag = p["riotIdTagLine"].as_str().unwrap_or_default();
            Some(Teammate {
                name: if tag.is_empty() { name.to_string() } else { format!("{name}#{tag}") },
                champion: p["championName"].as_str().filter(|c| !c.is_empty()).map(str::to_owned),
            })
        })
        .collect();
    (!out.is_empty()).then_some(out)
}

fn allies_live(r: &GameRecord) -> Option<Vec<Teammate>> {
    let snapshot = r.live_snapshot.as_ref()?;
    let me = r.my_player(snapshot)?;
    Some(
        snapshot["allPlayers"]
            .as_array()?
            .iter()
            .filter(|p| p["team"] == me["team"] && p["riotId"] != me["riotId"] && !p["isBot"].as_bool().unwrap_or(false))
            .filter_map(|p| {
                let name = p["riotId"].as_str().or_else(|| p["summonerName"].as_str()).filter(|n| !n.is_empty())?;
                Some(Teammate {
                    name: name.to_string(),
                    champion: p["championName"].as_str().filter(|c| !c.is_empty()).map(str::to_owned),
                })
            })
            .collect(),
    )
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
    #[test]
    fn counts_deaths_by_champion() {
        let mut r = GameRecord::new(&json!({}));
        r.player = Some("Me#EUW".into());
        r.live_snapshot = Some(json!({"allPlayers": [
            {"riotId": "Me#EUW", "riotIdGameName": "Me", "summonerName": "Me", "team": "ORDER", "position": "MIDDLE", "championName": "Ahri"},
            {"riotId": "Foe#EUW", "riotIdGameName": "Foe", "summonerName": "Foe", "team": "CHAOS", "position": "MIDDLE", "championName": "Zed"}
        ]}));
        let kill = |id: u64, t: f64, killer: &str| -> crate::live::GameEvent {
            serde_json::from_value(json!({
                "EventID": id, "EventName": "ChampionKill", "EventTime": t,
                "KillerName": killer, "VictimName": "Me", "Assisters": []
            }))
            .unwrap()
        };
        r.events = vec![kill(1, 100.0, "Foe"), kill(2, 200.0, "Turret_T2_L_03_A"), kill(3, 300.0, "Foe")];
        let s = GameStats::new(&r);
        assert_eq!(s.killed_by, ["Zed", "Zed"]);
        assert_eq!(s.enemies, ["Zed"]);
    }

    #[test]
    fn lists_teammates() {
        let mut r = GameRecord::new(&json!({}));
        r.player = Some("Me#EUW".into());
        r.game_version = Some("16.23.841.8428".into());
        r.eog_stats = Some(json!({
            "localPlayer": {"teamId": 100, "puuid": "me"},
            "teams": [
                {"teamId": 100, "players": [
                    {"puuid": "me", "isLocalPlayer": true, "riotIdGameName": "Me", "riotIdTagLine": "EUW", "championName": "Ahri"},
                    {"puuid": "d", "riotIdGameName": "Duo", "riotIdTagLine": "123", "championName": "Thresh"},
                    {"puuid": "b", "botPlayer": true, "riotIdGameName": "Bot", "championName": "Annie"}]},
                {"teamId": 200, "players": [{"puuid": "e", "riotIdGameName": "Foe", "riotIdTagLine": "EUW", "championName": "Zed"}]}
            ]
        }));
        let s = GameStats::new(&r);
        assert_eq!(s.allies, [Teammate { name: "Duo#123".into(), champion: Some("Thresh".into()) }]);
        assert_eq!(s.patch.as_deref(), Some("16.23"));

        // Only the scoreboard.
        r.eog_stats = None;
        r.live_snapshot = Some(json!({"allPlayers": [
            {"riotId": "Me#EUW", "team": "ORDER", "championName": "Ahri"},
            {"riotId": "Duo#123", "team": "ORDER", "championName": "Thresh"},
            {"riotId": "Foe#EUW", "team": "CHAOS", "championName": "Zed"}
        ]}));
        assert_eq!(allies(&r), [Teammate { name: "Duo#123".into(), champion: Some("Thresh".into()) }]);
    }

    #[test]
    fn orders_both_teams_by_lane() {
        let mut r = GameRecord::new(&json!({}));
        r.player = Some("Me#EUW".into());
        r.live_snapshot = Some(json!({"allPlayers": [
            {"riotId": "Me#EUW", "team": "ORDER", "position": "MIDDLE", "championName": "Ahri"},
            {"riotId": "A#EUW", "team": "ORDER", "position": "UTILITY", "championName": "Thresh"},
            {"riotId": "B#EUW", "team": "ORDER", "position": "TOP", "championName": "Garen"},
            {"riotId": "C#EUW", "team": "CHAOS", "position": "BOTTOM", "championName": "Jinx"},
            {"riotId": "D#EUW", "team": "CHAOS", "position": "", "championName": "Lux"},
            {"riotId": "E#EUW", "team": "CHAOS", "position": "JUNGLE", "championName": "Vi"}
        ]}));
        let t = teams(&r).unwrap();
        assert_eq!(t.ally, ["Garen", "Ahri", "Thresh"]);
        assert_eq!(t.enemy, ["Vi", "Jinx", "Lux"]);

        // No scoreboard: the end-of-game block.
        r.live_snapshot = None;
        r.eog_stats = Some(json!({
            "localPlayer": {"teamId": 100},
            "teams": [
                {"teamId": 100, "players": [
                    {"championName": "Ahri", "selectedPosition": "MIDDLE"},
                    {"championName": "Garen", "selectedPosition": "TOP"}]},
                {"teamId": 200, "players": [
                    {"championName": "Zed", "selectedPosition": "MIDDLE"},
                    {"championName": "Darius", "detectedTeamPosition": "TOP"}]}
            ]
        }));
        let t = teams(&r).unwrap();
        assert_eq!(t.ally, ["Garen", "Ahri"]);
        assert_eq!(t.enemy, ["Darius", "Zed"]);
    }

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
