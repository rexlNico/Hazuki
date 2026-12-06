//! Ranked standing (tier, division, LP) read from the League client before
//! and after each game, so the stats page can chart LP over time.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RankEntry {
    /// `RANKED_SOLO_5x5`, `RANKED_FLEX_SR`, ...
    pub queue_type: String,
    /// `IRON` ... `CHALLENGER`.
    pub tier: String,
    /// `I` ... `IV`; empty for Master and above.
    pub division: String,
    pub lp: i64,
    pub wins: i64,
    pub losses: i64,
}

/// Ranked queues with a placement, from `/lol-ranked/v1/current-ranked-stats`.
/// TFT queues and unranked/provisional entries are left out.
pub fn parse(stats: &Value) -> Vec<RankEntry> {
    stats["queues"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|q| {
            let queue_type = q["queueType"].as_str()?;
            let tier = q["tier"]
                .as_str()
                .filter(|t| !t.is_empty() && *t != "NONE")?;
            if queue_type.contains("TFT") {
                return None;
            }
            Some(RankEntry {
                queue_type: queue_type.to_string(),
                tier: tier.to_string(),
                division: q["division"]
                    .as_str()
                    .filter(|d| *d != "NA")
                    .unwrap_or("")
                    .to_string(),
                lp: q["leaguePoints"].as_i64().unwrap_or(0),
                wins: q["wins"].as_i64().unwrap_or(0),
                losses: q["losses"].as_i64().unwrap_or(0),
            })
        })
        .collect()
}

/// The client updates ranked stats a little after the game; `after` is only
/// worth keeping once some queue's game count moved.
pub fn changed(before: &[RankEntry], after: &[RankEntry]) -> bool {
    after.iter().any(|a| {
        before
            .iter()
            .find(|b| b.queue_type == a.queue_type)
            .is_none_or(|b| b.wins + b.losses != a.wins + a.losses)
    })
}

const TIERS: [&str; 10] =
    ["IRON", "BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND", "MASTER", "GRANDMASTER", "CHALLENGER"];
/// Master and above have no divisions; LP just keeps counting.
const APEX: usize = 7;

/// Standing on one LP scale (400 per tier, 100 per division), like the
/// stats page's chart, so promotions count as LP too.
pub fn score(r: &RankEntry) -> Option<i64> {
    let tier = TIERS.iter().position(|t| t.eq_ignore_ascii_case(&r.tier))?;
    if tier >= APEX {
        return Some(APEX as i64 * 400 + r.lp);
    }
    let div = match r.division.as_str() {
        "I" => 3,
        "II" => 2,
        "III" => 1,
        _ => 0,
    };
    Some(tier as i64 * 400 + div * 100 + r.lp)
}

/// The ranked queue a game counts for.
fn queue_type(queue_id: Option<i64>) -> Option<&'static str> {
    match queue_id? {
        420 => Some("RANKED_SOLO_5x5"),
        440 => Some("RANKED_FLEX_SR"),
        _ => None,
    }
}

/// The game's queue after it, and the LP won (+) or lost (-).
pub fn change<'a>(queue_id: Option<i64>, before: &[RankEntry], after: &'a [RankEntry]) -> Option<(&'a RankEntry, i64)> {
    let games = |r: &RankEntry| r.wins + r.losses;
    let a = match queue_type(queue_id) {
        Some(q) => after.iter().find(|a| a.queue_type == q)?,
        // Unknown queue: the one whose game count moved.
        None => after.iter().find(|a| before.iter().any(|b| b.queue_type == a.queue_type && games(b) != games(a)))?,
    };
    let b = before.iter().find(|b| b.queue_type == a.queue_type)?;
    if games(a) == games(b) {
        return None;
    }
    Some((a, score(a)? - score(b)?))
}

/// `Gold II` / `Master`.
pub fn name(r: &RankEntry) -> String {
    let mut tier = r.tier.to_lowercase();
    if let Some(first) = tier.get_mut(0..1) {
        first.make_ascii_uppercase();
    }
    if r.division.is_empty() { tier } else { format!("{tier} {}", r.division) }
}

/// `+18 LP · Gold II`, once the client has the standing after the game.
pub fn describe(queue_id: Option<i64>, before: &[RankEntry], after: &[RankEntry]) -> Option<String> {
    let (now, lp) = change(queue_id, before, after)?;
    let sign = if lp > 0 { "+" } else if lp < 0 { "−" } else { "±" };
    Some(format!("{sign}{} LP · {}", lp.abs(), name(now)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_ranked_queues() {
        let stats = json!({"queues": [
            {"queueType": "RANKED_SOLO_5x5", "tier": "GOLD", "division": "II", "leaguePoints": 45, "wins": 10, "losses": 8},
            {"queueType": "RANKED_FLEX_SR", "tier": "", "division": "NA", "leaguePoints": 0, "wins": 0, "losses": 0},
            {"queueType": "RANKED_TFT", "tier": "SILVER", "division": "I", "leaguePoints": 3},
            {"queueType": "RANKED_SOLO_5x5_X", "tier": "MASTER", "division": "NA", "leaguePoints": 120, "wins": 1, "losses": 0}
        ]});
        let r = parse(&stats);
        assert_eq!(r.len(), 2);
        assert_eq!(
            (r[0].tier.as_str(), r[0].division.as_str(), r[0].lp),
            ("GOLD", "II", 45)
        );
        assert_eq!(r[1].division, "");
        let mut after = r.clone();
        assert!(!changed(&r, &after));
        after[0].wins += 1;
        assert!(changed(&r, &after));
    }

    #[test]
    fn lp_change_counts_promotions() {
        let entry = |tier: &str, division: &str, lp: i64, wins: i64| RankEntry {
            queue_type: "RANKED_SOLO_5x5".into(),
            tier: tier.into(),
            division: division.into(),
            lp,
            wins,
            losses: 5,
        };
        let before = [entry("GOLD", "I", 90, 10)];
        let after = [entry("PLATINUM", "IV", 8, 11)];
        let (now, lp) = change(Some(420), &before, &after).unwrap();
        assert_eq!((name(now).as_str(), lp), ("Platinum IV", 18));
        // Flex game: the solo queue entry is not it.
        assert!(change(Some(440), &before, &after).is_none());
        // Not updated yet.
        assert!(change(Some(420), &before, &before).is_none());
        assert_eq!(change(None, &before, &after).map(|c| c.1), Some(18));
    }
}
