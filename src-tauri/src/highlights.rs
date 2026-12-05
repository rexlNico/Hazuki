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
/// Champion kills (by anyone) around a segment needed to call it a teamfight.
const TEAMFIGHT_KILLS: usize = 4;
/// Own kills/deaths/assists in one segment that also make it a teamfight.
const MY_FIGHT_MOMENTS: usize = 3;
/// Seconds around a segment searched for teamfight kills and aces.
const FIGHT_WINDOW: f64 = 10.0;
/// Kills without dying that put a bounty on a player.
const SHUTDOWN_STREAK: u32 = 3;
/// Highlights scoring at least this can be suggested as best moments.
const BEST_MIN_SCORE: u32 = 18;
const BEST_MAX: usize = 6;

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
    /// Champions that helped the killer (deaths only).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub helpers: Vec<String>,
    /// `solo`, `shutdown`, `firstBlood`, `stolen`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Highlight {
    /// Video seconds.
    pub start: f64,
    pub end: f64,
    pub label: String,
    pub moments: Vec<Moment>,
    /// How clip-worthy the segment is (see `score`).
    pub score: u32,
    /// `teamfight`, `ace`, plus the moment tags.
    pub tags: Vec<&'static str>,
    /// One of the game's best moments, suggested for clipping.
    pub best: bool,
}

/// Who the recording player is, and how to name other players.
struct Players {
    me: Vec<String>,
    champions: HashMap<String, String>,
    /// Team (`ORDER`/`CHAOS`) per player name.
    teams: HashMap<String, String>,
    my_team: Option<String>,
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
        let mut teams = HashMap::new();
        let players = record
            .live_snapshot
            .as_ref()
            .and_then(|s| s["allPlayers"].as_array())
            .into_iter()
            .flatten();
        for p in players {
            for key in ["riotIdGameName", "riotId", "summonerName"] {
                let Some(name) = p[key].as_str() else { continue };
                if let Some(champ) = p["championName"].as_str() {
                    champions.insert(name.to_string(), champ.to_string());
                }
                if let Some(team) = p["team"].as_str() {
                    teams.insert(name.to_string(), team.to_string());
                }
            }
        }
        let my_team = me.iter().find_map(|n| teams.get(n).cloned());
        Self { me, champions, teams, my_team }
    }

    fn same_team_as_me(&self, name: Option<&str>) -> bool {
        self.my_team.is_some() && name.and_then(|n| self.teams.get(n)) == self.my_team.as_ref()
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
    let make = |kind, icon, event: &GameEvent, label: String, champion: Option<String>| Moment {
        kind,
        game_time: event.time,
        video_time: (event.time + offset).max(0.0),
        label,
        icon,
        champion,
        helpers: Vec::new(),
        tags: Vec::new(),
    };
    let mut out = Vec::new();
    // Kills since last death, per player, for shutdowns.
    let mut streaks: HashMap<&str, u32> = HashMap::new();
    let mut first_blood = true;

    for event in &record.events {
        let killer = str_field(event, "KillerName");
        match event.name.as_str() {
            "ChampionKill" => {
                let victim = str_field(event, "VictimName");
                let assisters: Vec<&str> =
                    event.data["Assisters"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
                let victim_streak = victim.and_then(|v| streaks.remove(v)).unwrap_or(0);
                if let Some(k) = killer {
                    *streaks.entry(k).or_default() += 1;
                }
                let was_first = std::mem::take(&mut first_blood);
                if players.is_me(killer) {
                    let label = format!("Killed {}", players.display(victim));
                    let mut m = make(MomentKind::Kill, "kill", event, label, players.champion(victim));
                    if assisters.is_empty() {
                        m.tags.push("solo");
                    }
                    if victim_streak >= SHUTDOWN_STREAK {
                        m.tags.push("shutdown");
                    }
                    if was_first {
                        m.tags.push("firstBlood");
                    }
                    out.push(m);
                } else if players.is_me(victim) {
                    let label = format!("Killed by {}", players.display(killer));
                    let mut m = make(MomentKind::Death, "death", event, label, players.champion(killer));
                    m.helpers = assisters.iter().filter_map(|a| players.champion(Some(a))).collect();
                    out.push(m);
                } else if players.assisted(event) {
                    let label = format!("Assist on {}", players.display(victim));
                    let mut m = make(MomentKind::Assist, "assist", event, label, players.champion(victim));
                    if victim_streak >= SHUTDOWN_STREAK {
                        m.tags.push("shutdown");
                    }
                    out.push(m);
                }
            }
            "Multikill" if players.is_me(killer) => {
                let streak = event.data["KillStreak"].as_i64().unwrap_or(2);
                out.push(make(MomentKind::Multikill, "multikill", event, multikill_name(streak).into(), None));
            }
            _ => {
                if let Some((label, icon)) = objective_label(event)
                    && (players.is_me(killer) || players.assisted(event))
                {
                    let mut m = make(MomentKind::Objective, icon, event, label, None);
                    if str_field(event, "Stolen") == Some("True") {
                        m.tags.push("stolen");
                    }
                    out.push(m);
                }
            }
        }
    }
    out
}

/// Points for how worth clipping a segment is.
fn score(moments: &[Moment], tags: &[&str]) -> u32 {
    let mut points = 0;
    let mut best_multikill = 0;
    for m in moments {
        points += match m.kind {
            MomentKind::Kill => 6,
            MomentKind::Assist => 2,
            MomentKind::Death => 0,
            MomentKind::Multikill => {
                let worth = match m.label.as_str() {
                    "Double kill" => 15,
                    "Triple kill" => 35,
                    "Quadra kill" => 60,
                    _ => 100,
                };
                best_multikill = best_multikill.max(worth);
                0
            }
            MomentKind::Objective => match m.icon {
                "baron" | "atakhan" => 12,
                "dragon" if m.label.starts_with("Elder") => 15,
                "dragon" => 6,
                "herald" => 5,
                "inhibitor" => 4,
                "turret" => 2,
                _ => 1,
            },
        };
        for tag in &m.tags {
            points += match *tag {
                "stolen" => 30,
                "shutdown" => 10,
                "solo" => 8,
                "firstBlood" => 6,
                _ => 0,
            };
        }
    }
    for tag in tags {
        points += match *tag {
            "ace" => 12,
            "teamfight" => 10,
            _ => 0,
        };
    }
    points + best_multikill
}

/// Fight-level tags from all players' events around a segment.
fn fight_tags(record: &GameRecord, players: &Players, moments: &[Moment]) -> Vec<&'static str> {
    let (from, to) = (moments[0].game_time, moments[moments.len() - 1].game_time);
    let near = |e: &&GameEvent| e.time >= from - FIGHT_WINDOW && e.time <= to + FIGHT_WINDOW;
    let mut tags = Vec::new();
    let kills = record.events.iter().filter(near).filter(|e| e.name == "ChampionKill").count();
    // Ignore Multikill entries when counting: they duplicate ChampionKill moments.
    let mine = moments.iter().filter(|m| m.kind.is_combat()).count();
    if kills >= TEAMFIGHT_KILLS || mine >= MY_FIGHT_MOMENTS {
        tags.push("teamfight");
    }
    let ace = record.events.iter().filter(near).any(|e| {
        let acer = str_field(e, "Acer");
        e.name == "Ace" && (players.is_me(acer) || players.same_team_as_me(acer))
    });
    if ace {
        tags.push("ace");
    }
    tags
}

fn segment_label(moments: &[Moment], tags: &[&str]) -> String {
    // Streaks only grow within a fight, so the last multikill is the biggest.
    if let Some(m) = moments.iter().rev().find(|m| m.kind == MomentKind::Multikill) {
        return m.label.clone();
    }
    if let Some(m) = moments.iter().find(|m| m.tags.contains(&"stolen")) {
        return m.label.clone();
    }
    if tags.contains(&"teamfight") {
        return if tags.contains(&"ace") { "Teamfight (ace)" } else { "Teamfight" }.into();
    }
    if let Some(m) = moments.iter().find(|m| m.tags.contains(&"shutdown")) {
        return format!("Shutdown: {}", m.label);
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
    let players = Players::from_record(record);
    let mut groups: Vec<Vec<Moment>> = Vec::new();
    for m in moments {
        match groups.last_mut() {
            Some(group) if m.game_time - group.last().unwrap().game_time <= MERGE_GAP => group.push(m),
            _ => groups.push(vec![m]),
        }
    }
    let mut out: Vec<Highlight> = groups
        .into_iter()
        .map(|group| {
            let mut tags = fight_tags(record, &players, &group);
            let score = score(&group, &tags);
            for t in group.iter().flat_map(|m| &m.tags) {
                if !tags.contains(t) {
                    tags.push(t);
                }
            }
            Highlight {
                start: (group[0].video_time - PRE_ROLL).max(0.0),
                end: group.last().unwrap().video_time + POST_ROLL,
                label: segment_label(&group, &tags),
                moments: group,
                score,
                tags,
                best: false,
            }
        })
        .collect();
    // Suggest the top few as the game's best moments.
    let mut ranked: Vec<usize> = (0..out.len()).filter(|&i| out[i].score >= BEST_MIN_SCORE).collect();
    ranked.sort_by_key(|&i| std::cmp::Reverse(out[i].score));
    for i in ranked.into_iter().take(BEST_MAX) {
        out[i].best = true;
    }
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
    fn spots_shutdowns_solo_kills_and_teamfights() {
        let kill = |id, t, k: &str, v: &str, a: Value| {
            event(id, "ChampionKill", t, json!({"KillerName": k, "VictimName": v, "Assisters": a}))
        };
        let r = record(vec![
            // Foe goes on a 3-kill streak, then Me kills them alone.
            kill(1, 50.0, "Foe", "Ally", json!([])),
            kill(2, 60.0, "Foe", "Ally2", json!([])),
            kill(3, 70.0, "Foe", "Ally3", json!([])),
            kill(4, 200.0, "Me", "Foe", json!([])),
            // A 4-kill fight where Me dies once.
            kill(5, 600.0, "Foe2", "Me", json!(["Foe"])),
            kill(6, 602.0, "Ally", "Foe2", json!([])),
            kill(7, 604.0, "Ally", "Foe", json!([])),
            kill(8, 606.0, "Foe", "Ally2", json!([])),
            event(9, "BaronKill", 900.0, json!({"KillerName": "Me", "Stolen": "True", "Assisters": []})),
        ]);
        let m = moments(&r);
        assert_eq!(m[0].tags, ["solo", "shutdown"]);
        assert_eq!(m[1].kind, MomentKind::Death);
        assert_eq!(m[1].helpers, ["Zed"]);

        let h = highlights(&r);
        assert_eq!(h[0].label, "Shutdown: Killed Zed");
        assert_eq!(h[1].label, "Teamfight");
        assert_eq!(h[2].label, "Baron Nashor (stolen!)");
        assert!(h[2].best && h[0].best && !h[1].best);
        assert!(h[2].score > h[0].score);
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
