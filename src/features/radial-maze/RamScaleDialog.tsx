import { getAppLanguage, t } from "../../i18n";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Button } from "../../components/ui/Button";
import { WISTAR_REFERENCE_LENGTH_CM } from "../../lib/radial-maze/scale";
import { useAppStore } from "../../store/AppStore";
import type { RadialMazeExperiment } from "../../types";

export function RamScaleDialog({ experiment, onClose }: { experiment: RadialMazeExperiment; onClose: () => void }) {
  const { updateRadialMazeExperiment } = useAppStore();
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [calibration, setCalibration] = useState(String(experiment.spatialCalibration?.pixelsPerCm ?? ""));
  const [referenceLength, setReferenceLength] = useState(String(experiment.wistarReferenceLengthCm ?? ""));
  const positiveOrEmpty = (value: string) => value === "" || (Number.isFinite(Number(value)) && Number(value) > 0);
  const valid = positiveOrEmpty(calibration) && positiveOrEmpty(referenceLength);

  useEffect(() => { dialog.current?.showModal(); }, []);

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid) return;
    updateRadialMazeExperiment(experiment.id, {
      spatialCalibration: calibration ? { pixelsPerCm: Number(calibration), method: "planar_uniform" } : undefined,
      wistarReferenceLengthCm: referenceLength ? Number(referenceLength) : undefined,
    });
    dialog.current?.close();
  }

  return <dialog ref={dialog} className="ram-scale-dialog" aria-labelledby={titleId} onClose={onClose}>
    <header><h3 id={titleId}>{t("Escala da trajetória")}</h3></header>
    <form onSubmit={save}>
      <label>{t("Calibração espacial uniforme (pixels por cm)")}<input type="number" min="0" step="any" value={calibration} onChange={event => setCalibration(event.target.value)}/>
      </label>
      <p>{t("Use uma medida no plano do labirinto. Deixe o campo vazio para usar a estimativa corporal quando disponível.")}</p>
      <label>{t("Comprimento corporal de referência do Wistar (cm)")}<input type="number" min="0" step="any" value={referenceLength} onChange={event => setReferenceLength(event.target.value)}
          placeholder={WISTAR_REFERENCE_LENGTH_CM.toLocaleString(getAppLanguage())}/>
      </label>
      <p>{t("Use a distância do focinho à base da cauda. O campo vazio aplica a referência padrão de ")}{WISTAR_REFERENCE_LENGTH_CM.toLocaleString(getAppLanguage())} cm.</p>
      <div className="results-actions">
        <Button type="button" variant="secondary" onClick={() => dialog.current?.close()}>{t("Cancelar")}</Button>
        <Button type="submit" disabled={!valid}>{t("Salvar escala")}</Button>
      </div>
    </form>
  </dialog>;
}
