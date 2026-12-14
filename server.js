import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import {
  createAbortError,
  isAbortError,
  translateSrtWithProgress,
} from "./geminiEngine.js";
import { runOtoranFullDrama } from "./dramaStudioEngine.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: "15mb" }));
app.use(express.static(path.join(__dirname, "public")));

app.post("/api/translate-srt-stream", async (req, res) => {
  const { srtText, targetLang, batchSize, concurrency } = req.body || {};

  if (!srtText || typeof srtText !== "string" || !srtText.trim()) {
    return res.status(400).json({ error: "សូមផ្តល់អត្ថបទ SRT (srtText)" });
  }

  const controller = new AbortController();

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  const onDisconnect = () => {
    if (!controller.signal.aborted) {
      controller.abort(createAbortError("Client disconnected"));
    }
  };

  req.on("aborted", onDisconnect);
  res.on("close", () => {
    if (!res.writableFinished) onDisconnect();
  });

  const sendEvent = (eventName, payload) => {
    if (controller.signal.aborted || res.writableEnded) return;
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  const keepAlive = setInterval(() => {
    if (!controller.signal.aborted && !res.writableEnded) {
      res.write(`: ping\n\n`);
    }
  }, 15_000);

  try {
    await translateSrtWithProgress(srtText, {
      targetLang: targetLang || "ភាសាខ្មែរ",
      batchSize: Number(batchSize) || 12,
      concurrency: Number(concurrency) || 2,
      signal: controller.signal,
      onProgress: (info) => {
        sendEvent(info.status === "completed" ? "completed" : "progress", info);
      },
    });
  } catch (err) {
    if (isAbortError(err) || controller.signal.aborted) {
      sendEvent("aborted", { message: "ការបកប្រែត្រូវបានបញ្ឈប់ដោយអ្នកប្រើប្រាស់។" });
    } else {
      sendEvent("error", { message: err?.message || "មានបញ្ហាក្នុងពេលបកប្រែ SRT" });
    }
  } finally {
    clearInterval(keepAlive);
    req.off("aborted", onDisconnect);
    if (!res.writableEnded) res.end();
  }
});

app.post("/api/otoran-full-drama", async (req, res) => {
  const {
    inputVideoPath,
    srtText,
    storyTitle,
    scrollText,
    voice,
    segmentSeconds,
    batchSize,
    concurrency,
    blurBox,
    outputMp4Path,
  } = req.body || {};

  if (!inputVideoPath || !srtText) {
    return res.status(400).json({ error: "ត្រូវការ inputVideoPath និង srtText" });
  }

  const controller = new AbortController();

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  const onDisconnect = () => {
    if (!controller.signal.aborted) {
      controller.abort(createAbortError("Client disconnected"));
    }
  };

  req.on("aborted", onDisconnect);
  res.on("close", () => {
    if (!res.writableFinished) onDisconnect();
  });

  const sendEvent = (eventName, payload) => {
    if (controller.signal.aborted || res.writableEnded) return;
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  const keepAlive = setInterval(() => {
    if (!controller.signal.aborted && !res.writableEnded) {
      res.write(`: ping\n\n`);
    }
  }, 15_000);

  try {
    const result = await runOtoranFullDrama({
      inputVideoPath,
      srtText,
      storyTitle,
      scrollText,
      voice: voice || "km-KH-PisethNeural",
      segmentSeconds: Number(segmentSeconds) || 180,
      batchSize: Number(batchSize) || 12,
      concurrency: Number(concurrency) || 2,
      blurBox,
      outputMp4Path: outputMp4Path || "./output/otoran_full_drama.mp4",
      signal: controller.signal,
      onProgress: (p) => sendEvent("progress", p),
    });

    sendEvent("completed", { percent: 100, ...result });
  } catch (err) {
    if (isAbortError(err) || controller.signal.aborted) {
      sendEvent("aborted", { message: "បានបញ្ឈប់ដំណើរការវីដេអូភ្លាមៗ។" });
    } else {
      sendEvent("error", { message: err?.message || "មានបញ្ហាក្នុងការដំណើរការវីដេអូ" });
    }
  } finally {
    clearInterval(keepAlive);
    req.off("aborted", onDisconnect);
    if (!res.writableEnded) res.end();
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Otoran Translate running on http://localhost:${PORT}`);
});
