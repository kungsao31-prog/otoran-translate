import fs from "fs/promises";
import path from "path";
import { spawn } from "child_process";
import {
  createAbortError,
  throwIfAborted,
  translateSrtWithProgress,
} from "./geminiEngine.js";
import {
  parseSrtBlocks,
  sliceSrtForSegment,
  buildSegmentDubAudio,
} from "./khmerTtsEngine.js";

const FFMPEG_BIN = process.env.FFMPEG_PATH || "ffmpeg";
const KHMER_FONT_DIR = process.env.KHMER_FONT_DIR || "/usr/share/fonts/truetype/noto";
const KHMER_FONT_FILE =
  process.env.KHMER_FONT_FILE || "/usr/share/fonts/truetype/noto/NotoSansKhmer-Bold.ttf";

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

    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    proc.on("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });

    proc.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg exit ${code}: ${stderr.slice(-600)}`));
    });
  });
}

function escapeDrawtext(str = "") {
  return String(str)
    .replace(/\\/g, "\\\\")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/%/g, "\\%");
}

function escapeFilterPath(p = "") {
  return String(p).replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

function formatAssTime(sec) {
  const clamped = Math.max(0, sec);
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = Math.floor(clamped % 60);
  const cs = Math.floor((clamped - Math.floor(clamped)) * 100);
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

export function srtToAss(
  srtText,
  { fontName = "Noto Sans Khmer", fontSize = 22, marginV = 55 } = {}
) {
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 1
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${fontName},${fontSize},&H00FFFFFF,&H0000FFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,2.5,1,2,40,40,${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const blocks = srtText
    .replace(/\r\n/g, "\n")
    .trim()
    .split(/\n\s*\n/)
    .filter(Boolean);

  const events = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    const timeMatch = lines[1]?.match(
      /(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/
    );
    if (!timeMatch) continue;

    const startSec =
      Number(timeMatch[1]) * 3600 +
      Number(timeMatch[2]) * 60 +
      Number(timeMatch[3]) +
      Number(timeMatch[4]) / 1000;
    const endSec =
      Number(timeMatch[5]) * 3600 +
      Number(timeMatch[6]) * 60 +
      Number(timeMatch[7]) +
      Number(timeMatch[8]) / 1000;

    const text = lines
      .slice(2)
      .join("\\N")
      .replace(/[{}]/g, "");

    if (text.trim()) {
      events.push(
        `Dialogue: 0,${formatAssTime(startSec)},${formatAssTime(endSec)},Default,,0,0,0,,${text}`
      );
    }
  }

  return header + events.join("\n") + "\n";
}

function buildSegmentFilterComplex({
  storyTitle,
  scrollText,
  assPath,
  blurBox = { x: 0.02, y: 0.72, w: 0.96, h: 0.08 },
}) {
  const bx = Number(blurBox.x ?? 0.02);
  const by = Number(blurBox.y ?? 0.72);
  const bw = Number(blurBox.w ?? 0.96);
  const bh = Number(blurBox.h ?? 0.08);

  const safeTitle = escapeDrawtext(storyTitle || "");
  const safeScroll = escapeDrawtext(scrollText || "");
  const fontEsc = escapeFilterPath(KHMER_FONT_FILE);
  const assEsc = escapeFilterPath(assPath);
  const fontsDirEsc = escapeFilterPath(KHMER_FONT_DIR);

  const parts = [];

  parts.push(
    `[0:v]split=2[base][forblur];` +
      `[forblur]crop=iw*${bw}:ih*${bh}:iw*${bx}:ih*${by},boxblur=18:4[blurred];` +
      `[base][blurred]overlay=x=iw*${bx}:y=ih*${by}[v1]`
  );

  let currentLabel = "v1";

  if (safeTitle) {
    parts.push(
      `[${currentLabel}]drawtext=fontfile='${fontEsc}':text='${safeTitle}':` +
        `fontcolor=white:fontsize=36:borderw=3:bordercolor=black@0.85:` +
        `box=1:boxcolor=black@0.45:boxborderw=10:` +
        `x=(w-text_w)/2:y=ih*0.06[v2]`
    );
    currentLabel = "v2";
  }

  if (safeScroll) {
    const cycleSec = 300;
    const travelSec = 12;
    parts.push(
      `[${currentLabel}]drawtext=fontfile='${fontEsc}':text='${safeScroll}':` +
        `fontcolor=yellow:fontsize=28:borderw=2.5:bordercolor=black@0.9:` +
        `x=(w-text_w)/2:` +
        `y='if(lte(mod(t\\,${cycleSec})\\,${travelSec})\\,h-(mod(t\\,${cycleSec})/${travelSec})*(h+text_h)\\,-text_h-50)':` +
        `enable='lte(mod(t\\,${cycleSec})\\,${travelSec})'[v3]`
    );
    currentLabel = "v3";
  }

  const finalLabel = "vout";
  parts.push(
    `[${currentLabel}]subtitles='${assEsc}':fontsdir='${fontsDirEsc}'[${finalLabel}]`
  );

  return { filterComplex: parts.join(";"), videoOutMap: `[${finalLabel}]` };
}

export async function runOtoranFullDrama({
  inputVideoPath,
  srtText,
  storyTitle = "",
  scrollText = "",
  voice = "km-KH-PisethNeural",
  segmentSeconds = 180,
  batchSize = 12,
  concurrency = 2,
  blurBox = { x: 0.02, y: 0.72, w: 0.96, h: 0.08 },
  workDir = "./temp_otoran_job",
  outputMp4Path = "./output/otoran_full_drama.mp4",
  signal,
  onProgress,
}) {
  throwIfAborted(signal);
  await fs.mkdir(workDir, { recursive: true });
  await fs.mkdir(path.dirname(path.resolve(outputMp4Path)), { recursive: true });

  onProgress?.({ percent: 5, message: "កំពុងកាត់វីដេអូវែងជាកង់ខ្លីៗ..." });

  const rawSegPattern = path.join(workDir, "raw_seg_%03d.mp4");
  await runFfmpeg(
    [
      "-y",
      "-i",
      inputVideoPath,
      "-c",
      "copy",
      "-map",
      "0:v:0",
      "-map",
      "0:a?",
      "-f",
      "segment",
      "-segment_time",
      String(segmentSeconds),
      "-reset_timestamps",
      "1",
      rawSegPattern,
    ],
    signal
  );

  const files = (await fs.readdir(workDir))
    .filter((f) => f.startsWith("raw_seg_") && f.endsWith(".mp4"))
    .sort();

  if (files.length === 0) {
    throw new Error("មិនអាចកាត់វីដេអូជាកង់បានទេ");
  }

  onProgress?.({
    percent: 20,
    message: `កាត់បាន ${files.length} កង់ — កំពុងបកប្រែ SRT ជា Batch...`,
  });

  const { srt: translatedSrt } = await translateSrtWithProgress(srtText, {
    targetLang: "ភាសាខ្មែរ",
    batchSize,
    concurrency,
    signal,
    onProgress: (p) => {
      const mapped = 20 + Math.round((p.percent || 0) * 0.3);
      onProgress?.({ percent: mapped, message: p.message });
    },
  });

  throwIfAborted(signal);

  const allTranslatedItems = parseSrtBlocks(translatedSrt);
  const renderedFiles = [];

  for (let i = 0; i < files.length; i++) {
    throwIfAborted(signal);

    const segStart = i * segmentSeconds;
    const segEnd = (i + 1) * segmentSeconds;
    const segItems = sliceSrtForSegment(allTranslatedItems, segStart, segEnd);

    const segSrtText = segItems
      .map((it, idx) => {
        const fmt = (s) => {
          const h = String(Math.floor(s / 3600)).padStart(2, "0");
          const m = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
          const sec = String(Math.floor(s % 60)).padStart(2, "0");
          const ms = String(Math.round((s - Math.floor(s)) * 1000)).padStart(3, "0");
          return `${h}:${m}:${sec},${ms}`;
        };
        return `${idx + 1}\n${fmt(it.startSec)} --> ${fmt(it.endSec)}\n${it.text}`;
      })
      .join("\n\n");

    const segAssPath = path.join(workDir, `seg_${String(i).padStart(3, "0")}.ass`);
    await fs.writeFile(segAssPath, srtToAss(segSrtText), "utf8");

    const segDubPath = path.join(workDir, `dub_${String(i).padStart(3, "0")}.m4a`);
    await buildSegmentDubAudio({
      segmentItems: segItems,
      segmentDurationSec: segmentSeconds,
      workDir: path.join(workDir, `tts_seg_${i}`),
      outputAudioPath: segDubPath,
      voice,
      rate: "+5%",
      ttsConcurrency: 4,
      signal,
    });

    const inSeg = path.join(workDir, files[i]);
    const outSeg = path.join(workDir, `done_seg_${String(i).padStart(3, "0")}.mp4`);

    const { filterComplex, videoOutMap } = buildSegmentFilterComplex({
      storyTitle,
      scrollText,
      assPath: segAssPath,
      blurBox,
    });

    const audioMixFilter =
      `[0:a]volume=0.15[orig_a];` +
      `[1:a]volume=1.3[dub_a];` +
      `[orig_a][dub_a]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]`;

    await runFfmpeg(
      [
        "-y",
        "-i",
        inSeg,
        "-i",
        segDubPath,
        "-filter_complex",
        `${filterComplex};${audioMixFilter}`,
        "-map",
        videoOutMap,
        "-map",
        "[aout]",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "23",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-movflags",
        "+faststart",
        outSeg,
      ],
      signal
    );

    renderedFiles.push(outSeg);
    const renderPercent = 50 + Math.round(((i + 1) / files.length) * 40);
    onProgress?.({
      percent: renderPercent,
      message: `បញ្ចូលសំឡេង AI និង Render កង់ទី ${i + 1}/${files.length} រួចរាល់...`,
    });
  }

  throwIfAborted(signal);
  onProgress?.({ percent: 93, message: "កំពុងផ្គុំកង់ទាំងអស់ជា MP4 តែមួយចប់..." });

  const concatListPath = path.join(workDir, "concat_list.txt");
  const listContent = renderedFiles
    .map((fp) => `file '${path.resolve(fp).replace(/'/g, "'\\''")}'`)
    .join("\n");
  await fs.writeFile(concatListPath, listContent, "utf8");

  await runFfmpeg(
    [
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatListPath,
      "-c",
      "copy",
      "-movflags",
      "+faststart",
      outputMp4Path,
    ],
    signal
  );

  onProgress?.({
    percent: 100,
    message: "Otoran Translate រួចរាល់ 100%! បាន MP4 ពេញលេញតែមួយ។",
    outputMp4Path,
  });

  return { outputMp4Path, segmentsCount: files.length };
      }
    
