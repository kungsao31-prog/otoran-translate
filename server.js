import express from "express";
import multer from "multer";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { execFile } from "child_process";
import { promisify } from "util";
import {
  generateWithCooldownFallback,
  translateSrtWithProgress,
  isAbortError,
} from "./geminiEngine.js";
import { renderKhmerMp4FromSrt } from "./khmerDubExporter.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const execFileAsync = promisify(execFile);

const app = express();
const PORT = Number(process.env.PORT || 3000);

const publicDir = path.join(__dirname, "public");
const uploadDir = path.join(__dirname, "uploads");
const outputDir = path.join(__dirname, "outputs");

fs.mkdirSync(publicDir, { recursive: true });
fs.mkdirSync(uploadDir, { recursive: true });
fs.mkdirSync(outputDir, { recursive: true });

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));
app.use(express.static(publicDir));
app.use("/outputs", express.static(outputDir));

const upload = multer({
  dest: uploadDir,
  limits: { fileSize: 200 * 1024 * 1024 }, // 200MB
});

app.get("/health", (req, res) => {
  res.json({ ok: true, service: "otoran-translate" });
});

// បកប្រែអត្ថបទ SRT ជា Batch ទៅជាភាសាខ្មែរ
app.post("/api/translate-srt", async (req, res) => {
  const controller = new AbortController();
  req.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const { srtText, batchSize = 12, concurrency = 2, targetLang = "ភាសាខ្មែរ" } =
      req.body || {};

    if (!srtText || !String(srtText).trim()) {
      return res.status(400).json({ error: "សូមបិទភ្ជាប់អត្ថបទ SRT ជាមុន" });
    }

    const result = await translateSrtWithProgress(String(srtText), {
      targetLang: String(targetLang || "ភាសាខ្មែរ"),
      batchSize: Math.max(1, Number(batchSize) || 12),
      concurrency: Math.max(1, Number(concurrency) || 2),
      signal: controller.signal,
    });

    const outSrtName = `translated_${Date.now()}.srt`;
    const outSrtPath = path.join(outputDir, outSrtName);
    fs.writeFileSync(outSrtPath, result.srt, "utf8");

    return res.json({
      ok: true,
      srt: result.srt,
      totalBlocks: result.totalBlocks,
      srtUrl: `/outputs/${outSrtName}`,
    });
  } catch (err) {
    if (isAbortError(err)) {
      return res.status(499).json({ error: "ដំណើរការត្រូវបានបញ្ឈប់" });
    }
    console.error("Translate SRT error:", err);
    return res.status(500).json({
      error: err?.message || "បរាជ័យក្នុងការបកប្រែ SRT",
    });
  }
});

// Upload វីដេអូដើម (ចិន ឬ អង់គ្លេស) -> បកប្រែទៅជា SRT ខ្មែរ -> បញ្ចូលសំឡេង AI + ចេញ MP4 ខ្មែរ
app.post("/api/auto-translate-video", upload.single("video"), async (req, res) => {
  let videoPath = "";
  let audioPath = "";

  try {
    if (!req.file) {
      return res.status(400).json({ error: "សូមជ្រើសរើសឯកសារវីដេអូដើមជាមុន" });
    }

    videoPath = req.file.path;
    audioPath = `${videoPath}.mp3`;

    const sourceLang = req.body.sourceLang === "en" ? "អង់គ្លេស" : "ចិន";
    const voice =
      req.body.voice === "km-KH-SreymomNeural"
        ? "km-KH-SreymomNeural"
        : "km-KH-PisethNeural";
    const bannerText = String(req.body.bannerText || "").trim();
    const batchSize = Math.max(1, Number(req.body.batchSize) || 12);
    const concurrency = Math.max(1, Number(req.body.concurrency) || 2);

    // 1. ទាញសំឡេងពីវីដេអូដើមដោយ FFmpeg
    await execFileAsync("ffmpeg", [
      "-y",
      "-i",
      videoPath,
      "-vn",
      "-acodec",
      "libmp3lame",
      "-ar",
      "16000",
      "-ac",
      "1",
      audioPath,
    ]);

    // 2. ស្តាប់សំឡេងដើម (ចិន/អង់គ្លេស) ដោយ Gemini ដើម្បីបង្កើត SRT ដើម
    const audioBuffer = fs.readFileSync(audioPath);
    const draftRes = await generateWithCooldownFallback(
      [
        {
          inlineData: {
            mimeType: "audio/mp3",
            data: audioBuffer.toString("base64"),
          },
        },
        `ស្តាប់សំឡេងភាសា${sourceLang}នេះ ហើយបង្កើតអត្ថបទអនុក្រមទម្រង់ SRT ត្រឹមត្រូវតាមម៉ោង (00:00:00,000 --> 00:00:00,000) ដោយត្រឡប់តែអត្ថបទ SRT សុទ្ធប៉ុណ្ណោះ៖`,
      ],
      "អ្នកជាអ្នកបង្កើត SRT ពីសំឡេង។ ត្រឡប់តែទម្រង់ SRT សុទ្ធដោយគ្មាន Markdown។"
    );

    const rawDraftSrt = String(draftRes.text || "")
      .replace(/^```srt\s*/i, "")
      .replace(/^```\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();

    // 3. បកប្រែ SRT ទៅជាភាសាខ្មែរ
    const translated = await translateSrtWithProgress(rawDraftSrt, {
      targetLang: "ភាសាខ្មែរ",
      batchSize,
      concurrency,
    });

    const outSrtName = `khmer_${Date.now()}.srt`;
    const outSrtPath = path.join(outputDir, outSrtName);
    fs.writeFileSync(outSrtPath, translated.srt, "utf8");

    // 4. បញ្ចូលសំឡេង MsEdgeTTS ខ្មែរ និង Render ចេញជា MP4 ខ្មែរ
    const dubbed = await renderKhmerMp4FromSrt({
      videoPath,
      srtText: translated.srt,
      voice,
      bannerText,
      outputDir,
    });

    return res.json({
      ok: true,
      sourceLang,
      voice,
      srt: translated.srt,
      srtUrl: `/outputs/${outSrtName}`,
      mp4Url: dubbed.mp4Url,
      uploadedVideoName: req.file.originalname,
    });
  } catch (err) {
    console.error("Auto translate video error:", err);
    return res.status(500).json({
      error: err?.message || "បរាជ័យក្នុងការបកប្រែវីដេអូដោយស្វ័យប្រវត្តិ",
    });
  } finally {
    if (videoPath) fs.unlink(videoPath, () => {});
    if (audioPath) fs.unlink(audioPath, () => {});
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Otoran Translate running on port ${PORT}`);
});
                                
