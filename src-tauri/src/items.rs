//! Reconstructs the build order from periodic inventory snapshots.
//!
//! The live game API only exposes the current inventory, so purchases are
//! inferred from changes between polls (~2 s apart):
//! - an item (or more of a stack) appears → purchase
//! - an item disappears while gold goes up → sold; within a few seconds of
//!   buying it → undo, and the purchase is dropped
//! - components disappearing when a finished item appears → upgrade (kept)
//! - consumables and trinkets are flagged `minor` so the UI can hide them

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A sale this soon after buying is treated as an undo.
const UNDO_WINDOW: f64 = 15.0;
/// Gold gained between polls beyond this is a sale refund, not passive income.
const REFUND_THRESHOLD: f64 = 25.0;
const TRINKET_SLOT: i64 = 6;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildEntry {
    pub item_id: u32,
    pub name: String,
    /// In-game clock when the purchase was noticed.
    pub game_time: f64,
    /// Potions, wards, elixirs and trinkets.
    pub minor: bool,
    /// Stack size bought at once (e.g. 2 potions).
    pub count: u32,
    pub sold_at: Option<f64>,
}

#[derive(Debug, Clone)]
struct Slot {
    name: String,
    count: u32,
    minor: bool,
}

/// One item stack from the Live Client `items` array.
fn parse_items(items: &Value) -> HashMap<u32, Slot> {
    let mut out: HashMap<u32, Slot> = HashMap::new();
    for item in items.as_array().into_iter().flatten() {
        let Some(id) = item["itemID"].as_u64() else { continue };
        let count = item["count"].as_u64().unwrap_or(1).max(1) as u32;
        let minor = item["consumable"].as_bool().unwrap_or(false)
            || item["slot"].as_i64() == Some(TRINKET_SLOT);
        let name = item["displayName"].as_str().unwrap_or("Unknown item").to_string();
        out.entry(id as u32)
            .and_modify(|s| s.count += count)
            .or_insert(Slot { name, count, minor });
    }
    out
}

#[derive(Debug, Default)]
pub struct ItemTracker {
    previous: HashMap<u32, Slot>,
    previous_gold: Option<f64>,
    entries: Vec<BuildEntry>,
}

impl ItemTracker {
    pub fn entries(&self) -> &[BuildEntry] {
        &self.entries
    }

    /// Feed one poll: the player's `items` array, current gold and game time.
    pub fn update(&mut self, items: &Value, gold: Option<f64>, game_time: f64) {
        let current = parse_items(items);

        let mut added: Vec<(u32, Slot, u32)> = Vec::new();
        let mut removed: Vec<(u32, Slot, u32)> = Vec::new();
        for (id, slot) in &current {
            let before = self.previous.get(id).map_or(0, |s| s.count);
            if slot.count > before {
                added.push((*id, slot.clone(), slot.count - before));
            }
        }
        for (id, slot) in &self.previous {
            let now = current.get(id).map_or(0, |s| s.count);
            if slot.count > now {
                removed.push((*id, slot.clone(), slot.count - now));
            }
        }

        let gold_gain = match (gold, self.previous_gold) {
            (Some(now), Some(before)) => now - before,
            _ => 0.0,
        };
        // Nothing new appeared but gold jumped: what vanished was sold/undone.
        // (Used-up consumables vanish without a refund; components vanish
        // together with the finished item appearing.)
        if added.is_empty() && gold_gain > REFUND_THRESHOLD {
            for (id, slot, _) in &removed {
                if !slot.minor {
                    self.mark_sold(*id, game_time);
                }
            }
        }

        let mut added_sorted = added;
        added_sorted.sort_by_key(|(id, ..)| *id);
        for (id, slot, count) in added_sorted {
            self.entries.push(BuildEntry {
                item_id: id,
                name: slot.name,
                game_time,
                minor: slot.minor,
                count,
                sold_at: None,
            });
        }

        self.previous = current;
        if gold.is_some() {
            self.previous_gold = gold;
        }
    }

    fn mark_sold(&mut self, id: u32, game_time: f64) {
        let Some(pos) = self
            .entries
            .iter()
            .rposition(|e| e.item_id == id && e.sold_at.is_none())
        else {
            return;
        };
        if game_time - self.entries[pos].game_time <= UNDO_WINDOW {
            self.entries.remove(pos); // undo
        } else {
            self.entries[pos].sold_at = Some(game_time);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn item(id: u32, name: &str, count: u32, slot: i64, consumable: bool) -> Value {
        json!({"itemID": id, "displayName": name, "count": count, "slot": slot, "consumable": consumable})
    }

    fn names(t: &ItemTracker) -> Vec<(&str, f64)> {
        t.entries().iter().map(|e| (e.name.as_str(), e.game_time)).collect()
    }

    #[test]
    fn records_purchases_and_upgrades_in_order() {
        let mut t = ItemTracker::default();
        t.update(&json!([]), Some(500.0), 0.0);
        let doran = item(1055, "Doran's Blade", 1, 0, false);
        let pots = item(2003, "Health Potion", 1, 1, true);
        t.update(&json!([doran, pots]), Some(50.0), 10.0);
        let sword = item(1036, "Long Sword", 1, 2, false);
        t.update(&json!([doran, sword]), Some(10.0), 300.0); // potion drunk
        // Long Sword is consumed into the finished item (gold drops).
        let kraken = item(6672, "Kraken Slayer", 1, 2, false);
        t.update(&json!([doran, kraken]), Some(100.0), 800.0);

        assert_eq!(
            names(&t),
            [("Doran's Blade", 10.0), ("Health Potion", 10.0), ("Long Sword", 300.0), ("Kraken Slayer", 800.0)]
        );
        assert!(t.entries()[1].minor);
        assert!(t.entries().iter().all(|e| e.sold_at.is_none()));
    }

    #[test]
    fn undo_removes_the_purchase() {
        let mut t = ItemTracker::default();
        t.update(&json!([]), Some(1300.0), 100.0);
        t.update(&json!([item(3020, "Sorcerer's Shoes", 1, 0, false)]), Some(200.0), 102.0);
        t.update(&json!([]), Some(1300.0), 106.0);
        assert!(t.entries().is_empty());
    }

    #[test]
    fn late_sale_is_marked_sold() {
        let mut t = ItemTracker::default();
        t.update(&json!([]), Some(500.0), 0.0);
        t.update(&json!([item(1055, "Doran's Blade", 1, 0, false)]), Some(50.0), 5.0);
        t.update(&json!([]), Some(400.0), 1500.0);
        assert_eq!(t.entries()[0].sold_at, Some(1500.0));
    }

    #[test]
    fn stacked_consumables_count_extra_purchases() {
        let mut t = ItemTracker::default();
        t.update(&json!([item(2003, "Health Potion", 1, 1, true)]), Some(0.0), 5.0);
        t.update(&json!([item(2003, "Health Potion", 3, 1, true)]), Some(0.0), 400.0);
        let e = t.entries();
        assert_eq!((e.len(), e[1].count, e[1].game_time), (2, 2, 400.0));
    }

    #[test]
    fn trinket_swap_is_minor() {
        let mut t = ItemTracker::default();
        t.update(&json!([item(3340, "Stealth Ward", 1, 6, false)]), Some(500.0), 1.0);
        t.update(&json!([item(3364, "Oracle Lens", 1, 6, false)]), Some(700.0), 600.0);
        assert!(t.entries().iter().all(|e| e.minor));
        assert_eq!(t.entries()[1].name, "Oracle Lens");
    }
}
