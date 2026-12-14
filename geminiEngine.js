import { GoogleGenAI } from "@google/genai";

const ENV_KEYS = (process.env.GEMINI_API_KEYS || "")
  .split(",")
  .map((k) => k.trim())
  .filter(Boolean);

const API_KEYS =
  ENV_KEYS.length > 0
    ? ENV_KEYS
    : [
        "KEY_FROM_PROJECT_1",
        "KEY_FROM_PROJECT_2",
        "KEY_FROM_PROJECT_3",
        "KEY_FROM_PROJECT_4",
      ];

const MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-2.5-flash",
];

const COOLDOWN_MS = Number(process.env.GEMINI_KEY_COOLDOWN_MS || 45000);
const keyCooldownUntil = new Map();
let rrIndex = 0;

export function createAbortError(message = "ដំណើរការត្រូវបានបញ្ឈប់ដោយអ្នកប្រើប្រាស់") {
  const err = new Error(message);
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  return err;
}

export function isAbortError(err) {
  return (
    err?.name === "AbortError" ||
    err?.code === "ABORT_ERR" ||
    String(err?.message || "").toLowerCase().includes("aborted")
  );
}

export function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

export function sleepAbortable(ms, signal) {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function chunkArray(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function isKeyCoolingDown(key, now = Date.now()) {
  const until = keyCooldownUntil.get(key) || 0;
  if (until > now) return true;
  if (until !== 0) keyCooldownUntil.delete(key);
  return false;
}

function putKeyOnCooldown(key, ms = COOLDOWN_MS) {
  keyCooldownUntil.set(key, Date.now() + ms);
}

function pickAvailableKey() {
  if (API_KEYS.length === 0) {
    throw new Error("មិនមាន Gemini API Key ត្រូវបានកំណត់ទេ");
  }

  const now = Date.now();
  for (let i = 0; i < API_KEYS.length; i++) {
    const idx = (rrIndex + i) % API_KEYS.length;
    const candidate = API_KEYS[idx];
    if (!isKeyCoolingDown(candidate, now)) {
      rrIndex = (idx + 1) % API_KEYS.length;
      return { key: candidate, label: `Key#${idx + 1}`, cooledDown: false, waitMs: 0 }; } }  let soonestKey = API_KEYS[0]; let soonestLabel = "Key#1"; let soonestTime = keyCooldownUntil.get(API_KEYS[0]) \vert{}\vert{} Infinity;  API_KEYS.forEach((k, idx) => { const t = keyCooldownUntil.get(k) \vert{}\vert{} Infinity; if (t < soonestTime) { soonestTime = t; soonestKey = k; soonestLabel = `Key#${idx + 1}`;
    }
  });

  rrIndex = (rrIndex + 1) % API_KEYS.length;
  return {
    key: soonestKey,
    label: soonestLabel,
    cooledDown: true,
    waitMs: Math.max(0, soonestTime - now),
  };
}

function isRateLimitError(err) {
  const status = err?.status || err?.code || err?.response?.status;
  const msg = String(err?.message || "").toLowerCase();
  return (
    status === 429 ||
    msg.includes("429") ||
    msg.includes("quota") ||
    msg.includes("rate limit") ||
    msg.includes("resource_exhausted")
  );
}

function isTransientError(err) {
  const status = err?.status || err?.code || err?.response?.status;
  const msg = String(err?.message || "").toLowerCase();
  return (
    isRateLimitError(err) ||
    status === 503 ||
    status === 500 ||
    msg.includes("overloaded") ||
    msg.includes("unavailable") ||
    msg.includes("timeout")
  );
}

export async function generateWithCooldownFallback(prompt, systemInstruction = "", signal) {
  throwIfAborted(signal);

  const maxAttempts = Math.max(API_KEYS.length * MODELS.length, MODELS.length);
  let lastError = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    throwIfAborted(signal);

    const picked = pickAvailableKey();
    if (picked.cooledDown && picked.waitMs > 0 && attempt > 0) {
      await sleepAbortable(Math.min(picked.waitMs, 1500), signal);
    }

    const model = MODELS[attempt % MODELS.length];

    try {
      const ai = new GoogleGenAI({ apiKey: picked.key });
      const response = await ai.models.generateContent({
        model,
        contents: prompt,
        config: {
          ...(systemInstruction ? { systemInstruction } : {}),
          ...(signal ? { abortSignal: signal } : {}),
        },
      });

      throwIfAborted(signal);

      if (response?.text) {
        return {
          text: response.text.trim(),
          keyUsed: picked.label,
          modelUsed: model,
        };
      }
      throw new Error("ចម្លើយទទេពី Gemini");
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        throw createAbortError();
      }

      lastError = err;

      if (isRateLimitError(err)) {
        putKeyOnCooldown(picked.key);
        console.warn(
          `[Otoran 429 Cooldown] ${picked.label} ផ្អាក ${COOLDOWN_MS / 1000}s -> ប្តូរទៅ ${model} / Key បន្ទាប់` ); await sleepAbortable(250, signal); continue; }  if (isTransientError(err)) { console.warn(`[Otoran Retry] ${picked.label} | ${model} (${err?.status || err?.message})`);
        await sleepAbortable(Math.min(400 * (attempt + 1), 2000), signal);
        continue;
      }

      throw err;
    }
  }

  throw new Error(
    `បរាជ័យបន្ទាប់ពីព្យាយាម ${maxAttempts} ដង: ${lastError?.message || lastError}`
  );
}

export async function translateLinesBatch(lines, options = {}) {
  const {
    batchSize = 12,
    concurrency = 2,
    targetLang = "ភាសាខ្មែរ",
    signal,
  } = options;

  throwIfAborted(signal);
  if (!Array.isArray(lines) || lines.length === 0) return [];

  const batches = chunkArray(lines, batchSize);
  const results = new Array(batches.length);
  let nextBatchIdx = 0;

  const systemInstruction = `អ្នកជាអ្នកជំនាញបកប្រែអត្ថបទអនុក្រម (Subtitles/SRT) ទៅជា${targetLang} ធម្មជាតិ ខ្លី និងស័ក្តិសមសម្រាប់បញ្ចូលសំឡេង (Dubbing)។
ច្បាប់តឹងរ៉ឹង៖
1. ទទួល JSON Array នៃ strings ប្រវែង N ធាតុ ត្រូវត្រឡប់ JSON Array នៃ strings ប្រវែង N ធាតុដូចគ្នាបេះបិទ។
2. កុំបន្ថែមលេខលំដាប់ ឬ Markdown (\`\`\`json) ឬពាក្យពន្យល់ក្រៅ JSON Array។`;

  async function worker() {
    while (true) {
      throwIfAborted(signal);
      const idx = nextBatchIdx++;
      if (idx >= batches.length) break;

      const batch = batches[idx];
      const { text } = await generateWithCooldownFallback(
        JSON.stringify(batch),
        systemInstruction,
        signal
      );

      throwIfAborted(signal);

      const cleanJson = text
        .replace(/^```json\s*/i, "")
        .replace(/^```\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();

      let parsed;
      try {
        parsed = JSON.parse(cleanJson);
      } catch {
        parsed = [];
      }

      if (!Array.isArray(parsed) || parsed.length !== batch.length) {
        const fixed = [];
        for (let i = 0; i < batch.length; i++) {
          throwIfAborted(signal);
          if (Array.isArray(parsed) && typeof parsed[i] === "string") {
            fixed.push(parsed[i]);
          } else {
            const single = await generateWithCooldownFallback(
              batch[i],
              `បកប្រែឃ្លានេះទៅជា${targetLang}ខ្លី និងធម្មជាតិសម្រាប់បញ្ចូលសំឡេង ត្រឡប់តែអត្ថបទបកប្រែប៉ុណ្ណោះ៖`,
              signal
            );
            fixed.push(single.text);
          }
        }
        parsed = fixed;
      }

      results[idx] = parsed;
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, batches.length) },
    () => worker()
  );
  await Promise.all(workers);

  throwIfAborted(signal);
  return results.flat();
}

export async function translateSrtWithProgress(
  srtText,
  {
    targetLang = "ភាសាខ្មែរ",
    batchSize = 12,
    concurrency = 2,
    signal,
    onProgress,
  } = {}
) {
  throwIfAborted(signal);

  const blocks = srtText
    .replace(/\r\n/g, "\n")
    .trim()
    .split(/\n\s*\n/)
    .filter(Boolean);

  const parsedBlocks = blocks.map((block) => {
    const lines = block.split("\n");
    return {
      indexLine: lines[0]?.trim() || "",
      timeLine: lines[1]?.trim() || "",
      speechText: lines.slice(2).join(" ").trim(),
    };
  });

  const speechLines = parsedBlocks.map((b) => b.speechText || "");
  const totalLines = speechLines.length;
  const lineBatches = chunkArray(speechLines, batchSize);
  const totalBatches = lineBatches.length;

  if (totalBatches === 0) {
    return { srt: "", totalBlocks: 0 };
  }

  let completedBatches = 0;
  let completedLines = 0;

  onProgress?.({
    status: "started",
    percent: 0,
    completedBatches: 0,
    totalBatches,
    completedLines: 0,
    totalLines,
    message: `ចាប់ផ្តើមបកប្រែ ${totalLines} ឃ្លា (${totalBatches} Batch)...`,
  });

  const translatedAll = [];
  for (const group of chunkArray(lineBatches, concurrency)) {
    throwIfAborted(signal);

    const groupResults = await Promise.all(
      group.map(async (singleBatch) => {
        const translatedPart = await translateLinesBatch(singleBatch, {
          batchSize: singleBatch.length,
          concurrency: 1,
          targetLang,
          signal,
        });

        throwIfAborted(signal);

        completedBatches += 1;
        completedLines += singleBatch.length;
        const percent = Math.min(
          99,
          Math.round((completedLines / Math.max(totalLines, 1)) * 100)
        );

        onProgress?.({
          status: "progress",
          percent,
          completedBatches,
          totalBatches,
          completedLines,
          totalLines,
          message: `បកប្រែបាន ${completedBatches}/${totalBatches} Batch (${percent}%)`,
        });

        return translatedPart;
      })
    );

    translatedAll.push(...groupResults.flat());
  }

  throwIfAborted(signal);

  const finalSrt = parsedBlocks
    .map((b, idx) => {
      if (!b.timeLine) return b.speechText;
      const outText = translatedAll[idx] || b.speechText;
      return `${b.indexLine}\n${b.timeLine}\n${outText}`;
    })
    .join("\n\n");

  onProgress?.({
    status: "completed",
    percent: 100,
    completedBatches: totalBatches,
    totalBatches,
    completedLines: totalLines,
    totalLines,
    message: "បកប្រែ SRT រួចរាល់ 100%!",
    srt: finalSrt,
  });

  return { srt: finalSrt, totalBlocks: parsedBlocks.length };
       }
      
