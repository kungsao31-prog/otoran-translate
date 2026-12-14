import fs from "fs";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";

const execFileAsync = promisify(execFile);

function parseSrtTimeToMs(timeStr) {
  const m = String(timeStr || "")
    .trim()
    .match(/(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/);
  if (!m) return 0;
  return (
    Number(m[1]) * 3600000 +
    Number(m[2]) * 60000 +
    Number(m[3]) * 1000 +
    Number(m[4])
  );
}

function parseSrtBlocks(srtText) {
  return String(srtText || "")
    .replace(/\r\n/g, "\n")
    .trim()
    .split(/\n\s*\n/)
    .map((block) => {
      const lines = block.split("\n").map((l) => l.trim());
      if (lines.length < 3) return null;
      const parts = lines[1].split("-->");
      if (parts.length < 2) return null;
      return {
        startMs: parseSrtTimeToMs(parts[0]),
        endMs: parseSrtTimeToMs(parts[1]),
        text: lines.slice(2).join(" ").trim(),
      };
    })
    .filter((b) => b && b.text);
}

function escapeDrawtext(text) {
  return String(text || "")
    .replace(/\\/g, "\\\\")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'")
    .replace(/\n/g, " ");
}

async function synthKhmerLineToMp3(text, voice, outMp3Path) {
  const tts = new MsEdgeTTS();
  await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const { audioStream } = await tts.toStream(text);

  await new Promise((resolve, reject) => {
    const writeStream = fs.createWriteStream(outMp3Path);
    audioStream.pipe(writeStream);
    audioStream.on("error", reject);
    writeStream.on("error", reject);
    writeStream.on("finish", resolve);
  });
}

export async function renderKhmerMp4FromSrt({
  videoPath,
  srtText,
  voice = "km-KH-PisethNeural",
  bannerText = "",
  outputDir,
}) {
  fs.mkdirSync(outputDir, { recursive: true });
  const workDir = path.join(outputDir, `job_${Date.now()}`);
  fs.mkdirSync(workDir, { recursive: true });

  const blocks = parseSrtBlocks(srtText);
  const dubbedAudioPath = path.join(workDir, "khmer_track.mp3");
  const outMp4Name = `khmer_dub_${Date.now()}.mp4`;
  const outMp4Path = path.join(outputDir, outMp4Name);

  try {
    if (blocks.length === 0) {
      throw new Error("មិនមានឃ្លា SRT ខ្មែរគ្រប់គ្រាន់សម្រាប់បញ្ចូលសំឡេងទេ");
    }

    const validClips = [];
    for (let i = 0; i < blocks.length; i++) {
      const clipPath = path.join(workDir, `line_${i}.mp3`);
      try {
        await synthKhmerLineToMp3(blocks[i].text, voice, clipPath);
        if (fs.existsSync(clipPath) && fs.statSync(clipPath).size > 0) {
          validClips.push({
            path: clipPath,
            delayMs: blocks[i].startMs,
          });
        }
      } catch (e) {
        console.warn(`[MsEdgeTTS skip line ${i + 1}]:`, e?.message || e);
      }
    }

    if (validClips.length === 0) {
      throw new Error("បរាជ័យក្នុងការបង្កើតសំឡេង AI ខ្មែរពី MsEdgeTTS");
    }

    const inputArgs = [];
    const filterParts = [];
    validClips.forEach((clip, idx) => {
      inputArgs.push("-i", clip.path);
      const delay = Math.max(0, clip.delayMs);
      filterParts.push(`[${idx}:a]adelay=${delay}|${delay}[a${idx}]`);
    });
    const mixInputs = validClips.map((_, idx) => `[a${idx}]`).join("");
    filterParts.push(
      `${mixInputs}amix=inputs=${validClips.length}:normalize=0,volume=1.2[aout]`
    );

    await execFileAsync("ffmpeg", [
      "-y",
      ...inputArgs,
      "-filter_complex",
      filterParts.join(";"),
      "-map",
      "[aout]",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "128k",
      dubbedAudioPath,
    ]);

    const fontFile =
      process.env.KHMER_FONT_FILE ||
      "/usr/share/fonts/truetype/noto/NotoSansKhmer-Bold.ttf";

    const vfFilters = [
      "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black",
    ];
    if (bannerText && fs.existsSync(fontFile)) {
      const safeText = escapeDrawtext(bannerText);
      vfFilters.push(
        `drawtext=fontfile='${fontFile}':text='${safeText}':fontcolor=white:fontsize=36:box=1:boxcolor=black@0.55:boxborderw=10:x=(w-text_w)/2:y=h-h*0.18`
      );
    }

    await execFileAsync("ffmpeg", [
      "-y",
      "-i",
      videoPath,
      "-i",
      dubbedAudioPath,
      "-filter_complex",
      `[0:a]volume=0.15[orig];[orig][1:a]amix=inputs=2:duration=first:dropout_transition=2[final_a]`,
      "-vf",
      vfFilters.join(","),
      "-map",
      "0:v:0",
      "-map",
      "[final_a]",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "26",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-shortest",
      outMp4Path,
    ]);

    return {
      mp4FileName: outMp4Name,
      mp4Url: `/outputs/${outMp4Name}`,
    };
  } finally {
    fs.rm(workDir, { recursive: true, force: true }, () => {});
  }
      }
    
