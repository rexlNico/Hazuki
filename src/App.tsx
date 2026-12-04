import { useState } from "react";
import Library from "./components/Library";
import GameView from "./components/GameView";
import "./App.css";

export default function App() {
  const [openGame, setOpenGame] = useState<string | null>(null);

  return openGame ? (
    <GameView id={openGame} onBack={() => setOpenGame(null)} />
  ) : (
    <Library onOpen={setOpenGame} />
  );
}
