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
}
