import fs from "fs/promises";
import path from "path";
import { spawn } from "child_process";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import { createAbortError, throwIfAborted } from "./geminiEngine.js";

const FFMPEG_BIN = process.env.FFMPEG_PATH || "ffmpeg";

function runFfmpeg(args, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(createAbortError());
    const proc = spawn(FFMPEG_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";

    const onAbort = () => {
      proc.kill("SIGKILL");
      reject(createAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    proc.stderr.on("data", (d) => (stderr += d.toString()));
    proc.on("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    proc.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg TTS mix exit ${code}: ${stderr.slice(-500)}`));
    });
  });
}

export function parseSrtBlocks(srtText) {
  const blocks = srtText
    .replace(/\r\n/g, "\n")
    .trim()
    .split(/\n\s*\n/)
    .filter(Boolean);

  const items = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    const m = lines[1]?.match(
      /(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/
    );
    if (!m) continue;

    const startSec = +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4] / 1000;
    const endSec = +m[5] * 3600 + +m[6] * 60 + +m[7] + +m[8] / 1000;
    const text = lines.slice(2).join(" ").trim();
    if (text) items.push({ startSec, endSec, text });
  }
  return items;
}

export function sliceSrtForSegment(allItems, segStart, segEnd) {
  return allItems
    .filter((it) => it.endSec > segStart && it.startSec < segEnd)
    .map((it) => ({
      startSec: Math.max(0, it.startSec - segStart),
      endSec: Math.min(segEnd - segStart, it.endSec - segStart),
      text: it.text,
    }));
}

async function synthesizeLineToMp3(text, outFile, voice = "km-KH-PisethNeural", rate = "+5%") {
  const tts = new MsEdgeTTS();
  await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const { audioStream } = tts.toStream(text, { rate });

  const chunks = [];
  for await (const chunk of audioStream) {
    chunks.push(chunk);
  }
  await fs.writeFile(outFile, Buffer.concat(chunks));
}

export async function buildSegmentDubAudio({
  segmentItems,
  segmentDurationSec,
  workDir,
  outputAudioPath,
  voice = "km-KH-PisethNeural",
  rate = "+5%",
  ttsConcurrency = 4,
  signal,
}) {
  throwIfAborted(signal);
  await fs.mkdir(workDir, { recursive: true });

  if (!segmentItems || segmentItems.length === 0) {
    await runFfmpeg(
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=44100:cl=stereo",
        "-t",
        String(segmentDurationSec),
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        outputAudioPath,
      ],
      signal
    );
    return outputAudioPath;
  }

  const generated = new Array(segmentItems.length);
  let nextIdx = 0;

  async function worker() {
    while (true) {
      throwIfAborted(signal);
      const i = nextIdx++;
      if (i >= segmentItems.length) break;

      const clipPath = path.join(workDir, `line_${String(i).padStart(4, "0")}.mp3`);
      await synthesizeLineToMp3(segmentItems[i].text, clipPath, voice, rate);
      generated[i] = {
        path: clipPath,
        delayMs: Math.max(0, Math.round(segmentItems[i].startSec * 1000)),
      };
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(ttsConcurrency, segmentItems.length) }, () => worker())
  );

  throwIfAborted(signal);

  const args = [
    "-y",
    "-f",
    "lavfi",
    "-t",
    String(segmentDurationSec),
    "-i",
    "anullsrc=r=44100:cl=stereo",
  ];
  const filters = [];
  const mixInputs = ["[0:a]"];

  generated.forEach((clip, idx) => {
    args.push("-i", clip.path);
    const inputNum = idx + 1;
    const label = `a${inputNum}`;
    filters.push(
      `[${inputNum}:a]aresample=44100,aformat=channel_layouts=stereo,adelay=${clip.delayMs}|${clip.delayMs}[${label}]`
    );
    mixInputs.push(`[${label}]`);
  });

  filters.push(
    `${mixInputs.join("")}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=0:normalize=0[dubbed]`
  );

  args.push(
    "-filter_complex",
    filters.join(";"),
    "-map",
    "[dubbed]",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    outputAudioPath
  );

  await runFfmpeg(args, signal);
  return outputAudioPath;
}
