import { CaptionCue, ShortClip } from '../types';

export function formatClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function formatSrtTimestamp(seconds: number): string {
  const safe = Math.max(0, seconds);
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = Math.floor(safe % 60);
  const ms = Math.floor((safe % 1) * 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(
    2,
    '0'
  )},${String(ms).padStart(3, '0')}`;
}

export function formatVttTimestamp(seconds: number): string {
  return formatSrtTimestamp(seconds).replace(',', '.');
}

export function generateSrt(captions: CaptionCue[]): string {
  return captions
    .map(
      (c, i) =>
        `${i + 1}\n${formatSrtTimestamp(c.startOffset)} --> ${formatSrtTimestamp(
          Math.max(c.startOffset + 0.3, c.endOffset)
        )}\n${c.text}\n`
    )
    .join('\n');
}

export function generateVtt(captions: CaptionCue[]): string {
  const body = captions
    .map(
      (c) =>
        `${formatVttTimestamp(c.startOffset)} --> ${formatVttTimestamp(
          Math.max(c.startOffset + 0.3, c.endOffset)
        )}\n${c.text}`
    )
    .join('\n\n');
  return `WEBVTT\n\n${body}\n`;
}

export function buildFfmpegCommand(clip: ShortClip, sourceFilename = 'input.mp4'): string {
  const duration = Math.max(1, clip.endSeconds - clip.startSeconds);
  const cropX =
    clip.cropMode === 'left'
      ? '0'
      : clip.cropMode === 'right'
      ? 'iw-1080'
      : '(iw-1080)/2';
  const safeSlug =
    clip.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')
      .slice(0, 36) || 'short';

  return `ffmpeg -ss ${clip.startSeconds} -i "${sourceFilename}" -t ${duration} -vf "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920:${cropX}:0,subtitles=captions.srt:force_style='Fontsize=20,PrimaryColour=&HFFFFFF,Outline=2,Alignment=2,MarginV=45'" -c:v libx264 -crf 20 -c:a aac -movflags +faststart "${safeSlug}-9x16.mp4"`;
}

export function downloadTextFile(filename: string, content: string, mimeType = 'text/plain') {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
