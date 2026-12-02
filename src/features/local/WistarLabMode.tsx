import { useState } from "react";
import { SelectMenu } from "../../components/ui/SelectMenu";

export function useWistarLabMode(allowRecovery = false, defaultMode: "classical" | "wistar" = "classical") {
  const [mode, setMode] = useState<string>(defaultMode);
  const controls = (busy: boolean) => <SelectMenu label="Modelo local" value={mode}
    disabled={busy} onChange={setMode} options={[
      { value: "classical", label: "OpenCV" },
      { value: "wistar", label: "Wistar Lab V1 — Experimental" },
      ...(allowRecovery ? [{ value: "recovery", label: "Wistar Lab V1 com recuperação de orientação — Experimental" }] : []),
    ]} />;
  return { enabled: mode !== "classical", recovery: mode === "recovery", controls };
}
