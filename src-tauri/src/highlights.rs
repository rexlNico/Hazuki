//! Turns raw in-game events into highlight segments of the recording.
//!
//! Events reference players by Riot ID game name (no `#TAG`), so the recording
//! player is matched on that. Moments close together are merged into one
//! segment (a fight), padded before/after, and mapped to video time.

use std::collections::HashMap;

use serde::Serialize;
use serde_json::Value;

use crate::live::GameEvent;
use crate::session::GameRecord;

/// Seconds of lead-up kept before the first moment of a segment.
const PRE_ROLL: f64 = 12.0;
/// Seconds kept after the last moment of a segment.
const POST_ROLL: f64 = 4.0;
/// Moments closer than this are merged into one segment.
const MERGE_GAP: f64 = 15.0;
/// Combat moments in one segment needed to call it a teamfight.
const TEAMFIGHT_MIN: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MomentKind {
    Kill,
    Multikill,
    Death,
    Assist,
    Objective,
}

impl MomentKind {
    fn is_combat(self) -> bool {
        matches!(self, Self::Kill | Self::Death | Self::Assist)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Moment {
    pub kind: MomentKind,
    /// In-game clock seconds.
    pub game_time: f64,
    /// Seconds into the video.
    pub video_time: f64,
    pub label: String,
    /// Icon name for the UI: `kill`, `multikill`, `death`, `assist`, or the
    /// objective (`dragon`, `baron`, `herald`, `voidgrub`, `atakhan`, `turret`, `inhibitor`).
    pub icon: &'static str,
    /// The other champion involved (victim of a kill/assist, killer of a death).
    pub champion: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Highlight {
    /// Video seconds.
    pub start: f64,
    pub end: f64,
    pub label: String,
    pub moments: Vec<Moment>,
}

/// Who the recording player is, and how to name other players.
struct Players {
    me: Vec<String>,
    champions: HashMap<String, String>,
}

impl Players {
    fn from_record(record: &GameRecord) -> Self {
        let mut me = Vec::new();
        if let Some(full) = &record.player {
            me.push(full.clone());
            if let Some((name, _)) = full.split_once('#') {
                me.push(name.to_string());
            }
        }
        let mut champions = HashMap::new();
        let players = record
            .live_snapshot
            .as_ref()
            .and_then(|s| s["allPlayers"].as_array())
            .into_iter()
            .flatten();
        for p in players {
            if let Some(champ) = p["championName"].as_str() {
                for key in ["riotIdGameName", "riotId", "summonerName"] {
                    if let Some(name) = p[key].as_str() {
                        champions.insert(name.to_string(), champ.to_string());
                    }
                }
            }
        }
        Self { me, champions }
    }

    fn is_me(&self, name: Option<&str>) -> bool {
        name.is_some_and(|n| self.me.iter().any(|m| m == n))
    }

    fn assisted(&self, event: &GameEvent) -> bool {
        event.data["Assisters"]
            .as_array()
            .is_some_and(|a| a.iter().any(|n| self.is_me(n.as_str())))
    }

    /// Champion played by this player name, if it is a player.
    fn champion(&self, name: Option<&str>) -> Option<String> {
        self.champions.get(name?).cloned()
    }

    /// Champion name for players; readable names for turrets, minions, monsters.
    fn display(&self, name: Option<&str>) -> String {
        let Some(name) = name else {
            return "unknown".into();
        };
        if let Some(champ) = self.champions.get(name) {
            return champ.clone();
        }
        match () {
            _ if name.starts_with("Turret_") => "a turret".into(),
            _ if name.starts_with("Minion_") => "minions".into(),
            _ if name.starts_with("SRU_") => "a monster".into(),
            _ => name.to_string(),
        }
    }
}

fn str_field<'a>(event: &'a GameEvent, key: &str) -> Option<&'a str> {
    event.data.get(key).and_then(Value::as_str)
}

fn multikill_name(streak: i64) -> &'static str {
    match streak {
        2 => "Double kill",
        3 => "Triple kill",
        4 => "Quadra kill",
        _ => "Penta kill",
    }
}

/// Label and icon for objective events.
fn objective_label(event: &GameEvent) -> Option<(String, &'static str)> {
    let (label, icon) = match event.name.as_str() {
        "DragonKill" => match str_field(event, "DragonType") {
            Some(t) => (format!("{t} dragon"), "dragon"),
            None => ("Dragon".into(), "dragon"),
        },
        "BaronKill" => ("Baron Nashor".into(), "baron"),
        "HeraldKill" => ("Rift Herald".into(), "herald"),
        "HordeKill" => ("Voidgrub".into(), "voidgrub"),
        "AtakhanKill" => ("Atakhan".into(), "atakhan"),
        "TurretKilled" => ("Turret".into(), "turret"),
        "InhibKilled" => ("Inhibitor".into(), "inhibitor"),
        _ => return None,
    };
    let stolen = str_field(event, "Stolen") == Some("True");
    Some((if stolen { format!("{label} (stolen!)") } else { label }, icon))
}

/// The recording player's notable moments, in time order.
pub fn moments(record: &GameRecord) -> Vec<Moment> {
    let players = Players::from_record(record);
    let offset = record.game_time_offset.unwrap_or(0.0);
    let mut out = Vec::new();
    let mut push = |kind, icon, event: &GameEvent, label: String, champion: Option<String>| {
        out.push(Moment {
            kind,
            game_time: event.time,
            video_time: (event.time + offset).max(0.0),
            label,
            icon,
            champion,
        })
    };

    for event in &record.events {
        let killer = str_field(event, "KillerName");
        match event.name.as_str() {
            "ChampionKill" => {
                let victim = str_field(event, "VictimName");
                if players.is_me(killer) {
                    let label = format!("Killed {}", players.display(victim));
                    push(MomentKind::Kill, "kill", event, label, players.champion(victim));
                } else if players.is_me(victim) {
                    let label = format!("Killed by {}", players.display(killer));
                    push(MomentKind::Death, "death", event, label, players.champion(killer));
                } else if players.assisted(event) {
                    let label = format!("Assist on {}", players.display(victim));
                    push(MomentKind::Assist, "assist", event, label, players.champion(victim));
                }
            }
            "Multikill" if players.is_me(killer) => {
                let streak = event.data["KillStreak"].as_i64().unwrap_or(2);
                push(MomentKind::Multikill, "multikill", event, multikill_name(streak).into(), None);
            }
            _ => {
                if let Some((label, icon)) = objective_label(event)
                    && (players.is_me(killer) || players.assisted(event))
                {
                    push(MomentKind::Objective, icon, event, label, None);
                }
            }
        }
    }
    out
}

fn segment_label(moments: &[Moment]) -> String {
    // Streaks only grow within a fight, so the last multikill is the biggest.
    if let Some(m) = moments.iter().rev().find(|m| m.kind == MomentKind::Multikill) {
        return m.label.clone();
    }
    // Ignore Multikill entries when counting: they duplicate ChampionKill moments.
    if moments.iter().filter(|m| m.kind.is_combat()).count() >= TEAMFIGHT_MIN {
        return "Teamfight".into();
    }
    let first = &moments[0].label;
    match moments.len() {
        1 => first.clone(),
        n => format!("{first} +{}", n - 1),
    }
}

/// Merge moments into padded, non-overlapping video segments.
pub fn highlights(record: &GameRecord) -> Vec<Highlight> {
    let moments = moments(record);
    let mut groups: Vec<Vec<Moment>> = Vec::new();
    for m in moments {
        match groups.last_mut() {
            Some(group) if m.game_time - group.last().unwrap().game_time <= MERGE_GAP => group.push(m),
            _ => groups.push(vec![m]),
        }
    }
    let mut out: Vec<Highlight> = groups
        .into_iter()
        .map(|group| Highlight {
            start: (group[0].video_time - PRE_ROLL).max(0.0),
            end: group.last().unwrap().video_time + POST_ROLL,
            label: segment_label(&group),
            moments: group,
        })
        .collect();
    // Padding can make neighbours overlap; clip the earlier one.
    for i in 1..out.len() {
        let next_start = out[i].start;
        if out[i - 1].end > next_start {
            out[i - 1].end = next_start;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn event(id: u64, name: &str, time: f64, data: Value) -> GameEvent {
        let mut full = json!({"EventID": id, "EventName": name, "EventTime": time});
        full.as_object_mut().unwrap().extend(data.as_object().unwrap().clone());
        serde_json::from_value(full).unwrap()
    }

    fn record(events: Vec<GameEvent>) -> GameRecord {
        let mut r = GameRecord::new(&json!({}));
        r.player = Some("Me#EUW".into());
        r.game_time_offset = Some(5.0);
        r.live_snapshot = Some(json!({"allPlayers": [
            {"riotIdGameName": "Me", "championName": "Ahri"},
            {"riotIdGameName": "Foe", "championName": "Zed"},
            {"riotIdGameName": "Foe2", "championName": "Lux"},
        ]}));
        r.events = events;
        r
    }

    #[test]
    fn classifies_moments_by_game_name() {
        let r = record(vec![
            event(1, "ChampionKill", 100.0, json!({"KillerName": "Me", "VictimName": "Foe", "Assisters": []})),
            event(2, "ChampionKill", 200.0, json!({"KillerName": "Turret_TChaos_L1", "VictimName": "Me", "Assisters": []})),
            event(3, "ChampionKill", 300.0, json!({"KillerName": "Ally", "VictimName": "Foe2", "Assisters": ["Me"]})),
            event(4, "DragonKill", 400.0, json!({"KillerName": "Ally", "DragonType": "Fire", "Stolen": "False", "Assisters": ["Me"]})),
            event(5, "TurretKilled", 500.0, json!({"KillerName": "Minion_T100", "Assisters": []})),
        ]);
        let m = moments(&r);
        let summary: Vec<_> = m.iter().map(|m| (m.kind, m.label.as_str())).collect();
        assert_eq!(summary, [
            (MomentKind::Kill, "Killed Zed"),
            (MomentKind::Death, "Killed by a turret"),
            (MomentKind::Assist, "Assist on Lux"),
            (MomentKind::Objective, "Fire dragon"),
        ]);
        assert_eq!(m[0].video_time, 105.0);
        let icons: Vec<_> = m.iter().map(|m| m.icon).collect();
        assert_eq!(icons, ["kill", "death", "assist", "dragon"]);
        assert_eq!(m[0].champion.as_deref(), Some("Zed"));
        assert_eq!(m[1].champion, None); // killed by a turret
    }

    #[test]
    fn merges_fights_and_labels_them() {
        let r = record(vec![
            event(1, "ChampionKill", 100.0, json!({"KillerName": "Me", "VictimName": "Foe", "Assisters": []})),
            event(2, "ChampionKill", 105.0, json!({"KillerName": "Me", "VictimName": "Foe2", "Assisters": []})),
            event(3, "Multikill", 105.0, json!({"KillerName": "Me", "KillStreak": 2})),
            event(4, "ChampionKill", 300.0, json!({"KillerName": "Foe", "VictimName": "Me", "Assisters": []})),
            event(5, "ChampionKill", 305.0, json!({"KillerName": "Ally", "VictimName": "Foe", "Assisters": ["Me"]})),
            event(6, "ChampionKill", 310.0, json!({"KillerName": "Me", "VictimName": "Foe2", "Assisters": []})),
        ]);
        let h = highlights(&r);
        assert_eq!(h.len(), 2);
        assert_eq!(h[0].label, "Double kill");
        assert_eq!((h[0].start, h[0].end), (93.0, 114.0));
        assert_eq!(h[1].label, "Teamfight");
    }

    #[test]
    fn padding_never_overlaps() {
        let r = record(vec![
            event(1, "ChampionKill", 100.0, json!({"KillerName": "Me", "VictimName": "Foe", "Assisters": []})),
            event(2, "ChampionKill", 120.0, json!({"KillerName": "Me", "VictimName": "Foe2", "Assisters": []})),
        ]);
        let h = highlights(&r);
        assert_eq!(h.len(), 2);
        assert!(h[0].end <= h[1].start);
    }
}
