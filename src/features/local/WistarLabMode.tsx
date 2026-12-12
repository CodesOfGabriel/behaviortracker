import { t } from "../../i18n";
import { useState } from "react";
import { SelectMenu } from "../../components/ui/SelectMenu";

export function useWistarLabMode() {
  const [mode, setMode] = useState("wistar");
  const controls = (busy: boolean) => <SelectMenu label={t("Modelo local")} value={mode}
    disabled={busy} onChange={setMode} options={[
      { value: "classical", label: "OpenCV" },
      { value: "wistar", label: t("Wistar Lab V1 — Experimental") },
    ]} />;
  return { enabled: mode === "wistar", controls };
}
