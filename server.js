const express = require("express");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const { execFile, spawn } = require("child_process");
const { v4: uuidv4 } = require("uuid");
const fs = require("fs");
const path = require("path");
const os = require("os");

const app = express();
app.use(cors());
app.use(express.json());

// Rate limiting: 20 requests per minute per IP
const limiter = rateLimit({ windowMs: 60_000, max: 20, message: { error: "Too many requests" } });
app.use(limiter);

const TMP = path.join(os.tmpdir(), "ytgrab");
fs.mkdirSync(TMP, { recursive: true });

// In-memory job store
const jobs = new Map();

// ── Helpers ──────────────────────────────────────────────

function ytdlp(...args) {
  return new Promise((resolve, reject) => {
    execFile("yt-dlp", args, { timeout: 30_000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message));
      resolve(stdout.trim());
    });
  });
}

function isValidYouTubeUrl(url) {
  return /^https?:\/\/(www\.)?(youtube\.com\/(watch\?v=|shorts\/|embed\/)|youtu\.be\/)[a-zA-Z0-9_-]{11}/.test(url);
}

// Auto-delete downloaded files after 5 minutes
function scheduleCleanup(filePath) {
  setTimeout(() => {
    fs.unlink(filePath, () => {});
  }, 5 * 60 * 1000);
}

// ── Routes ───────────────────────────────────────────────

// GET /api/info?url=...
app.get("/api/info", async (req, res) => {
  try {
    const { url } = req.query;
    if (!url || !isValidYouTubeUrl(url)) {
      return res.status(400).json({ error: "Invalid YouTube URL" });
    }

    const raw = await ytdlp(
      "--dump-json",
      "--no-playlist",
      "--no-warnings",
      url
    );
    const data = JSON.parse(raw);

    // Build format list
    const formats = [];
    const seen = new Set();

    for (const f of data.formats || []) {
      if (!f.format_id) continue;

      // Video+audio combined formats
      if (f.vcodec !== "none" && f.acodec !== "none" && f.ext === "mp4") {
        const label = `${f.height || "?"}p MP4`;
        const key = `mp4-${f.height}`;
        if (!seen.has(key) && f.height) {
          seen.add(key);
          formats.push({
            id: f.format_id,
            label,
            quality: `${f.height}p`,
            type: "video",
            filesize: f.filesize ? `${Math.round(f.filesize / 1048576)} MB` : "unknown",
            extension: "mp4",
          });
        }
      }
    }

    // Add best-quality merged options via yt-dlp format selection
    const presets = [
      { id: "bv*[height<=1080]+ba/b[height<=1080]", label: "1080p MP4 (best)", quality: "1080p", type: "video", filesize: "varies", extension: "mp4" },
      { id: "bv*[height<=720]+ba/b[height<=720]",  label: "720p MP4",         quality: "720p",  type: "video", filesize: "varies", extension: "mp4" },
      { id: "bv*[height<=480]+ba/b[height<=480]",  label: "480p MP4",         quality: "480p",  type: "video", filesize: "varies", extension: "mp4" },
      { id: "ba",                                    label: "MP3 (best audio)", quality: "best",  type: "audio", filesize: "varies", extension: "mp3" },
    ];

    res.json({
      id: data.id,
      title: data.title,
      thumbnail: data.thumbnail,
      duration: data.duration_string || "unknown",
      channel: data.channel || data.uploader || "unknown",
      views: data.view_count ? data.view_count.toLocaleString() : "unknown",
      formats: presets,
    });
  } catch (err) {
    console.error("Info error:", err.message);
    res.status(500).json({ error: err.message || "Failed to fetch video info" });
  }
});

// POST /api/download  { url, formatId }
app.post("/api/download", async (req, res) => {
  try {
    const { url, formatId } = req.body;
    if (!url || !isValidYouTubeUrl(url)) {
      return res.status(400).json({ error: "Invalid YouTube URL" });
    }
    if (!formatId) {
      return res.status(400).json({ error: "Format ID required" });
    }

    const jobId = uuidv4();
    const outTemplate = path.join(TMP, `${jobId}.%(ext)s`);

    jobs.set(jobId, { status: "processing", progress: 0, filePath: null, error: null });

    // Build yt-dlp args
    const args = [
      "-f", formatId,
      "--merge-output-format", "mp4",
      "--no-playlist",
      "--no-warnings",
      "-o", outTemplate,
      "--newline",  // progress on new lines
    ];

    // If audio-only, extract to mp3
    if (formatId === "ba") {
      args.push("--extract-audio", "--audio-format", "mp3");
    }

    args.push(url);

    const proc = spawn("yt-dlp", args);
    let lastPercent = 0;

    proc.stdout.on("data", (chunk) => {
      const line = chunk.toString();
      const match = line.match(/(\d+\.?\d*)%/);
      if (match) {
        lastPercent = Math.min(100, Math.round(parseFloat(match[1])));
        jobs.set(jobId, { ...jobs.get(jobId), progress: lastPercent });
      }
    });

    proc.stderr.on("data", (chunk) => {
      console.error("yt-dlp stderr:", chunk.toString());
    });

    proc.on("close", (code) => {
      if (code !== 0) {
        jobs.set(jobId, { ...jobs.get(jobId), status: "failed", error: "Download failed" });
        return;
      }
      // Find the output file
      const files = fs.readdirSync(TMP).filter(f => f.startsWith(jobId));
      if (files.length === 0) {
        jobs.set(jobId, { ...jobs.get(jobId), status: "failed", error: "Output file not found" });
        return;
      }
      const filePath = path.join(TMP, files[0]);
      jobs.set(jobId, { status: "completed", progress: 100, filePath, error: null });
      scheduleCleanup(filePath);
    });

    res.json({ jobId });
  } catch (err) {
    console.error("Download error:", err.message);
    res.status(500).json({ error: err.message || "Download failed" });
  }
});

// GET /api/jobs/:id
app.get("/api/jobs/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job not found" });
  res.json({ status: job.status, progress: job.progress, error: job.error, ready: job.status === "completed" });
});

// GET /api/jobs/:id/file
app.get("/api/jobs/:id/file", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== "completed" || !job.filePath) {
    return res.status(404).json({ error: "File not ready" });
  }
  const ext = path.extname(job.filePath);
  res.download(job.filePath, `download${ext}`);
});

// Health check
app.get("/api/health", (_, res) => res.json({ status: "ok" }));

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`YTGrab backend running on :${PORT}`));
