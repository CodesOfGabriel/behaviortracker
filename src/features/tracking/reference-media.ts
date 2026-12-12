import { t } from "../../i18n";
import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../colab/connection";

const HASH_BLOCK_SIZE = 4 * 1024 * 1024;

export async function hashReferenceVideo(file: File, signal: AbortSignal, onProgress: (percent: number) => void) {
  if (file.size === 0) throw new Error(t("O vídeo original está vazio."));
  if (!isTauriRuntime()) {
    const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    signal.throwIfAborted();
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  }
  const id = crypto.randomUUID();
  let digest: string | null = null;
  try {
    for (let offset = 0; offset < file.size && !digest; offset += HASH_BLOCK_SIZE) {
      signal.throwIfAborted();
      const end = Math.min(file.size, offset + HASH_BLOCK_SIZE);
      const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
      signal.throwIfAborted();
      digest = await invoke<string | null>("hash_validation_video_block", bytes, { headers: {
        "x-validation-id": id, "x-video-size": String(file.size), "x-offset": String(offset),
      } });
      signal.throwIfAborted();
      if (digest && end !== file.size) throw new Error(t("O SHA-256 foi retornado antes do fim do vídeo."));
      onProgress(Math.floor(100 * end / file.size));
    }
    if (!digest || !/^[a-f0-9]{64}$/.test(digest)) throw new Error(t("SHA-256 do vídeo indisponível."));
    return digest;
  } finally {
    if (!digest) void invoke("cancel_validation_video_hash", { id }).catch(() => undefined);
  }
}
