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

/// Games played in a queue, which the client counts up by one per game.
fn played(r: &RankEntry) -> i64 {
    r.wins + r.losses
}

/// What [`repair`] needs of a game.
pub struct Played<'a> {
    pub id: &'a str,
    pub queue_id: Option<i64>,
    pub result: Option<&'a str>,
    pub before: Option<&'a [RankEntry]>,
    pub after: Option<&'a [RankEntry]>,
}

/// A queue standing a game should have stored, where it has a different one.
#[derive(Debug, PartialEq)]
pub struct Fix {
    pub id: String,
    pub queue_type: &'static str,
    pub before: Option<RankEntry>,
    pub after: Option<RankEntry>,
    /// The stored "after" is another game's count and there is no right one yet.
    pub drop_after: bool,
}

/// Puts every game's standing before and after it right, from all the
/// standings any game saw (`games` oldest first, `latest` read just now).
///
/// The client counts a game a few minutes after it, sometimes later. Two
/// things go wrong then: a game ends before it counted the previous one, so
/// that one gets no standing after it and the next game's "before" is the old
/// standing; or Hazuki restarts while waiting. The game count fixes both: a
/// ranked game starts at the count after the previous one (or later, when
/// games weren't recorded), and its "after" is the first standing seen with
/// one more game, which must be one more win or loss as the result says.
pub fn repair(games: &[Played], latest: Option<&[RankEntry]>) -> Vec<Fix> {
    let mut fixes: Vec<Fix> = Vec::new();
    for q in ["RANKED_SOLO_5x5", "RANKED_FLEX_SR"] {
        let find = |list: Option<&[RankEntry]>| list.and_then(|l| l.iter().find(|e| e.queue_type == q)).cloned();
        // Every standing seen, by games played: its first and its last sighting
        // (LP can change without a game, e.g. dodges).
        let mut first = std::collections::HashMap::new();
        let mut last = std::collections::HashMap::new();
        let seen = games.iter().flat_map(|g| [find(g.before), find(g.after)]).chain([find(latest)]).flatten();
        for e in seen {
            first.entry(played(&e)).or_insert_with(|| e.clone());
            last.insert(played(&e), e);
        }
        let mut next: Option<i64> = None;
        for g in games.iter().filter(|g| queue_type(g.queue_id) == Some(q)) {
            let own_before = find(g.before);
            let own_after = find(g.after);
            let Some(start) = own_before.as_ref().map(played).max(next) else { continue };
            let win = match g.result {
                Some("Win") => true,
                Some("Lose") => false,
                // Remakes and unknown results: the count may not have moved.
                _ => {
                    next = Some(start);
                    continue;
                }
            };
            next = Some(start + 1);
            let before = own_before.clone().filter(|e| played(e) == start).or_else(|| last.get(&start).cloned());
            let after = own_after.clone().filter(|e| played(e) == start + 1).or_else(|| first.get(&(start + 1)).cloned());
            // The standing after must be this game's result.
            let after = after.filter(|a| {
                before.as_ref().is_some_and(|b| if win { a.wins == b.wins + 1 } else { a.losses == b.losses + 1 })
            });
            let wrong_after = own_after.as_ref().is_some_and(|a| played(a) != start + 1);
            let fix = Fix {
                id: g.id.to_string(),
                queue_type: q,
                before: before.filter(|b| own_before.as_ref() != Some(b)),
                drop_after: wrong_after && after.is_none(),
                after: after.filter(|a| own_after.as_ref() != Some(a)),
            };
            if fix.before.is_some() || fix.after.is_some() || fix.drop_after {
                fixes.push(fix);
            }
        }
    }
    fixes
}

/// Replace (or add) one queue's entry in a stored standing.
pub fn set_entry(list: &mut Option<Vec<RankEntry>>, entry: RankEntry) {
    let list = list.get_or_insert_with(Vec::new);
    list.retain(|e| e.queue_type != entry.queue_type);
    list.push(entry);
}

/// Drop one queue's entry from a stored standing (it belonged to another game).
pub fn drop_entry(list: &mut Option<Vec<RankEntry>>, queue_type: &str) {
    if let Some(l) = list {
        l.retain(|e| e.queue_type != queue_type);
    }
}

/// Run [`repair`] over the saved games and save what it fixes; `latest` is
/// a standing just read from the client. Returns the games that got their
/// standing after them (so their LP is known now).
pub fn repair_saved(root: &std::path::Path, latest: Option<&[RankEntry]>) -> Vec<String> {
    let mut records = crate::all_records(root);
    records.sort_by(|a, b| a.started_at.cmp(&b.started_at));
    let games: Vec<Played> = records
        .iter()
        .map(|r| Played {
            id: &r.id,
            queue_id: r.queue_id,
            result: r.result.as_deref(),
            before: r.rank_before.as_deref(),
            after: r.rank_after.as_deref(),
        })
        .collect();
    let mut counted = Vec::new();
    for fix in repair(&games, latest) {
        let Fix { id, queue_type, before, after, drop_after } = fix;
        let got_after = after.is_some();
        let saved = crate::clips::update_record(root, &id, |r| {
            if let Some(b) = before {
                set_entry(&mut r.rank_before, b);
            }
            if let Some(a) = after {
                set_entry(&mut r.rank_after, a);
            }
            if drop_after {
                drop_entry(&mut r.rank_after, queue_type);
            }
            Ok(())
        });
        match saved {
            Ok(()) => {
                log::info!("corrected the ranked standing of {id}");
                if got_after {
                    counted.push(id);
                }
            }
            Err(e) => log::warn!("could not correct the ranked standing of {id}: {e:#}"),
        }
    }
    counted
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

    fn solo(lp: i64, wins: i64, losses: i64) -> Vec<RankEntry> {
        vec![RankEntry { queue_type: "RANKED_SOLO_5x5".into(), tier: "GOLD".into(), division: "II".into(), lp, wins, losses }]
    }

    #[test]
    fn repairs_late_and_stale_standings() {
        // Real case: the client counted the loss of game "a" only during game
        // "b", Hazuki restarted meanwhile, so "a" has no standing after it and
        // "b" started on the old standing and ended on a's count.
        let (s0, s1, s2) = (solo(60, 135, 138), solo(40, 135, 139), solo(60, 136, 139));
        let games = [
            Played { id: "a", queue_id: Some(420), result: Some("Lose"), before: Some(&s0), after: None },
            Played { id: "b", queue_id: Some(420), result: Some("Win"), before: Some(&s0), after: Some(&s1) },
        ];
        let fixes = repair(&games, None);
        assert_eq!(fixes.len(), 2);
        assert_eq!((fixes[0].id.as_str(), fixes[0].after.as_ref(), fixes[0].before.as_ref()), ("a", Some(&s1[0]), None));
        // b starts after a's loss; its own end isn't known yet, so the wrong one goes.
        assert_eq!((fixes[1].before.as_ref(), fixes[1].after.as_ref(), fixes[1].drop_after), (Some(&s1[0]), None, true));

        // Later the client counts b too.
        let fixes = repair(&games, Some(&s2));
        assert_eq!((fixes[1].after.as_ref(), fixes[1].drop_after), (Some(&s2[0]), false));
    }

    #[test]
    fn repair_leaves_good_records_and_checks_the_result() {
        let (s0, s1) = (solo(60, 135, 138), solo(80, 136, 138));
        let good = [Played { id: "a", queue_id: Some(420), result: Some("Win"), before: Some(&s0), after: Some(&s1) }];
        assert!(repair(&good, None).is_empty());
        // A loss can't end on one more win: no standing is made up for it.
        let lost = [Played { id: "a", queue_id: Some(420), result: Some("Lose"), before: Some(&s0), after: None }];
        assert!(repair(&lost, Some(&s1)).is_empty());
        // A game that wasn't recorded in between: the next one starts later.
        let s3 = solo(40, 136, 139);
        let gap = [
            Played { id: "a", queue_id: Some(420), result: Some("Win"), before: Some(&s0), after: Some(&s1) },
            Played { id: "c", queue_id: Some(420), result: Some("Lose"), before: Some(&s1), after: Some(&s3) },
        ];
        assert!(repair(&gap, None).is_empty());
    }
}
