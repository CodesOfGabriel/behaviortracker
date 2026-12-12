import { invoke } from "@tauri-apps/api/core";
import { expect, it, vi } from "vitest";
import { hashReferenceVideo } from "./reference-media";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../colab/connection", () => ({ isTauriRuntime: () => true }));

it("sends every block of an original to the desktop SHA-256 command in order", async () => {
  const blockSize = 4 * 1024 * 1024;
  const file = new File([new ArrayBuffer(blockSize + 16)], "original.mp4");
  const digest = "a".repeat(64);
  vi.mocked(invoke).mockResolvedValueOnce(null).mockResolvedValueOnce(digest);

  const result = await hashReferenceVideo(file, new AbortController().signal, vi.fn());

  expect(result).toBe(digest);
  expect(vi.mocked(invoke).mock.calls.map(([command, bytes, options]) => [
    command, (bytes as Uint8Array).byteLength, options?.headers,
  ])).toEqual([
    ["hash_validation_video_block", blockSize, expect.objectContaining({ "x-offset": "0", "x-video-size": String(file.size) })],
    ["hash_validation_video_block", 16, expect.objectContaining({ "x-offset": String(blockSize), "x-video-size": String(file.size) })],
  ]);
});
