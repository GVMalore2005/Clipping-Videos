import express from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import multer from 'multer';
import JSZip from 'jszip';
import { Client, Ytdl } from '@distube/ytdl-core';
import { YoutubeTranscript } from 'youtube-transcript';
import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';

const ytdlClient = new Ytdl({
  timeoutMs: 12000,
  clients: [Client.VisionOS, Client.Tv, Client.WebEmbedded, Client.Mweb],
});

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const UPLOAD_DIR = path.join(os.tmpdir(), 'cutline-uploads');
const SESSIONS_DIR = path.join(UPLOAD_DIR, '_sessions');
const CHUNK_SIZE_BYTES = 4 * 1024 * 1024;
const MAX_VIDEO_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(SESSIONS_DIR, { recursive: true });

// Periodic cleanup of temporary media files older than 4 hours
setInterval(() => {
  try {
    const now = Date.now();
    for (const dir of [UPLOAD_DIR, SESSIONS_DIR]) {
      for (const file of fs.readdirSync(dir)) {
        if (file === '_sessions') continue;
        const fullPath = path.join(dir, file);
        const stat = fs.statSync(fullPath);
        if (stat.isFile() && now - stat.mtimeMs > 4 * 60 * 60 * 1000) {
          fs.rmSync(fullPath, { force: true });
        }
      }
    }
  } catch {
    // Non-fatal cleanup error
  }
}, 20 * 60 * 1000).unref();

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: MAX_VIDEO_BYTES },
});

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in environment.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function withRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isRetryable =
        msg.includes('429') ||
        msg.includes('503') ||
        msg.includes('RESOURCE_EXHAUSTED') ||
        msg.includes('UNAVAILABLE') ||
        msg.includes('ECONNRESET');
      if (!isRetryable || attempt === maxRetries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 800 * Math.pow(2, attempt)));
    }
  }
  throw lastError;
}

function extractVideoId(input: string): string | null {
  const trimmed = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) {
    return trimmed;
  }
  try {
    const url = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
    const host = url.hostname.replace(/^www\./, '');
    if (host === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{6,32}$/.test(id) ? id : null;
    }
    if (host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com')) {
      const vParam = url.searchParams.get('v');
      if (vParam && /^[a-zA-Z0-9_-]{6,32}$/.test(vParam)) return vParam;
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length >= 2 && ['shorts', 'embed', 'live', 'v'].includes(parts[0])) {
        const id = parts[1];
        return /^[a-zA-Z0-9_-]{6,32}$/.test(id) ? id : null;
      }
    }
  } catch {
    const match = trimmed.match(/(?:v=|\/shorts\/|\/embed\/|\/live\/|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
    if (match) return match[1];
  }
  return null;
}

function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)));
}

interface TranscriptLine {
  offsetSec: number;
  durationSec: number;
  text: string;
}

async function fetchYoutubeContext(videoId: string): Promise<{
  title: string;
  channelName: string;
  thumbnailUrl: string;
  durationSeconds: number;
  transcript: TranscriptLine[];
  selfHealNotes: string[];
}> {
  const selfHealNotes: string[] = [];
  let title = `YouTube Video (${videoId})`;
  let channelName = 'YouTube Creator';
  let thumbnailUrl = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  let durationSeconds = 0;
  let transcript: TranscriptLine[] = [];

  // Run oEmbed, transcript, watch page, and ytdl info in parallel for speed & resilience
  const [oembedResult, transcriptResult, watchResult, ytdlInfoResult] = await Promise.allSettled([
    fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`, {
      signal: AbortSignal.timeout(5000),
    }).then((r) => (r.ok ? r.json() : null)),
    YoutubeTranscript.fetchTranscript(videoId),
    fetch(`https://www.youtube.com/watch?v=${videoId}&hl=en`, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(6000),
    }).then((r) => (r.ok ? r.text() : '')),
    ytdlClient.getInfo(videoId, { signal: AbortSignal.timeout(6000) }),
  ]);

  if (oembedResult.status === 'fulfilled' && oembedResult.value) {
    const data = oembedResult.value as {
      title?: string;
      author_name?: string;
      thumbnail_url?: string;
    };
    if (data.title) title = data.title.slice(0, 200);
    if (data.author_name) channelName = data.author_name.slice(0, 120);
    if (data.thumbnail_url) thumbnailUrl = data.thumbnail_url;
  }

  if (ytdlInfoResult.status === 'fulfilled' && ytdlInfoResult.value?.videoDetails) {
    const vd = ytdlInfoResult.value.videoDetails;
    if (vd.title && title.startsWith('YouTube Video')) title = vd.title.slice(0, 200);
    if (vd.author?.name && channelName === 'YouTube Creator') {
      channelName = vd.author.name.slice(0, 120);
    }
    const len = Number(vd.lengthSeconds);
    if (Number.isFinite(len) && len > 0) {
      durationSeconds = Math.max(durationSeconds, len);
    }
  }

  if (transcriptResult.status === 'fulfilled' && Array.isArray(transcriptResult.value) && transcriptResult.value.length > 0) {
    transcript = transcriptResult.value
      .map((item) => ({
        offsetSec: Number((item.offset / 1000).toFixed(2)),
        durationSec: Number((item.duration / 1000).toFixed(2)),
        text: decodeHtmlEntities(String(item.text || '')).replace(/\s+/g, ' ').trim(),
      }))
      .filter((l) => l.text.length > 0);
    if (transcript.length > 0) {
      const last = transcript[transcript.length - 1];
      durationSeconds = Math.max(durationSeconds, Math.ceil(last.offsetSec + last.durationSec));
    }
  } else {
    selfHealNotes.push('Primary transcript endpoint unavailable; attempting caption track recovery.');
  }

  if (watchResult.status === 'fulfilled' && watchResult.value) {
    const html = watchResult.value;
    const lenMatch = html.match(/"lengthSeconds":"(\d+)"/);
    if (lenMatch) {
      durationSeconds = Math.max(durationSeconds, Number(lenMatch[1]));
    }
    if (title.startsWith('YouTube Video')) {
      const titleMatch = html.match(/<title>(.*?)<\/title>/);
      if (titleMatch) {
        title = decodeHtmlEntities(titleMatch[1].replace(/\s*-\s*YouTube$/, '')).slice(0, 200);
      }
    }

    if (transcript.length === 0) {
      const tracksMatch = html.match(/"captionTracks":(\[.*?\])/);
      if (tracksMatch) {
        try {
          const tracks = JSON.parse(tracksMatch[1]) as Array<{
            baseUrl: string;
            languageCode: string;
            kind?: string;
          }>;
          const preferred =
            tracks.find((t) => t.languageCode?.startsWith('en') && t.kind !== 'asr') ||
            tracks.find((t) => t.languageCode?.startsWith('en')) ||
            tracks[0];
          if (preferred?.baseUrl) {
            const capRes = await fetch(preferred.baseUrl, { signal: AbortSignal.timeout(5000) });
            if (capRes.ok) {
              const xml = await capRes.text();
              const textRegex = /<text start="([\d.]+)" dur="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g;
              let m: RegExpExecArray | null;
              const parsed: TranscriptLine[] = [];
              while ((m = textRegex.exec(xml)) !== null) {
                const text = decodeHtmlEntities(m[3].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
                if (text) {
                  parsed.push({
                    offsetSec: Number(m[1]),
                    durationSec: Number(m[2]),
                    text,
                  });
                }
              }
              if (parsed.length > 0) {
                transcript = parsed;
                selfHealNotes.push('Recovered timed captions directly from video caption tracks.');
              }
            }
          }
        } catch {
          // Fall through to Gemini grounding
        }
      }
    }
  }

  return {
    title,
    channelName,
    thumbnailUrl,
    durationSeconds,
    transcript,
    selfHealNotes,
  };
}

interface RawGeminiClip {
  title: string;
  hookLine: string;
  uploadRecommendation: 'upload_now' | 'strong_short' | 'optional_cut';
  uploadReason: string;
  startSeconds: number;
  endSeconds: number;
  captions: Array<{ startOffset: number; endOffset: number; text: string }>;
}

function sanitizeClips(
  rawClips: RawGeminiClip[],
  maxDuration: number
): RawGeminiClip[] {
  const safeMax = maxDuration > 15 ? maxDuration : 600;
  return rawClips
    .slice(0, 6)
    .map((clip, idx) => {
      let start = Math.max(0, Math.round(Number(clip.startSeconds) || idx * 30));
      let end = Math.round(Number(clip.endSeconds) || start + 35);
      if (start >= safeMax - 10) {
        start = Math.max(0, safeMax - 35);
      }
      if (end <= start + 10) {
        end = Math.min(safeMax, start + 30);
      }
      if (end - start > 59) {
        end = start + 58;
      }
      if (end > safeMax) {
        end = safeMax;
        if (end - start < 10) {
          start = Math.max(0, end - 30);
        }
      }
      const clipLen = Math.max(10, end - start);

      const cleanCaptions = (Array.isArray(clip.captions) ? clip.captions : [])
        .map((c) => {
          const s = Math.max(0, Math.min(clipLen - 0.5, Number(c.startOffset) || 0));
          const e = Math.max(s + 0.4, Math.min(clipLen, Number(c.endOffset) || s + 2));
          return {
            startOffset: Number(s.toFixed(2)),
            endOffset: Number(e.toFixed(2)),
            text: String(c.text || '').trim().slice(0, 200),
          };
        })
        .filter((c) => c.text.length > 0)
        .sort((a, b) => a.startOffset - b.startOffset)
        .slice(0, 120);

      if (cleanCaptions.length === 0) {
        cleanCaptions.push({
          startOffset: 0,
          endOffset: Math.min(4, clipLen),
          text: String(clip.hookLine || clip.title || 'Watch till the end').slice(0, 200),
        });
      }

      const validRec = ['upload_now', 'strong_short', 'optional_cut'].includes(
        clip.uploadRecommendation
      )
        ? clip.uploadRecommendation
        : idx === 0
        ? 'upload_now'
        : 'strong_short';

      return {
        title: String(clip.title || `Clip ${idx + 1}`).trim().slice(0, 160),
        hookLine: String(clip.hookLine || clip.title || 'Key moment').trim().slice(0, 240),
        uploadRecommendation: validRec,
        uploadReason: String(
          clip.uploadReason ||
            'Strong opening hook and self-contained takeaway suited for mobile vertical Shorts.'
        )
          .trim()
          .slice(0, 600),
        startSeconds: start,
        endSeconds: end,
        captions: cleanCaptions,
      };
    })
    .sort((a, b) => {
      const rank = { upload_now: 0, strong_short: 1, optional_cut: 2 };
      return rank[a.uploadRecommendation] - rank[b.uploadRecommendation];
    });
}

const CLIPS_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    estimatedDurationSeconds: {
      type: Type.NUMBER,
      description: 'Total video duration in seconds if known or estimated.',
    },
    clips: {
      type: Type.ARRAY,
      description: '4 to 5 most engaging vertical YouTube Shorts segments extracted from the video.',
      items: {
        type: Type.OBJECT,
        properties: {
          title: {
            type: Type.STRING,
            description: 'Short, curiosity-driven Shorts title under 80 characters.',
          },
          hookLine: {
            type: Type.STRING,
            description: 'The exact spoken or visual opening hook in the first 3 seconds.',
          },
          uploadRecommendation: {
            type: Type.STRING,
            description: 'Must be one of: upload_now, strong_short, optional_cut.',
          },
          uploadReason: {
            type: Type.STRING,
            description: 'Specific editorial guidance explaining why this clip should or should not be uploaded.',
          },
          startSeconds: {
            type: Type.NUMBER,
            description: 'Exact start timestamp in seconds within the source video.',
          },
          endSeconds: {
            type: Type.NUMBER,
            description: 'Exact end timestamp in seconds (15 to 58 seconds after startSeconds).',
          },
          captions: {
            type: Type.ARRAY,
            description: 'Tightly paced mobile vertical caption cues (3 to 6 words each) covering the segment.',
            items: {
              type: Type.OBJECT,
              properties: {
                startOffset: {
                  type: Type.NUMBER,
                  description: 'Seconds from start of this clip (starts at 0).',
                },
                endOffset: {
                  type: Type.NUMBER,
                  description: 'Seconds from start of this clip when caption disappears.',
                },
                text: {
                  type: Type.STRING,
                  description: 'Short, punchy caption phrase for mobile vertical viewing.',
                },
              },
              required: ['startOffset', 'endOffset', 'text'],
            },
          },
        },
        required: [
          'title',
          'hookLine',
          'uploadRecommendation',
          'uploadReason',
          'startSeconds',
          'endSeconds',
          'captions',
        ],
      },
    },
  },
  required: ['clips'],
};

const app = express();
app.use(express.json({ limit: '2mb' }));

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

// Analyze YouTube URL & extract engaging vertical Shorts with Gemini
app.post('/api/analyze-youtube', async (req, res) => {
  try {
    const { youtubeUrl, manualTranscript } = req.body as {
      youtubeUrl?: string;
      manualTranscript?: string;
    };

    if (!youtubeUrl || typeof youtubeUrl !== 'string') {
      return res.status(400).json({ error: 'Please paste a valid YouTube URL.' });
    }

    const videoId = extractVideoId(youtubeUrl);
    if (!videoId) {
      return res.status(400).json({
        error: 'Could not recognize a valid YouTube video ID from that link.',
      });
    }

    const normalizedUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const ytContext = await fetchYoutubeContext(videoId);

    let transcriptSource: 'youtube_captions' | 'gemini_grounding' | 'manual_transcript' =
      'youtube_captions';
    let formattedTranscript = '';

    if (manualTranscript && manualTranscript.trim().length > 20) {
      transcriptSource = 'manual_transcript';
      formattedTranscript = manualTranscript.trim().slice(0, 32000);
      ytContext.selfHealNotes.push('Using creator-supplied transcript for exact segment timing.');
    } else if (ytContext.transcript.length > 0) {
      // Compress transcript cleanly into timestamped chunks up to 32k chars
      const lines = ytContext.transcript.map(
        (l) => `[${formatTime(l.offsetSec)} | ${l.offsetSec}s] ${l.text}`
      );
      formattedTranscript = lines.join('\n').slice(0, 32000);
    } else {
      transcriptSource = 'gemini_grounding';
      ytContext.selfHealNotes.push(
        'No public captions exposed; using Gemini Search & URL context to locate key segments.'
      );
    }

    const ai = getAiClient();
    let groundedNotes = '';

    if (transcriptSource === 'gemini_grounding') {
      try {
        const groundingResp = await withRetry(() =>
          ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: `Analyze this YouTube video URL: ${normalizedUrl}
Title: "${ytContext.title}"
Channel: "${ytContext.channelName}"
Known Duration Seconds: ${ytContext.durationSeconds || 'unknown'}

Summarize the main topics, key moments, timestamps/chapters if available, spoken hooks, and approximate duration of this video.`,
            config: {
              tools: [{ googleSearch: {} }, { urlContext: {} }],
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            },
          })
        );
        groundedNotes = groundingResp.text || '';
      } catch {
        ytContext.selfHealNotes.push('URL grounding returned partial metadata; generating structured segment plan.');
      }
    }

    const promptText = `You are a senior YouTube Shorts editor and retention strategist.
Analyze the following YouTube video and extract 4 to 5 of the MOST ENGAGING standalone vertical Shorts segments (each between 18 and 55 seconds long).
Tell the creator clearly WHICH clips to upload first using uploadRecommendation ("upload_now" for the top 1-2 viral hooks, "strong_short" for high-retention backups, "optional_cut" for secondary ideas) and uploadReason.
Generate mobile-vertical-friendly caption cues (3 to 6 words per cue, cleanly timed from startOffset=0 up to the segment length) that match the spoken beats.

Video URL: ${normalizedUrl}
Title: "${ytContext.title}"
Channel: "${ytContext.channelName}"
Known Duration (seconds): ${ytContext.durationSeconds || 'Estimate realistically (e.g. 180-600s)'}
Source Mode: ${transcriptSource}

${
  formattedTranscript
    ? `Timestamped Transcript:\n${formattedTranscript}`
    : `Grounded Video Context:\n${groundedNotes || `Video titled "${ytContext.title}" by ${ytContext.channelName}.`}`
}

Rules:
1. Every segment must have startSeconds >= 0 and endSeconds > startSeconds + 15, with segment duration <= 58 seconds.
2. If Known Duration > 0, keep all startSeconds and endSeconds strictly <= ${ytContext.durationSeconds || 600}.
3. Make captions crisp, natural, and formatted for 9:16 mobile vertical viewing (no hashtags or watermarks inside captions).`;

    const structuredResp = await withRetry(() =>
      ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: promptText,
        config: {
          systemInstruction:
            'You extract high-retention YouTube Shorts segments with accurate timestamps, honest upload recommendations, and tightly synced mobile captions.',
          responseMimeType: 'application/json',
          responseSchema: CLIPS_RESPONSE_SCHEMA,
          thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
        },
      })
    );

    const parsed = JSON.parse(structuredResp.text || '{}') as {
      estimatedDurationSeconds?: number;
      clips?: RawGeminiClip[];
    };

    const resolvedDuration =
      ytContext.durationSeconds > 0
        ? ytContext.durationSeconds
        : Math.max(15, Math.round(Number(parsed.estimatedDurationSeconds) || 240));

    const clips = sanitizeClips(parsed.clips || [], resolvedDuration).map((c) => ({
      title: c.title,
      hookLine: c.hookLine,
      uploadRecommendation: c.uploadRecommendation,
      uploadReason: c.uploadReason,
      startSeconds: c.startSeconds,
      endSeconds: c.endSeconds,
      captions: c.captions,
      captionStyle: 'clean' as const,
      cropMode: 'center' as const,
      isSavedForUpload: c.uploadRecommendation === 'upload_now',
      isUploaded: false,
    }));

    if (clips.length === 0) {
      return res.status(502).json({
        error: 'Could not extract segments from this video. Try pasting a transcript or another YouTube link.',
      });
    }

    res.json({
      project: {
        youtubeUrl: normalizedUrl,
        videoId,
        title: ytContext.title,
        channelName: ytContext.channelName,
        thumbnailUrl: ytContext.thumbnailUrl,
        durationSeconds: resolvedDuration,
        transcriptSource,
        status: 'ready',
        clipCount: clips.length,
      },
      clips,
      transcriptPreview: formattedTranscript
        ? formattedTranscript.slice(0, 1200)
        : groundedNotes.slice(0, 1200),
      selfHealNotes: ytContext.selfHealNotes,
    });
  } catch (err) {
    console.error('Error in /api/analyze-youtube:', err);
    const message = err instanceof Error ? err.message : 'Failed to analyze YouTube URL.';
    res.status(500).json({ error: message });
  }
});

function probeVideoDuration(filePath: string): Promise<number> {
  return new Promise((resolve) => {
    const proc = spawn('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      filePath,
    ]);
    let out = '';
    proc.stdout.on('data', (chunk) => {
      out += chunk.toString();
    });
    proc.on('close', () => {
      const parsed = Math.round(Number(out.trim()));
      resolve(Number.isFinite(parsed) && parsed > 0 ? parsed : 60);
    });
    proc.on('error', () => resolve(60));
  });
}

interface UploadSessionMeta {
  uploadId: string;
  sourceFileId: string;
  originalName: string;
  totalSize: number;
  mimeType: string;
  createdAt: number;
}

function getSessionPath(uploadId: string): string | null {
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(uploadId)) return null;
  return path.join(SESSIONS_DIR, `${uploadId}.json`);
}

function readUploadSession(uploadId: string): UploadSessionMeta | null {
  const sessionPath = getSessionPath(uploadId);
  if (!sessionPath || !fs.existsSync(sessionPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(sessionPath, 'utf8')) as UploadSessionMeta;
  } catch {
    return null;
  }
}

async function analyzeLocalVideoFile(
  inputPath: string,
  sourceFileId: string,
  originalName: string,
  folderLabel: string
) {
  const tempFiles: string[] = [];
  try {
    const selfHealNotes: string[] = [];
    const durationSeconds = await probeVideoDuration(inputPath);

    // Extract compact mono MP3 audio track (32k speech quality fits ~2h inside 28 MB)
    const audioPath = path.join(UPLOAD_DIR, `audio-${sourceFileId}-${Date.now()}.mp3`);
    tempFiles.push(audioPath);

    let transcriptText = '';
    try {
      await runFfmpeg([
        '-y',
        '-i',
        inputPath,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-b:a',
        '32k',
        '-t',
        '10800',
        audioPath,
      ]);

      if (fs.existsSync(audioPath) && fs.statSync(audioPath).size > 512) {
        const audioStat = fs.statSync(audioPath);
        const ai = getAiClient();
        const promptInstruction = `Transcribe the spoken dialogue accurately with approximate [MM:SS] timestamps so segments can be clipped into vertical Shorts. Total duration is ${durationSeconds} seconds.`;

        if (audioStat.size <= 12 * 1024 * 1024) {
          const base64Audio = fs.readFileSync(audioPath).toString('base64');
          const transcribeResp = await withRetry(() =>
            ai.models.generateContent({
              model: 'gemini-3.5-transcribe',
              contents: {
                parts: [
                  {
                    inlineData: {
                      mimeType: 'audio/mp3',
                      data: base64Audio,
                    },
                  },
                  { text: promptInstruction },
                ],
              },
            })
          );
          transcriptText = (transcribeResp.text || '').trim();
        } else {
          // Use Gemini Files API for long multi-hour videos
          let uploadedFileName: string | undefined;
          try {
            const uploaded = await ai.files.upload({
              file: audioPath,
              config: { mimeType: 'audio/mp3' },
            });
            uploadedFileName = uploaded.name;

            let fileMeta = uploaded;
            let checks = 0;
            while (fileMeta.state === 'PROCESSING' && checks < 25 && uploadedFileName) {
              await new Promise((r) => setTimeout(r, 1500));
              fileMeta = await ai.files.get({ name: uploadedFileName });
              checks++;
            }

            if (fileMeta.uri) {
              const transcribeResp = await withRetry(() =>
                ai.models.generateContent({
                  model: 'gemini-3.5-transcribe',
                  contents: {
                    parts: [
                      {
                        fileData: {
                          fileUri: fileMeta.uri!,
                          mimeType: fileMeta.mimeType || 'audio/mp3',
                        },
                      },
                      { text: promptInstruction },
                    ],
                  },
                })
              );
              transcriptText = (transcribeResp.text || '').trim();
              selfHealNotes.push('Processed extended audio track via Gemini Files API.');
            }
          } finally {
            if (uploadedFileName) {
              await ai.files.delete({ name: uploadedFileName }).catch(() => {});
            }
          }
        }
      }
    } catch {
      selfHealNotes.push('Video has no audio track or audio extraction skipped; generating pacing cuts.');
    }

    const ai = getAiClient();
    const cleanTitle = originalName.replace(/\.[^/.]+$/, '').slice(0, 180) || 'Uploaded Video';

    const promptText = `You are a senior vertical Shorts editor.
Analyze this uploaded creator video and extract ${durationSeconds <= 45 ? '1 to 3' : '4 to 5'} of the MOST ENGAGING standalone 9:16 vertical Shorts segments (12 to 58 seconds each).
Tell the creator clearly WHICH clips to upload first using uploadRecommendation ("upload_now", "strong_short", or "optional_cut") and uploadReason.
Generate crisp, mobile-vertical-friendly caption cues (3 to 6 words per cue, timed from startOffset=0 up to segment length).

Filename: "${cleanTitle}"
Folder / Source: "${folderLabel}"
Exact Video Duration (seconds): ${durationSeconds}

${
  transcriptText
    ? `Audio Transcript:\n${transcriptText.slice(0, 32000)}`
    : `No spoken dialogue detected. Suggest clean visual highlight cuts distributed across 0s to ${durationSeconds}s with engaging mobile title-card captions.`
}

Rules:
1. Keep all startSeconds >= 0 and endSeconds <= ${durationSeconds}.
2. Every segment must have endSeconds > startSeconds + 8 (unless total video is shorter, then use full clip) and <= 58 seconds duration.
3. Never include watermarks or hashtags inside the caption cues.`;

    const structuredResp = await withRetry(() =>
      ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: promptText,
        config: {
          systemInstruction:
            'You extract high-retention vertical Shorts segments from creator video files with accurate timestamps, honest upload recommendations, and synced mobile captions.',
          responseMimeType: 'application/json',
          responseSchema: CLIPS_RESPONSE_SCHEMA,
          thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
        },
      })
    );

    const parsed = JSON.parse(structuredResp.text || '{}') as {
      clips?: RawGeminiClip[];
    };

    const clips = sanitizeClips(parsed.clips || [], durationSeconds).map((c) => ({
      title: c.title,
      hookLine: c.hookLine,
      uploadRecommendation: c.uploadRecommendation,
      uploadReason: c.uploadReason,
      startSeconds: c.startSeconds,
      endSeconds: c.endSeconds,
      captions: c.captions,
      captionStyle: 'clean' as const,
      cropMode: 'center' as const,
      isSavedForUpload: c.uploadRecommendation === 'upload_now',
      isUploaded: false,
    }));

    const localVideoId = `local_${Date.now().toString(36)}_${sourceFileId.slice(0, 8)}`.replace(
      /[^a-zA-Z0-9_-]/g,
      ''
    );

    return {
      project: {
        youtubeUrl: `local://files/${encodeURIComponent(originalName).slice(0, 360)}`,
        videoId: localVideoId.slice(0, 32),
        title: cleanTitle,
        channelName: folderLabel,
        thumbnailUrl: '',
        durationSeconds,
        transcriptSource: 'local_audio' as const,
        status: 'ready' as const,
        clipCount: clips.length,
      },
      clips,
      transcriptPreview: transcriptText.slice(0, 1200),
      selfHealNotes,
      sourceFileId,
      originalName,
    };
  } finally {
    for (const f of tempFiles) {
      fs.rmSync(f, { force: true });
    }
  }
}

// Resumable 4 MB chunked upload endpoints (prevents 413 Payload Too Large on big videos)
app.post('/api/upload/init', (req, res) => {
  const { originalName, totalSize, mimeType } = req.body as {
    originalName?: string;
    totalSize?: number;
    mimeType?: string;
  };
  const safeSize = Number(totalSize) || 0;
  if (safeSize <= 0 || safeSize > MAX_VIDEO_BYTES) {
    return res.status(400).json({
      error: `Video size must be between 1 byte and ${Math.round(MAX_VIDEO_BYTES / (1024 * 1024 * 1024))} GB.`,
    });
  }

  const rand = Math.random().toString(36).slice(2, 10);
  const uploadId = `up_${Date.now().toString(36)}_${rand}`;
  const sourceFileId = `src_${Date.now().toString(36)}_${rand}`;
  const targetPath = path.join(UPLOAD_DIR, sourceFileId);
  fs.writeFileSync(targetPath, Buffer.alloc(0));

  const session: UploadSessionMeta = {
    uploadId,
    sourceFileId,
    originalName: String(originalName || 'Uploaded Video.mp4').slice(0, 240),
    totalSize: safeSize,
    mimeType: String(mimeType || 'video/mp4').slice(0, 80),
    createdAt: Date.now(),
  };

  const sessionPath = getSessionPath(uploadId)!;
  fs.writeFileSync(sessionPath, JSON.stringify(session), 'utf8');

  res.json({
    uploadId,
    sourceFileId,
    chunkSize: CHUNK_SIZE_BYTES,
  });
});

app.post(
  '/api/upload/chunk',
  express.raw({ type: 'application/octet-stream', limit: '8mb' }),
  async (req, res) => {
    try {
      const uploadId = String(req.headers['x-upload-id'] || '');
      const chunkIndex = Number(req.headers['x-chunk-index'] || 0);
      const offset = Number(req.headers['x-chunk-offset'] || 0);
      const session = readUploadSession(uploadId);
      if (!session) {
        return res.status(404).json({ error: 'Upload session not found or expired.' });
      }
      if (!Buffer.isBuffer(req.body)) {
        return res.status(400).json({ error: 'Invalid binary chunk payload.' });
      }
      if (!Number.isFinite(offset) || offset < 0 || offset > MAX_VIDEO_BYTES) {
        return res.status(400).json({ error: 'Invalid chunk byte offset.' });
      }

      const targetPath = path.join(UPLOAD_DIR, session.sourceFileId);
      const fh = await fs.promises.open(targetPath, 'r+');
      try {
        await fh.write(req.body, 0, req.body.length, offset);
      } finally {
        await fh.close();
      }

      res.json({
        ok: true,
        chunkIndex,
        receivedBytes: offset + req.body.length,
      });
    } catch (err) {
      console.error('Error in /api/upload/chunk:', err);
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to store uploaded chunk.',
      });
    }
  }
);

app.post('/api/upload/complete-source', (req, res) => {
  const { uploadId } = req.body as { uploadId?: string };
  const session = uploadId ? readUploadSession(uploadId) : null;
  if (!session) {
    return res.status(404).json({ error: 'Upload session not found or expired.' });
  }
  const targetPath = path.join(UPLOAD_DIR, session.sourceFileId);
  if (!fs.existsSync(targetPath)) {
    return res.status(404).json({ error: 'Uploaded video file missing on server.' });
  }
  const sessionPath = getSessionPath(session.uploadId);
  if (sessionPath) fs.rmSync(sessionPath, { force: true });

  const stat = fs.statSync(targetPath);
  res.json({
    sourceFileId: session.sourceFileId,
    originalName: session.originalName,
    sizeBytes: stat.size,
  });
});

app.post('/api/upload/complete-analyze', async (req, res) => {
  try {
    const { uploadId, folderName } = req.body as {
      uploadId?: string;
      folderName?: string;
    };
    const session = uploadId ? readUploadSession(uploadId) : null;
    if (!session) {
      return res.status(404).json({ error: 'Upload session not found or expired.' });
    }
    const inputPath = path.join(UPLOAD_DIR, session.sourceFileId);
    if (!fs.existsSync(inputPath)) {
      return res.status(404).json({ error: 'Uploaded video file missing on server.' });
    }

    const sessionPath = getSessionPath(session.uploadId);
    if (sessionPath) fs.rmSync(sessionPath, { force: true });

    const folderLabel =
      typeof folderName === 'string' && folderName.trim()
        ? folderName.trim().slice(0, 80)
        : 'Local Upload';

    const result = await analyzeLocalVideoFile(
      inputPath,
      session.sourceFileId,
      session.originalName,
      folderLabel
    );
    res.json(result);
  } catch (err) {
    console.error('Error in /api/upload/complete-analyze:', err);
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to analyze uploaded video.',
    });
  }
});

app.get('/api/source-exists/:sourceFileId', (req, res) => {
  const { sourceFileId } = req.params;
  if (!/^[a-zA-Z0-9_-]+$/.test(sourceFileId)) {
    return res.json({ exists: false });
  }
  const candidate = path.join(UPLOAD_DIR, sourceFileId);
  const exists = fs.existsSync(candidate);
  if (exists) {
    const now = new Date();
    fs.utimes(candidate, now, now, () => {});
  }
  res.json({ exists });
});

// Upload optional local source video for guaranteed 1080x1920 FFmpeg MP4 rendering
app.post('/api/upload-source', upload.single('video'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No video file uploaded.' });
  }
  const safeId = path.basename(req.file.filename);
  res.json({
    sourceFileId: safeId,
    originalName: req.file.originalname,
    sizeBytes: req.file.size,
  });
});

// Direct single-request local video upload (small files; large files use /api/upload/*)
app.post('/api/analyze-local-video', upload.single('video'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Please select a video file to analyze.' });
    }
    const sourceFileId = path.basename(req.file.filename);
    const originalName = req.file.originalname || 'Uploaded Video.mp4';
    const folderLabel =
      typeof req.body?.folderName === 'string' && req.body.folderName.trim()
        ? req.body.folderName.trim().slice(0, 80)
        : 'Local Upload';

    const result = await analyzeLocalVideoFile(
      req.file.path,
      sourceFileId,
      originalName,
      folderLabel
    );
    res.json(result);
  } catch (err) {
    console.error('Error in /api/analyze-local-video:', err);
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to analyze local video file.',
    });
  }
});

// Download standalone Electron Desktop App launcher bundle (.zip)
app.get('/api/download-desktop-app', async (req, res) => {
  try {
    const zip = new JSZip();
    const desktopDir = path.resolve(__dirname, 'desktop');
    const hostOrigin =
      process.env.APP_URL ||
      `${req.headers['x-forwarded-proto'] || req.protocol}://${req.headers.host}`;

    const mainPath = path.join(desktopDir, 'main.cjs');
    const pkgPath = path.join(desktopDir, 'package.json');
    const readmePath = path.join(desktopDir, 'README.md');
    const iconPath = path.resolve(__dirname, 'public', 'icon.svg');

    const mainJs = fs.existsSync(mainPath)
      ? fs.readFileSync(mainPath, 'utf8').replace('__CUTLINE_APP_URL__', hostOrigin)
      : '';
    if (mainJs) zip.file('cutline-desktop/main.cjs', mainJs);
    if (fs.existsSync(pkgPath)) {
      zip.file('cutline-desktop/package.json', fs.readFileSync(pkgPath, 'utf8'));
    }
    if (fs.existsSync(readmePath)) {
      zip.file('cutline-desktop/README.md', fs.readFileSync(readmePath, 'utf8'));
    }
    if (fs.existsSync(iconPath)) {
      zip.file('cutline-desktop/icon.svg', fs.readFileSync(iconPath, 'utf8'));
    }

    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="Cutline-Desktop-App.zip"');
    res.send(buffer);
  } catch (err) {
    console.error('Error creating desktop app bundle:', err);
    res.status(500).json({ error: 'Failed to package desktop app.' });
  }
});

function formatAssTime(sec: number): string {
  const clamped = Math.max(0, sec);
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = Math.floor(clamped % 60);
  const cs = Math.floor((clamped % 1) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function buildAssSubtitles(
  captions: Array<{ startOffset: number; endOffset: number; text: string }>,
  style: 'clean' | 'bold' | 'minimal',
  playResX = 1080,
  playResY = 1920
): string {
  const fontSize = style === 'bold' ? 64 : style === 'minimal' ? 46 : 54;
  const boldFlag = style === 'minimal' ? 0 : -1;
  const backColour = style === 'clean' ? '&H80000000' : '&H00000000';
  const borderStyle = style === 'clean' ? 3 : 1;
  const outline = style === 'bold' ? 5 : style === 'clean' ? 8 : 2;
  const marginV = Math.round(playResY * 0.145);

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${playResX}
PlayResY: ${playResY}
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,DejaVu Sans,${fontSize},&H00FFFFFF,&H000000FF,&H00000000,${backColour},${boldFlag},0,0,0,100,100,0,0,${borderStyle},${outline},1,2,60,60,${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const events = captions
    .map((c) => {
      const start = formatAssTime(c.startOffset);
      const end = formatAssTime(Math.max(c.startOffset + 0.3, c.endOffset));
      const cleanText = c.text.replace(/\r?\n/g, ' ').replace(/[{}]/g, '');
      return `Dialogue: 0,${start},${end},Default,,0,0,0,,${cleanText}`;
    })
    .join('\n');

  return header + events + '\n';
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(-500)}`));
    });
    proc.on('error', reject);
  });
}

interface MediaProbeInfo {
  hasAudio: boolean;
  fps: number;
}

function probeMediaInfo(filePath: string, userAgent?: string): Promise<MediaProbeInfo> {
  return new Promise((resolve) => {
    const args = ['-v', 'error'];
    if (userAgent) {
      args.push('-user_agent', userAgent);
    }
    args.push(
      '-show_entries',
      'stream=codec_type,r_frame_rate,avg_frame_rate',
      '-of',
      'json',
      filePath
    );
    const proc = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    proc.stdout.on('data', (d) => {
      out += d.toString();
    });
    proc.on('close', () => {
      try {
        const parsed = JSON.parse(out) as {
          streams?: Array<{
            codec_type?: string;
            r_frame_rate?: string;
            avg_frame_rate?: string;
          }>;
        };
        const streams = parsed.streams || [];
        const hasAudio = streams.some((s) => s.codec_type === 'audio');
        const videoStream = streams.find((s) => s.codec_type === 'video');
        let fps = 30;
        const rateStr = videoStream?.avg_frame_rate && videoStream.avg_frame_rate !== '0/0'
          ? videoStream.avg_frame_rate
          : videoStream?.r_frame_rate;
        if (rateStr && rateStr.includes('/')) {
          const [num, den] = rateStr.split('/').map(Number);
          if (num > 0 && den > 0) {
            const val = num / den;
            if (Number.isFinite(val) && val >= 10 && val <= 120) {
              fps = val;
            }
          }
        }
        resolve({ hasAudio, fps });
      } catch {
        resolve({ hasAudio: false, fps: 30 });
      }
    });
    proc.on('error', () => resolve({ hasAudio: false, fps: 30 }));
  });
}

async function tryDownloadViaYtdl(
  videoId: string,
  destPath: string
): Promise<{ ok: boolean; reason?: string }> {
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('ytdl download timed out'));
      }, 14000);
      const stream = ytdlClient.download(videoId, {
        quality: 'highest',
        filter: { hasAudio: true, hasVideo: true },
      });
      const writeStream = fs.createWriteStream(destPath);
      stream.on('error', (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      });
      writeStream.on('error', (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      });
      writeStream.on('finish', () => {
        clearTimeout(timer);
        resolve();
      });
      stream.pipe(writeStream);
    });
    const ok = fs.existsSync(destPath) && fs.statSync(destPath).size > 16 * 1024;
    return { ok, reason: ok ? undefined : 'Empty ytdl video stream' };
  } catch (err) {
    fs.rmSync(destPath, { force: true });
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

interface InnerTubeStreamSource {
  ok: boolean;
  videoUrl?: string;
  audioUrl?: string;
  userAgent?: string;
  fps?: number;
  reason?: string;
}

async function resolveInnerTubeStream(
  videoId: string
): Promise<InnerTubeStreamSource> {
  let lastReason = 'InnerTube stream unavailable';
  try {
    const embedRes = await fetch(`https://www.youtube.com/embed/${videoId}`, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(5000),
    });
    const embedHtml = embedRes.ok ? await embedRes.text() : '';
    const apiKey = embedHtml.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1];
    const visitorData = embedHtml.match(/"VISITOR_DATA":"([^"]+)"/)?.[1];

    const clientConfigs = [
      {
        userAgent: 'com.google.android.apps.youtube.vr.oculus/1.62.27 (Linux; U; Android 12L)',
        context: {
          client: {
            clientName: 'ANDROID_VR',
            clientVersion: '1.62.27',
            deviceMake: 'Oculus',
            deviceModel: 'Quest 3',
            osName: 'Android',
            osVersion: '12L',
            androidSdkVersion: 32,
            hl: 'en',
            gl: 'US',
          },
        },
      },
      {
        userAgent: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
        context: {
          client: {
            clientName: 'IOS',
            clientVersion: '20.10.4',
            deviceMake: 'Apple',
            deviceModel: 'iPhone16,2',
            osName: 'iPhone',
            osVersion: '18.3.2.22D82',
            hl: 'en',
            gl: 'US',
          },
        },
      },
      {
        userAgent: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip',
        context: {
          client: {
            clientName: 'ANDROID',
            clientVersion: '20.10.38',
            androidSdkVersion: 34,
            hl: 'en',
            gl: 'US',
          },
        },
      },
    ];

    const endpoint = apiKey
      ? `https://www.youtube.com/youtubei/v1/player?key=${apiKey}&prettyPrint=false`
      : 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';

    for (const cfg of clientConfigs) {
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'User-Agent': cfg.userAgent,
          Origin: 'https://www.youtube.com',
        };
        if (visitorData) {
          headers['X-Goog-Visitor-Id'] = visitorData;
        }
        const playerRes = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            videoId,
            context: cfg.context,
            contentCheckOk: true,
            racyCheckOk: true,
          }),
          signal: AbortSignal.timeout(6000),
        });
        if (!playerRes.ok) continue;

        const payload = (await playerRes.json()) as {
          playabilityStatus?: {
            status?: string;
            reason?: string;
          };
          streamingData?: {
            hlsManifestUrl?: string;
            formats?: Array<{ url?: string; mimeType?: string; height?: number }>;
            adaptiveFormats?: Array<{
              url?: string;
              mimeType?: string;
              height?: number;
              audioQuality?: string;
              bitrate?: number;
            }>;
          };
        };

        if (payload.playabilityStatus?.status && payload.playabilityStatus.status !== 'OK') {
          lastReason = `${payload.playabilityStatus.status}${
            payload.playabilityStatus.reason ? `: ${payload.playabilityStatus.reason}` : ''
          }`;
        }

        // Prefer HD adaptive video + audio range-streamed directly via FFmpeg keyframe seek
        const adaptiveVideo = (payload.streamingData?.adaptiveFormats || [])
          .filter(
            (f) =>
              f.url &&
              f.mimeType?.includes('video/mp4') &&
              (f.height || 0) <= 1080
          )
          .sort((a, b) => (b.height || 0) - (a.height || 0))[0];

        const adaptiveAudio = (payload.streamingData?.adaptiveFormats || [])
          .filter((f) => f.url && f.mimeType?.includes('audio/mp4'))
          .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];

        if (adaptiveVideo?.url && adaptiveAudio?.url) {
          try {
            const [vHead, aHead] = await Promise.all([
              fetch(adaptiveVideo.url, {
                method: 'HEAD',
                headers: { 'User-Agent': cfg.userAgent },
                signal: AbortSignal.timeout(4000),
              }),
              fetch(adaptiveAudio.url, {
                method: 'HEAD',
                headers: { 'User-Agent': cfg.userAgent },
                signal: AbortSignal.timeout(4000),
              }),
            ]);
            if (vHead.ok && aHead.ok) {
              return {
                ok: true,
                videoUrl: adaptiveVideo.url,
                audioUrl: adaptiveAudio.url,
                userAgent: cfg.userAgent,
              };
            }
          } catch {
            // Try next format or client
          }
        }

        const mp4Formats = (payload.streamingData?.formats || [])
          .filter((f) => f.url && (!f.mimeType || f.mimeType.includes('mp4')))
          .sort((a, b) => (b.height || 0) - (a.height || 0));

        const chosenUrl = mp4Formats[0]?.url;
        if (chosenUrl) {
          try {
            const head = await fetch(chosenUrl, {
              method: 'HEAD',
              headers: { 'User-Agent': cfg.userAgent },
              signal: AbortSignal.timeout(4000),
            });
            if (head.ok) {
              return {
                ok: true,
                videoUrl: chosenUrl,
                userAgent: cfg.userAgent,
              };
            }
          } catch {
            // Try next format or client
          }
        }

        // Direct HLS manifest fallback when iOS client provides HLS stream
        if (payload.streamingData?.hlsManifestUrl) {
          return {
            ok: true,
            videoUrl: payload.streamingData.hlsManifestUrl,
            userAgent: cfg.userAgent,
          };
        }
      } catch {
        // Try next InnerTube client profile
      }
    }
  } catch (err) {
    lastReason = err instanceof Error ? err.message : String(err);
  }
  return { ok: false, reason: lastReason };
}

function readJpegDimensions(buf: Buffer): { width: number; height: number } {
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const marker = buf[i + 1];
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      const height = buf.readUInt16BE(i + 5);
      const width = buf.readUInt16BE(i + 7);
      return { width, height };
    }
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x00) {
      i += 2;
      continue;
    }
    const segLen = buf.readUInt16BE(i + 2);
    if (segLen < 2) break;
    i += 2 + segLen;
  }
  return { width: 0, height: 0 };
}

async function fetchYoutubeKeyframes(videoId: string, tempFiles: string[]): Promise<string[]> {
  const candidates = [
    'maxresdefault.jpg',
    'hq720.jpg',
    'maxres1.jpg',
    'maxres2.jpg',
    'maxres3.jpg',
    'sddefault.jpg',
    'sd1.jpg',
    'sd2.jpg',
    'sd3.jpg',
    'hq1.jpg',
    'hq2.jpg',
    'hq3.jpg',
    'hqdefault.jpg',
  ];
  const results = await Promise.allSettled(
    candidates.map(async (name, order) => {
      const res = await fetch(`https://i.ytimg.com/vi/${videoId}/${name}`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 3000) return null;
      const dims = readJpegDimensions(buf);
      // Skip YouTube's tiny 120x90 gray placeholder thumbnails
      if (dims.width > 0 && dims.width < 320) return null;
      return { name, order, buf, width: dims.width || 480 };
    })
  );

  type KeyframeCandidate = { name: string; order: number; buf: Buffer; width: number };
  const valid: KeyframeCandidate[] = [];
  for (const r of results) {
    if (r.status === 'fulfilled' && r.value) {
      valid.push(r.value);
    }
  }
  // Prefer crisp HD/SD frames first, preserving still order within tier
  valid.sort((a, b) => b.width - a.width || a.order - b.order);

  const savedPaths: string[] = [];
  const seenSizes = new Set<number>();

  for (const item of valid) {
    if (seenSizes.has(item.buf.length)) continue;
    seenSizes.add(item.buf.length);
    const framePath = path.join(
      UPLOAD_DIR,
      `ytframe-${videoId}-${savedPaths.length}-${Date.now()}.jpg`
    );
    fs.writeFileSync(framePath, item.buf);
    tempFiles.push(framePath);
    savedPaths.push(framePath);
    if (savedPaths.length >= 4) break;
  }

  return savedPaths;
}

async function renderVerticalClipFromKeyframes(
  framePaths: string[],
  outPath: string,
  duration: number,
  targetW: number,
  targetH: number,
  cropMode: 'center' | 'left' | 'right',
  frameFit: 'fit' | 'fill',
  assPath: string | null
): Promise<void> {
  const args: string[] = ['-y'];
  const frameCount = Math.max(1, framePaths.length);
  const fps = 30;
  const xfadeDur = frameCount > 1 ? 0.6 : 0;
  const segDur =
    frameCount > 1
      ? Number(((duration + (frameCount - 1) * xfadeDur) / frameCount).toFixed(3))
      : duration;
  const segFrames = Math.max(fps, Math.round(segDur * fps));

  for (const framePath of framePaths) {
    args.push('-i', framePath);
  }
  args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');

  // Strip baked-in 4:3 letterbox bars automatically (e.g. 640x480 or 480x360 YouTube stills -> pure 16:9)
  const stripBarsFilter =
    "crop=w=iw:h='if(lt(iw/ih,1.5),trunc(iw*9/16/2)*2,ih)':x=0:y='if(lt(iw/ih,1.5),(ih-trunc(iw*9/16/2)*2)/2,0)'";

  const filterParts: string[] = [];
  const fgHeight = Math.round((targetW * 9) / 16 / 2) * 2; // 608px crisp 16:9 strip on 1080w

  for (let idx = 0; idx < frameCount; idx++) {
    if (frameFit === 'fit') {
      const anchorZoomX =
        cropMode === 'left'
          ? '0'
          : cropMode === 'right'
          ? 'iw-(iw/zoom)'
          : 'iw/2-(iw/zoom/2)';
      filterParts.push(
        `[${idx}:v]${stripBarsFilter},split[rawbg${idx}][rawfg${idx}]`
      );
      filterParts.push(
        `[rawbg${idx}]scale=270:480:force_original_aspect_ratio=increase:flags=bilinear,crop=270:480:(iw-270)/2:(ih-480)/2,gblur=sigma=8,eq=brightness=-0.16,scale=${targetW}:${targetH}:flags=bilinear,setsar=1,loop=loop=-1:size=1:start=0,fps=${fps}[bg${idx}]`
      );
      filterParts.push(
        `[rawfg${idx}]scale=${targetW * 2}:-2:flags=lanczos,unsharp=3:3:0.35:3:3:0.0,zoompan=z='min(zoom+0.00028,1.05)':x='${anchorZoomX}':y='ih/2-(ih/zoom/2)':d=${segFrames}:s=${targetW}x${fgHeight}:fps=${fps},setsar=1[fg${idx}]`
      );
      filterParts.push(
        `[bg${idx}][fg${idx}]overlay=(W-w)/2:(H-h)/2:shortest=1,settb=AVTB,format=yuv420p,setsar=1[v${idx}]`
      );
    } else {
      const superW = targetW * 2;
      const superH = targetH * 2;
      const cropSuperX =
        cropMode === 'left'
          ? '0'
          : cropMode === 'right'
          ? `iw-${superW}`
          : `(iw-${superW})/2`;
      filterParts.push(
        `[${idx}:v]${stripBarsFilter},scale=${superW}:${superH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${superW}:${superH}:${cropSuperX}:(ih-${superH})/2,unsharp=3:3:0.35:3:3:0.0,zoompan=z='min(zoom+0.00028,1.05)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${segFrames}:s=${targetW}x${targetH}:fps=${fps},settb=AVTB,format=yuv420p,setsar=1[v${idx}]`
      );
    }
  }

  let currentLabel = '[v0]';
  if (frameCount > 1) {
    for (let i = 1; i < frameCount; i++) {
      const offset = Number((i * (segDur - xfadeDur)).toFixed(3));
      const nextLabel = i === frameCount - 1 ? '[vmix]' : `[vx${i}]`;
      filterParts.push(
        `${currentLabel}[v${i}]xfade=transition=fade:duration=${xfadeDur}:offset=${offset}${nextLabel}`
      );
      currentLabel = nextLabel;
    }
  }

  if (assPath) {
    const escapedAss = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');
    filterParts.push(`${currentLabel}ass='${escapedAss}'[vout]`);
  } else {
    filterParts.push(`${currentLabel}copy[vout]`);
  }

  const filterComplex = filterParts.join(';');
  args.push(
    '-filter_complex',
    filterComplex,
    '-map',
    '[vout]',
    '-map',
    `${frameCount}:a`,
    '-t',
    String(duration),
    '-r',
    String(fps),
    '-vsync',
    'cfr',
    '-g',
    String(fps * 2),
    '-bf',
    '2',
    '-c:v',
    'libx264',
    '-preset',
    'fast',
    '-profile:v',
    'high',
    '-level',
    '4.1',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    '19',
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-ar',
    '48000',
    '-shortest',
    '-movflags',
    '+faststart',
    outPath
  );

  await runFfmpeg(args);
}

// Render watermark-free vertical MP4 clip (supports local source, live-captured preview, direct YouTube stream, or opt-in reel fallback)
app.post('/api/render-clip', async (req, res) => {
  const tempFiles: string[] = [];
  try {
    const {
      videoId,
      sourceFileId,
      startSeconds,
      endSeconds,
      cropMode = 'center',
      aspectRatio = '9:16',
      frameFit = 'fit',
      burnCaptions = true,
      captionStyle = 'clean',
      captions = [],
      title = 'cutline-short',
      allowReelFallback = false,
    } = req.body as {
      videoId?: string;
      sourceFileId?: string;
      startSeconds: number;
      endSeconds: number;
      cropMode?: 'center' | 'left' | 'right';
      aspectRatio?: '9:16' | '3:4';
      frameFit?: 'fit' | 'fill';
      burnCaptions?: boolean;
      captionStyle?: 'clean' | 'bold' | 'minimal';
      captions?: Array<{ startOffset: number; endOffset: number; text: string }>;
      title?: string;
      allowReelFallback?: boolean;
    };

    const start = Math.max(0, Number(startSeconds) || 0);
    const duration = Math.max(3, Math.min(60, (Number(endSeconds) || start + 25) - start));
    const targetW = 1080;
    const targetH = aspectRatio === '3:4' ? 1440 : 1920;

    let inputPath = '';
    let remoteStream: InnerTubeStreamSource | null = null;

    if (sourceFileId && /^[a-zA-Z0-9_-]+$/.test(sourceFileId)) {
      const candidate = path.join(UPLOAD_DIR, sourceFileId);
      if (fs.existsSync(candidate)) {
        inputPath = candidate;
        const now = new Date();
        fs.utimes(candidate, now, now, () => {});
      }
    }

    let youtubeDiagnostic = '';
    if (!inputPath && videoId && /^[a-zA-Z0-9_-]{6,32}$/.test(videoId) && !videoId.startsWith('local_')) {
      const dlPath = path.join(UPLOAD_DIR, `yt-${videoId}-${Date.now()}.mp4`);
      tempFiles.push(dlPath);
      const ytdlRes = await tryDownloadViaYtdl(videoId, dlPath);
      if (ytdlRes.ok) {
        inputPath = dlPath;
      } else {
        const innerRes = await resolveInnerTubeStream(videoId);
        if (innerRes.ok && innerRes.videoUrl) {
          remoteStream = innerRes;
        } else {
          youtubeDiagnostic = innerRes.reason || ytdlRes.reason || 'YouTube blocked cloud server IP';
          console.warn(`[render-clip] YouTube download blocked for ${videoId}:`, {
            ytdl: ytdlRes.reason,
            innerTube: innerRes.reason,
          });
        }
      }
    }

    if (!inputPath && !remoteStream && videoId?.startsWith('local_')) {
      for (const f of tempFiles) {
        fs.rmSync(f, { force: true });
      }
      return res.status(422).json({
        code: 'MISSING_LOCAL_SOURCE',
        error:
          'Original local video file is no longer cached on this server. Re-attach the source video file in Export & Upload to render MP4.',
      });
    }

    if (!inputPath && !remoteStream && !allowReelFallback) {
      for (const f of tempFiles) {
        fs.rmSync(f, { force: true });
      }
      return res.status(422).json({
        code: 'NEEDS_LIVE_CAPTURE',
        diagnostic: youtubeDiagnostic,
        error: `YouTube blocked direct cloud download (${
          youtubeDiagnostic || 'bot check on server IP'
        }). Capture live preview video or attach your source file.`,
      });
    }

    const outPath = path.join(UPLOAD_DIR, `short-${Date.now()}.mp4`);
    tempFiles.push(outPath);

    let assPath: string | null = null;
    if (burnCaptions && Array.isArray(captions) && captions.length > 0) {
      assPath = path.join(UPLOAD_DIR, `caps-${Date.now()}.ass`);
      tempFiles.push(assPath);
      fs.writeFileSync(
        assPath,
        buildAssSubtitles(captions, captionStyle, targetW, targetH),
        'utf8'
      );
    }

    let renderMode = 'stream';

    if (inputPath || remoteStream?.videoUrl) {
      const videoSource = inputPath || remoteStream!.videoUrl!;
      const streamUserAgent = remoteStream?.userAgent;
      const probeInfo = await probeMediaInfo(videoSource, streamUserAgent);
      const targetFps = probeInfo.fps > 32 ? 60 : 30;
      const hasSplitRemoteAudio = Boolean(remoteStream?.videoUrl && remoteStream?.audioUrl);
      const inputHasAudio = hasSplitRemoteAudio || probeInfo.hasAudio;

      const cropX =
        cropMode === 'left'
          ? '0'
          : cropMode === 'right'
          ? `iw-${targetW}`
          : `(iw-${targetW})/2`;

      // High-quality keyframe input seek (-ss before -i + -accurate_seek) + PTS reset ensures zero frozen/slideshow frames
      const ffmpegArgs: string[] = ['-y'];
      const seekSec = start.toFixed(3);

      if (hasSplitRemoteAudio && remoteStream) {
        if (streamUserAgent) ffmpegArgs.push('-user_agent', streamUserAgent);
        if (start > 0) ffmpegArgs.push('-ss', seekSec);
        ffmpegArgs.push('-accurate_seek', '-i', remoteStream.videoUrl!);

        if (streamUserAgent) ffmpegArgs.push('-user_agent', streamUserAgent);
        if (start > 0) ffmpegArgs.push('-ss', seekSec);
        ffmpegArgs.push('-accurate_seek', '-i', remoteStream.audioUrl!);
      } else {
        if (streamUserAgent) ffmpegArgs.push('-user_agent', streamUserAgent);
        if (start > 0) ffmpegArgs.push('-ss', seekSec);
        ffmpegArgs.push('-accurate_seek', '-i', videoSource);
        if (!inputHasAudio) {
          ffmpegArgs.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
        }
      }

      const videoChainBase = `[0:v]setpts=PTS-STARTPTS`;
      let filterComplex =
        frameFit === 'fit'
          ? `${videoChainBase},split[bg][fg];[bg]scale=270:480:force_original_aspect_ratio=increase:flags=bilinear,crop=270:480:(iw-270)/2:(ih-480)/2,gblur=sigma=8,eq=brightness=-0.16,scale=${targetW}:${targetH}:flags=bilinear,setsar=1[bgv];[fg]scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease:flags=lanczos,unsharp=3:3:0.35:3:3:0.0,setsar=1[fgv];[bgv][fgv]overlay=(W-w)/2:(H-h)/2:shortest=1,fps=${targetFps},format=yuv420p,setsar=1`
          : `${videoChainBase},scale=${targetW}:${targetH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${targetW}:${targetH}:${cropX}:(ih-${targetH})/2,unsharp=3:3:0.35:3:3:0.0,fps=${targetFps},format=yuv420p,setsar=1`;

      if (assPath) {
        const escapedAss = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');
        filterComplex += `,ass='${escapedAss}'`;
      }
      filterComplex += `[vout]`;

      const audioMap = hasSplitRemoteAudio ? '1:a:0' : inputHasAudio ? '0:a:0' : '1:a:0';

      ffmpegArgs.push(
        '-filter_complex',
        filterComplex,
        '-map',
        '[vout]',
        '-map',
        audioMap,
        '-t',
        String(duration),
        '-r',
        String(targetFps),
        '-vsync',
        'cfr',
        '-g',
        String(targetFps * 2),
        '-keyint_min',
        String(targetFps),
        '-sc_threshold',
        '0',
        '-bf',
        '2',
        '-c:v',
        'libx264',
        '-preset',
        'fast',
        '-profile:v',
        'high',
        '-level',
        '4.1',
        '-pix_fmt',
        'yuv420p',
        '-crf',
        '19',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-ar',
        '48000',
        '-shortest',
        '-movflags',
        '+faststart',
        outPath
      );

      await runFfmpeg(ffmpegArgs);
    } else if (videoId && /^[a-zA-Z0-9_-]{6,32}$/.test(videoId)) {
      renderMode = 'studio-reel';
      const frames = await fetchYoutubeKeyframes(videoId, tempFiles);
      if (frames.length > 0) {
        await renderVerticalClipFromKeyframes(
          frames,
          outPath,
          duration,
          targetW,
          targetH,
          cropMode,
          frameFit,
          assPath
        );
      } else {
        // Guaranteed solid studio canvas fallback if remote thumbnail CDN is offline
        let vf = `setsar=1`;
        if (assPath) {
          const escapedAss = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');
          vf += `,ass='${escapedAss}'`;
        }
        await runFfmpeg([
          '-y',
          '-f',
          'lavfi',
          '-i',
          `color=c=0x111318:s=${targetW}x${targetH}:r=60:d=${duration}`,
          '-f',
          'lavfi',
          '-i',
          `anullsrc=channel_layout=stereo:sample_rate=48000`,
          '-vf',
          vf,
          '-t',
          String(duration),
          '-r',
          '60',
          '-vsync',
          'cfr',
          '-g',
          '60',
          '-c:v',
          'libx264',
          '-preset',
          'medium',
          '-profile:v',
          'high',
          '-level',
          '4.2',
          '-pix_fmt',
          'yuv420p',
          '-crf',
          '15',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-movflags',
          '+faststart',
          outPath,
        ]);
      }
    } else {
      return res.status(400).json({ error: 'No valid YouTube ID or source video file provided.' });
    }

    const safeFilename =
      title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '')
        .slice(0, 48) || 'cutline-short';

    const ratioTag = aspectRatio === '3:4' ? '3x4' : '9x16';
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('X-Cutline-Render-Mode', renderMode);
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}-${ratioTag}.mp4"`);
    const readStream = fs.createReadStream(outPath);
    readStream.on('close', () => {
      for (const f of tempFiles) {
        fs.rmSync(f, { force: true });
      }
    });
    readStream.pipe(res);
  } catch (err) {
    for (const f of tempFiles) {
      fs.rmSync(f, { force: true });
    }
    console.error('Error in /api/render-clip:', err);
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Failed to render vertical MP4 clip.',
    });
  }
});

// Guarantee all /api/* errors return structured JSON (never plain text or HTML)
app.use(
  '/api',
  (
    err: Error & { status?: number; type?: string; code?: string },
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    const status =
      err.type === 'entity.too.large' || err.code === 'LIMIT_FILE_SIZE'
        ? 413
        : err.status || 500;
    res.status(status).json({
      error: err.message || 'Server request failed.',
    });
  }
);

async function startServer() {
  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer } = await import('vite');
    const vite = await createServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : { server: httpServer },
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Cutline server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
