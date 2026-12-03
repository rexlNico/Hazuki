//! Live Client Data API, served by the game process on `127.0.0.1:2999`
//! while a game (or spectate/replay) is running.

use std::time::Duration;

use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;

const BASE: &str = "https://127.0.0.1:2999/liveclientdata";

/// A single in-game event, e.g. `ChampionKill`, `Multikill`, `DragonKill`.
/// All fields are kept so nothing is lost if Riot adds new ones.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GameEvent {
    #[serde(rename = "EventID")]
    pub id: u64,
    #[serde(rename = "EventName")]
    pub name: String,
    /// Seconds since the in-game clock started.
    #[serde(rename = "EventTime")]
    pub time: f64,
    #[serde(flatten)]
    pub data: serde_json::Map<String, Value>,
}

#[derive(Debug, Deserialize)]
struct EventData {
    #[serde(rename = "Events")]
    events: Vec<GameEvent>,
}

#[derive(Clone)]
pub struct LiveClient {
    http: reqwest::Client,
}

impl LiveClient {
    pub fn new() -> Result<Self> {
        let http = reqwest::Client::builder()
            .danger_accept_invalid_certs(true)
            .timeout(Duration::from_secs(2))
            .build()?;
        Ok(Self { http })
    }

    async fn get<T: serde::de::DeserializeOwned>(&self, path: &str) -> Result<T> {
        let res = self
            .http
            .get(format!("{BASE}{path}"))
            .send()
            .await?
            .error_for_status()?;
        Ok(res.json().await?)
    }

    /// Everything: active player, all players, events and game data.
    pub async fn all_game_data(&self) -> Result<Value> {
        self.get("/allgamedata").await
    }

    pub async fn events(&self) -> Result<Vec<GameEvent>> {
        Ok(self.get::<EventData>("/eventdata").await?.events)
    }

    /// Current in-game clock in seconds.
    pub async fn game_time(&self) -> Result<f64> {
        let stats: Value = self.get("/gamestats").await?;
        stats["gameTime"]
            .as_f64()
            .ok_or_else(|| anyhow::anyhow!("gamestats without gameTime"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deserializes_events_keeping_extra_fields() {
        let json = r#"{"Events":[
            {"EventID":0,"EventName":"GameStart","EventTime":0.05},
            {"EventID":7,"EventName":"ChampionKill","EventTime":312.4,
             "KillerName":"Ahri","VictimName":"Zed","Assisters":["Lee Sin"]}
        ]}"#;
        let data: EventData = serde_json::from_str(json).unwrap();
        assert_eq!(data.events.len(), 2);
        let kill = &data.events[1];
        assert_eq!(kill.name, "ChampionKill");
        assert_eq!(kill.data["KillerName"], "Ahri");
        assert_eq!(kill.data["Assisters"][0], "Lee Sin");
    }
}
