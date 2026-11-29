import React, { useEffect, useState } from 'react';
import {
  ArrowUpRight,
  Bookmark,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileText,
  Film,
  Plus,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  AspectRatioMode,
  CaptionCue,
  CaptionStyle,
  CropMode,
  FIELD_LIMITS,
  FrameFitMode,
  ShortClip,
} from '../types';
import {
  buildFfmpegCommand,
  downloadTextFile,
  formatClock,
  generateSrt,
  generateVtt,
} from '../lib/formatters';
import { fetchWithRetry, safeParseJson } from '../lib/http';

interface ClipEditorPanelProps {
  videoId: string;
  projectDuration: number;
  aspectRatio: AspectRatioMode;
  frameFit: FrameFitMode;
  clips: ShortClip[];
  activeClip: ShortClip;
  sourceFileId: string | null;
  capturedSourceFileId?: string | null;
  sourceFileName: string | null;
  isUploadingSource: boolean;
  sourceUploadLabel?: string | null;
  onSelectClip: (clipId: string) => void;
  onSaveEdits: (
    clipId: string,
    updates: {
      title: string;
      hookLine: string;
      startSeconds: number;
      endSeconds: number;
      captions: CaptionCue[];
      captionStyle: CaptionStyle;
      cropMode: CropMode;
    }
  ) => Promise<void>;
  onToggleQueue: (clip: ShortClip) => Promise<void>;
  onToggleUploaded: (clip: ShortClip) => Promise<void>;
  onUploadSourceFile: (file: File) => Promise<void>;
  onEnsureServerSource?: (videoId: string) => Promise<string | null>;
  onCaptureLivePreview?: (clip: ShortClip) => Promise<string | null>;
}

type StudioTab = 'clips' | 'captions' | 'export';

export const ClipEditorPanel: React.FC<ClipEditorPanelProps> = ({
  videoId,
  projectDuration,
  aspectRatio,
  frameFit,
  clips,
  activeClip,
  sourceFileId,
  capturedSourceFileId,
  sourceFileName,
  isUploadingSource,
  sourceUploadLabel,
  onSelectClip,
  onSaveEdits,
  onToggleQueue,
  onToggleUploaded,
  onUploadSourceFile,
  onEnsureServerSource,
  onCaptureLivePreview,
}) => {
  const [tab, setTab] = useState<StudioTab>('clips');

  // Local editable draft state synchronized with activeClip
  const [title, setTitle] = useState(activeClip.title);
  const [hookLine, setHookLine] = useState(activeClip.hookLine);
  const [startSeconds, setStartSeconds] = useState(activeClip.startSeconds);
  const [endSeconds, setEndSeconds] = useState(activeClip.endSeconds);
  const [captionStyle, setCaptionStyle] = useState<CaptionStyle>(activeClip.captionStyle);
  const [cropMode, setCropMode] = useState<CropMode>(activeClip.cropMode);
  const [captions, setCaptions] = useState<CaptionCue[]>(activeClip.captions);
  const [isSaving, setIsSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

  // Export state
  const [burnCaptions, setBurnCaptions] = useState(true);
  const [isRendering, setIsRendering] = useState(false);
  const [renderStatus, setRenderStatus] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [showCaptureFallbackHelp, setShowCaptureFallbackHelp] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    setTitle(activeClip.title);
    setHookLine(activeClip.hookLine);
    setStartSeconds(activeClip.startSeconds);
    setEndSeconds(activeClip.endSeconds);
    setCaptionStyle(activeClip.captionStyle);
    setCropMode(activeClip.cropMode);
    setCaptions(activeClip.captions);
    setSaveNotice(null);
    setRenderError(null);
    setRenderStatus(null);
    setShowCaptureFallbackHelp(false);
  }, [activeClip.id, activeClip.updatedAt]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const safeStart = Math.max(0, Math.min(projectDuration - 5, Math.round(startSeconds)));
    const safeEnd = Math.max(
      safeStart + 5,
      Math.min(projectDuration || safeStart + 58, Math.round(endSeconds))
    );
    setIsSaving(true);
    setSaveNotice(null);
    try {
      await onSaveEdits(activeClip.id, {
        title: title.slice(0, FIELD_LIMITS.CLIP_TITLE_MAX),
        hookLine: hookLine.slice(0, FIELD_LIMITS.HOOK_LINE_MAX),
        startSeconds: safeStart,
        endSeconds: safeEnd,
        captions,
        captionStyle,
        cropMode,
      });
      setSaveNotice('Saved to studio');
      setTimeout(() => setSaveNotice(null), 2500);
    } finally {
      setIsSaving(false);
    }
  };

  const handleCueChange = (index: number, field: keyof CaptionCue, value: string | number) => {
    setCaptions((prev) =>
      prev.map((c, idx) => (idx === index ? { ...c, [field]: value } : c))
    );
  };

  const handleAddCue = () => {
    const lastEnd = captions.length > 0 ? captions[captions.length - 1].endOffset : 0;
    const maxLen = Math.max(5, endSeconds - startSeconds);
    const nextStart = Math.min(maxLen - 1, Number(lastEnd.toFixed(1)));
    const nextEnd = Math.min(maxLen, Number((nextStart + 2.5).toFixed(1)));
    setCaptions((prev) => [
      ...prev,
      { startOffset: nextStart, endOffset: nextEnd, text: 'New caption line' },
    ]);
  };

  const handleRemoveCue = (index: number) => {
    setCaptions((prev) => prev.filter((_, idx) => idx !== index));
  };

  const triggerBlobDownload = async (response: Response) => {
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const slug =
      activeClip.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '')
        .slice(0, 42) || 'cutline-short';
    a.download = `${slug}-${aspectRatio === '3:4' ? '3x4' : '9x16'}.mp4`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleRenderMp4 = async (allowReelFallback = false) => {
    setIsRendering(true);
    setRenderError(null);
    setRenderStatus('Encoding 60fps high-quality MP4...');
    setShowCaptureFallbackHelp(false);

    try {
      let resolvedSourceFileId = sourceFileId;
      let isPreTrimmed = false;

      if (capturedSourceFileId) {
        resolvedSourceFileId = capturedSourceFileId;
        isPreTrimmed = true;
      } else if (onEnsureServerSource) {
        resolvedSourceFileId = (await onEnsureServerSource(videoId)) || resolvedSourceFileId;
      }

      const clipDur = Math.max(3, activeClip.endSeconds - activeClip.startSeconds);
      const requestRender = (
        srcId: string | null | undefined,
        preTrimmed: boolean,
        reelFallback: boolean
      ) =>
        fetchWithRetry(
          '/api/render-clip',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              videoId,
              sourceFileId: srcId || undefined,
              startSeconds: preTrimmed ? 0 : activeClip.startSeconds,
              endSeconds: preTrimmed ? clipDur : activeClip.endSeconds,
              cropMode: activeClip.cropMode,
              aspectRatio,
              frameFit,
              burnCaptions,
              captionStyle: activeClip.captionStyle,
              captions: activeClip.captions,
              title: activeClip.title,
              allowReelFallback: reelFallback,
            }),
          },
          { retries: 1 }
        );

      let response = await requestRender(
        resolvedSourceFileId,
        isPreTrimmed,
        allowReelFallback
      );

      if (!response.ok) {
        const errData = await safeParseJson<{
          code?: string;
          error?: string;
          diagnostic?: string;
        }>(response);

        if (errData.code === 'MISSING_LOCAL_SOURCE') {
          setTab('export');
          throw new Error(
            errData.error ||
              'Original local video file is not cached on this server. Attach your video file below to render MP4.'
          );
        }

        // If YouTube blocked server download, capture the exact moving preview player automatically
        if (
          errData.code === 'NEEDS_LIVE_CAPTURE' &&
          !allowReelFallback &&
          onCaptureLivePreview
        ) {
          setRenderStatus('Capturing live preview video...');
          try {
            const capturedId = await onCaptureLivePreview(activeClip);
            if (capturedId) {
              setRenderStatus('Encoding captured preview at 60fps...');
              response = await requestRender(capturedId, true, false);
              if (!response.ok) {
                const retryErr = await safeParseJson<{ error?: string }>(response);
                throw new Error(retryErr.error || 'Could not encode captured video.');
              }
              await triggerBlobDownload(response);
              return;
            }
          } catch (capErr) {
            const capMsg = capErr instanceof Error ? capErr.message : String(capErr);
            if (capMsg === 'IFRAME_CAPTURE_BLOCKED' || capMsg === 'CAPTURE_UNSUPPORTED') {
              const reasonDetail = errData.diagnostic
                ? ` (${errData.diagnostic})`
                : '';
              setShowCaptureFallbackHelp(true);
              setRenderError(
                `YouTube blocked cloud download${reasonDetail}, and this embedded iframe blocks live tab capture. Open a standalone tab to capture real moving video, or attach your MP4 file.`
              );
              return;
            }
            throw new Error(capMsg);
          }
        }

        throw new Error(errData.error || 'Could not render MP4 for this video.');
      }

      await triggerBlobDownload(response);
    } catch (err) {
      setRenderError(err instanceof Error ? err.message : 'MP4 render failed.');
    } finally {
      setIsRendering(false);
      setRenderStatus(null);
    }
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      // Clipboard blocked
    }
  };

  const recommendationLabel = (rec: ShortClip['uploadRecommendation']) => {
    if (rec === 'upload_now') {
      return {
        text: 'Upload Now',
        colorClass: 'text-[#16A34A]',
        icon: <ArrowUpRight className="w-3.5 h-3.5 text-[#16A34A]" />,
      };
    }
    if (rec === 'strong_short') {
      return {
        text: 'Strong Short',
        colorClass: 'text-[#111318]',
        icon: <Sparkles className="w-3.5 h-3.5 text-[#E11D48]" />,
      };
    }
    return {
      text: 'Optional Cut',
      colorClass: 'text-[#6B7280]',
      icon: <Film className="w-3.5 h-3.5 text-[#6B7280]" />,
    };
  };

  return (
    <div className="bg-white border border-[#E5E7EB] rounded-2xl overflow-hidden flex flex-col">
      {/* Segmented Workspace Tabs */}
      <div className="px-5 pt-4 pb-3 border-b border-[#E5E7EB] flex items-center justify-between gap-4 flex-wrap">
        <div className="flex items-center gap-1 p-1 bg-[#F4F5F7] rounded-lg">
          <button
            type="button"
            onClick={() => setTab('clips')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              tab === 'clips'
                ? 'bg-white text-[#111318] shadow-xs'
                : 'text-[#6B7280] hover:text-[#111318]'
            }`}
          >
            Extracted Clips ({clips.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('captions')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              tab === 'captions'
                ? 'bg-white text-[#111318] shadow-xs'
                : 'text-[#6B7280] hover:text-[#111318]'
            }`}
          >
            Edit Captions & Trim
          </button>
          <button
            type="button"
            onClick={() => setTab('export')}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              tab === 'export'
                ? 'bg-white text-[#111318] shadow-xs'
                : 'text-[#6B7280] hover:text-[#111318]'
            }`}
          >
            Export & Upload
          </button>
        </div>

        <span className="font-mono text-xs text-[#6B7280] tabular-nums">
          {formatClock(activeClip.startSeconds)} – {formatClock(activeClip.endSeconds)}
        </span>
      </div>

      {/* Tab 1: Extracted Clips & Upload Guidance */}
      {tab === 'clips' && (
        <div className="divide-y divide-[#E5E7EB]">
          {clips.map((clip, idx) => {
            const isSelected = clip.id === activeClip.id;
            const rec = recommendationLabel(clip.uploadRecommendation);
            const dur = Math.max(1, clip.endSeconds - clip.startSeconds);

            return (
              <div
                key={clip.id}
                onClick={() => onSelectClip(clip.id)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectClip(clip.id);
                  }
                }}
                className={`p-5 transition-colors cursor-pointer ${
                  isSelected ? 'bg-[#F8F9FB]' : 'bg-white hover:bg-[#FAFAFA]'
                }`}
              >
                <div className="flex items-start justify-between gap-4">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex items-center gap-2 text-xs text-[#6B7280] flex-wrap">
                      <span className="font-mono tabular-nums text-[#111318] font-medium">
                        {String(idx + 1).padStart(2, '0')}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className={`inline-flex items-center gap-1 font-medium ${rec.colorClass}`}>
                        {rec.icon}
                        <span>{rec.text}</span>
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {formatClock(clip.startSeconds)}–{formatClock(clip.endSeconds)} ({dur}s)
                      </span>
                    </div>

                    <h3 className="font-display text-[15px] font-semibold text-[#111318] leading-snug">
                      {clip.title}
                    </h3>
                    <p className="text-xs text-[#4B5563]">
                      Hook: “{clip.hookLine}”
                    </p>
                    <p className="text-xs text-[#6B7280] leading-relaxed">
                      {clip.uploadReason}
                    </p>
                  </div>

                  <div
                    className="flex items-center gap-1.5 shrink-0"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      onClick={() => onToggleQueue(clip)}
                      className={`px-3 py-1.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                        clip.isSavedForUpload
                          ? 'border-[#111318] bg-[#111318] text-white'
                          : 'border-[#E5E7EB] bg-white text-[#111318] hover:bg-[#F9FAFB]'
                      }`}
                    >
                      <Bookmark className="w-3.5 h-3.5" />
                      <span>{clip.isSavedForUpload ? 'Queued' : 'Queue'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => onToggleUploaded(clip)}
                      title="Mark as uploaded to YouTube Shorts"
                      className={`p-1.5 rounded-lg border transition-colors ${
                        clip.isUploaded
                          ? 'border-[#16A34A] bg-[#16A34A]/10 text-[#16A34A]'
                          : 'border-[#E5E7EB] bg-white text-[#6B7280] hover:text-[#111318]'
                      }`}
                      aria-label={clip.isUploaded ? 'Uploaded' : 'Mark as uploaded'}
                    >
                      <CheckCircle2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}

          {/* Download Clip Bar Below Clip List */}
          <div className="p-4 bg-[#FAFAFA] space-y-3">
            <div className="flex items-center justify-between gap-4 flex-wrap">
              <div className="min-w-0 space-y-0.5">
                <p className="text-xs font-medium text-[#111318] truncate">
                  Selected: {activeClip.title}
                </p>
                <p className="text-xs text-[#6B7280]">
                  {isRendering && renderStatus
                    ? renderStatus
                    : renderError
                    ? renderError
                    : `${aspectRatio === '3:4' ? '1080×1440' : '1080×1920'} 60fps ${
                        frameFit === 'fit' ? 'clear fit' : 'full-bleed crop'
                      } MP4 with synced captions`}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() =>
                    downloadTextFile(
                      `${activeClip.title.slice(0, 32).replace(/[^a-z0-9]+/gi, '-')}.srt`,
                      generateSrt(activeClip.captions),
                      'text/plain'
                    )
                  }
                  className="px-3 py-2 text-xs font-medium bg-white border border-[#E5E7EB] text-[#111318] rounded-lg hover:bg-[#F9FAFB] inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                >
                  <FileText className="w-3.5 h-3.5 text-[#6B7280]" />
                  <span>.SRT</span>
                </button>
                <button
                  type="button"
                  disabled={isRendering}
                  onClick={() => handleRenderMp4(false)}
                  className="px-4 py-2 text-xs font-medium bg-[#E11D48] text-white rounded-lg hover:bg-[#BE123C] disabled:opacity-60 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{isRendering ? 'Processing...' : 'Download Clip'}</span>
                </button>
              </div>
            </div>

            {showCaptureFallbackHelp && (
              <div className="p-3 bg-white border border-[#E5E7EB] rounded-lg flex items-center gap-2 flex-wrap">
                <a
                  href={typeof window !== 'undefined' ? window.location.href : '#'}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-3 py-1.5 text-xs font-medium bg-[#111318] text-white rounded-lg hover:bg-[#272A34] whitespace-nowrap"
                >
                  Open Standalone Tab to Capture Video
                </a>
                <button
                  type="button"
                  onClick={() => setTab('export')}
                  className="px-3 py-1.5 text-xs font-medium border border-[#E5E7EB] bg-white text-[#111318] rounded-lg hover:bg-[#F9FAFB] whitespace-nowrap"
                >
                  Attach Video File
                </button>
                <button
                  type="button"
                  onClick={() => handleRenderMp4(true)}
                  className="px-3 py-1.5 text-xs font-medium text-[#6B7280] hover:text-[#111318] whitespace-nowrap"
                >
                  Download Thumbnail Slideshow Only (No Video)
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Tab 2: Captions & Trim Editor */}
      {tab === 'captions' && (
        <form onSubmit={handleSave} className="p-5 space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-[#374151] mb-1.5">
                Short Title
              </label>
              <input
                type="text"
                value={title}
                maxLength={FIELD_LIMITS.CLIP_TITLE_MAX}
                onChange={(e) => setTitle(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white border border-[#E5E7EB] rounded-lg focus:outline-none focus:border-[#111318]"
              />
            </div>

            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-[#374151] mb-1.5">
                Opening Hook Line
              </label>
              <input
                type="text"
                value={hookLine}
                maxLength={FIELD_LIMITS.HOOK_LINE_MAX}
                onChange={(e) => setHookLine(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white border border-[#E5E7EB] rounded-lg focus:outline-none focus:border-[#111318]"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[#374151] mb-1.5">
                Start Second
              </label>
              <input
                type="number"
                min={0}
                max={Math.max(0, projectDuration - 5)}
                value={startSeconds}
                onChange={(e) => setStartSeconds(Number(e.target.value))}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-[#E5E7EB] rounded-lg focus:outline-none focus:border-[#111318]"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[#374151] mb-1.5">
                End Second
              </label>
              <input
                type="number"
                min={startSeconds + 5}
                max={Math.min(startSeconds + 60, projectDuration || startSeconds + 60)}
                value={endSeconds}
                onChange={(e) => setEndSeconds(Number(e.target.value))}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-[#E5E7EB] rounded-lg focus:outline-none focus:border-[#111318]"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[#374151] mb-1.5">
                Caption Typography
              </label>
              <div className="flex items-center gap-1 p-1 bg-[#F4F5F7] rounded-lg">
                {(['clean', 'bold', 'minimal'] as CaptionStyle[]).map((style) => (
                  <button
                    key={style}
                    type="button"
                    onClick={() => setCaptionStyle(style)}
                    className={`flex-1 py-1.5 text-xs font-medium capitalize rounded-md transition-colors whitespace-nowrap ${
                      captionStyle === style
                        ? 'bg-white text-[#111318] shadow-xs'
                        : 'text-[#6B7280] hover:text-[#111318]'
                    }`}
                  >
                    {style}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-[#374151] mb-1.5">
                9:16 Crop Anchor
              </label>
              <div className="flex items-center gap-1 p-1 bg-[#F4F5F7] rounded-lg">
                {(['left', 'center', 'right'] as CropMode[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setCropMode(mode)}
                    className={`flex-1 py-1.5 text-xs font-medium capitalize rounded-md transition-colors whitespace-nowrap ${
                      cropMode === mode
                        ? 'bg-white text-[#111318] shadow-xs'
                        : 'text-[#6B7280] hover:text-[#111318]'
                    }`}
                  >
                    {mode}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="pt-3 border-t border-[#E5E7EB] space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-[#374151]">
                Synced Vertical Captions ({captions.length})
              </span>
              <button
                type="button"
                onClick={handleAddCue}
                className="px-2.5 py-1 text-xs font-medium text-[#111318] border border-[#E5E7EB] rounded-lg hover:bg-[#F9FAFB] inline-flex items-center gap-1 whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Cue</span>
              </button>
            </div>

            <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
              {captions.map((cue, idx) => (
                <div
                  key={idx}
                  className="grid grid-cols-[64px_64px_1fr_32px] gap-2 items-center"
                >
                  <input
                    type="number"
                    step="0.5"
                    min={0}
                    value={cue.startOffset}
                    onChange={(e) =>
                      handleCueChange(idx, 'startOffset', Number(e.target.value))
                    }
                    aria-label={`Cue ${idx + 1} start seconds`}
                    className="px-2 py-1.5 text-xs font-mono tabular-nums border border-[#E5E7EB] rounded-lg"
                  />
                  <input
                    type="number"
                    step="0.5"
                    min={0}
                    value={cue.endOffset}
                    onChange={(e) =>
                      handleCueChange(idx, 'endOffset', Number(e.target.value))
                    }
                    aria-label={`Cue ${idx + 1} end seconds`}
                    className="px-2 py-1.5 text-xs font-mono tabular-nums border border-[#E5E7EB] rounded-lg"
                  />
                  <input
                    type="text"
                    value={cue.text}
                    maxLength={FIELD_LIMITS.CAPTION_TEXT_MAX}
                    onChange={(e) => handleCueChange(idx, 'text', e.target.value)}
                    aria-label={`Cue ${idx + 1} text`}
                    className="px-2.5 py-1.5 text-xs border border-[#E5E7EB] rounded-lg"
                  />
                  <button
                    type="button"
                    onClick={() => handleRemoveCue(idx)}
                    className="p-1.5 text-[#6B7280] hover:text-[#DC2626] rounded-lg"
                    aria-label={`Delete cue ${idx + 1}`}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>

          <div className="pt-3 border-t border-[#E5E7EB] flex items-center justify-between">
            <span className="text-xs text-[#16A34A] font-medium">
              {saveNotice || ''}
            </span>
            <button
              type="submit"
              disabled={isSaving}
              className="px-4 py-2 text-xs font-medium bg-[#111318] text-white rounded-lg hover:bg-[#272A34] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              {isSaving ? 'Saving...' : 'Save Clip Changes'}
            </button>
          </div>
        </form>
      )}

      {/* Tab 3: Watermark-Free Vertical Export & Upload Kit */}
      {tab === 'export' && (
        <div className="p-5 space-y-5">
          {/* Primary Watermark-Free 9:16 Render */}
          <div className="p-4 bg-[#FAFAFA] border border-[#E5E7EB] rounded-xl space-y-3">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h4 className="font-display text-sm font-semibold text-[#111318]">
                  Render Watermark-Free {aspectRatio} MP4
                </h4>
                <p className="text-xs text-[#6B7280] mt-0.5">
                  Outputs smooth 60fps {aspectRatio === '3:4' ? '1080×1440' : '1080×1920'} (
                  {frameFit === 'fit' ? 'Clear Fit' : 'Fill Crop'}) MP4 ({formatClock(activeClip.startSeconds)}–
                  {formatClock(activeClip.endSeconds)}) with zero logo or watermark overlay.
                </p>
              </div>
              <button
                type="button"
                disabled={isRendering}
                onClick={() => handleRenderMp4(false)}
                className="px-4 py-2 text-xs font-medium bg-[#E11D48] text-white rounded-lg hover:bg-[#BE123C] disabled:opacity-50 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                <span>
                  {isRendering ? renderStatus || 'Processing...' : `Download ${aspectRatio} MP4`}
                </span>
              </button>
            </div>

            <label className="inline-flex items-center gap-2 text-xs text-[#374151] cursor-pointer">
              <input
                type="checkbox"
                checked={burnCaptions}
                onChange={(e) => setBurnCaptions(e.target.checked)}
                className="accent-[#E11D48] rounded"
              />
              <span>Burn synced {activeClip.captionStyle} captions directly into MP4</span>
            </label>

            {renderError && (
              <div className="p-3 bg-white border border-[#E5E7EB] rounded-lg text-xs text-[#374151] space-y-2">
                <p className="text-[#DC2626] font-medium">{renderError}</p>
                {showCaptureFallbackHelp && (
                  <div className="flex items-center gap-2 flex-wrap">
                    <a
                      href={typeof window !== 'undefined' ? window.location.href : '#'}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="px-3 py-1.5 text-xs font-medium bg-[#111318] text-white rounded-lg hover:bg-[#272A34] whitespace-nowrap"
                    >
                      Open Standalone Tab to Capture Video
                    </a>
                    <button
                      type="button"
                      onClick={() => handleRenderMp4(true)}
                      className="px-3 py-1.5 text-xs font-medium border border-[#E5E7EB] text-[#6B7280] hover:text-[#111318] rounded-lg whitespace-nowrap"
                    >
                      Download Thumbnail Slideshow Only (No Video)
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Local Source Video Upload Fallback / Accelerator */}
            <div className="pt-2 border-t border-[#E5E7EB] flex items-center justify-between gap-3 flex-wrap">
              <span className="text-xs text-[#6B7280]">
                {isUploadingSource && sourceUploadLabel
                  ? sourceUploadLabel
                  : sourceFileName
                  ? `Attached source: ${sourceFileName}`
                  : 'Optional: Attach local MP4/WebM for instant FFmpeg rendering'}
              </span>
              <label className="px-3 py-1.5 text-xs font-medium bg-white border border-[#E5E7EB] text-[#111318] rounded-lg hover:bg-[#F9FAFB] cursor-pointer inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
                <Upload className="w-3.5 h-3.5" />
                <span>{isUploadingSource ? 'Uploading...' : 'Attach Source Video'}</span>
                <input
                  type="file"
                  accept="video/*,.mp4,.mov,.webm,.mkv,.m4v"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) onUploadSourceFile(file);
                    e.target.value = '';
                  }}
                />
              </label>
            </div>
          </div>

          {/* Subtitle & Metadata Exports */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() =>
                downloadTextFile(
                  `${activeClip.title.slice(0, 32).replace(/[^a-z0-9]+/gi, '-')}.srt`,
                  generateSrt(activeClip.captions),
                  'text/plain'
                )
              }
              className="px-4 py-2.5 text-xs font-medium bg-white border border-[#E5E7EB] rounded-xl hover:bg-[#FAFAFA] flex items-center justify-between transition-colors"
            >
              <span className="inline-flex items-center gap-2 text-[#111318]">
                <FileText className="w-4 h-4 text-[#6B7280]" />
                <span>Download .SRT Captions</span>
              </span>
              <Download className="w-3.5 h-3.5 text-[#6B7280]" />
            </button>

            <button
              type="button"
              onClick={() =>
                downloadTextFile(
                  `${activeClip.title.slice(0, 32).replace(/[^a-z0-9]+/gi, '-')}.vtt`,
                  generateVtt(activeClip.captions),
                  'text/vtt'
                )
              }
              className="px-4 py-2.5 text-xs font-medium bg-white border border-[#E5E7EB] rounded-xl hover:bg-[#FAFAFA] flex items-center justify-between transition-colors"
            >
              <span className="inline-flex items-center gap-2 text-[#111318]">
                <FileText className="w-4 h-4 text-[#6B7280]" />
                <span>Download .VTT Captions</span>
              </span>
              <Download className="w-3.5 h-3.5 text-[#6B7280]" />
            </button>
          </div>

          {/* Ready-to-Post Shorts Metadata & Local FFmpeg Command */}
          <div className="space-y-3 pt-2 border-t border-[#E5E7EB]">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-[#374151]">
                Shorts Upload Copy
              </span>
              <button
                type="button"
                onClick={() =>
                  copyText(
                    'meta',
                    `${activeClip.title}\n\n${activeClip.hookLine}\n\n#Shorts`
                  )
                }
                className="text-xs font-medium text-[#111318] inline-flex items-center gap-1 hover:underline"
              >
                {copiedKey === 'meta' ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-[#16A34A]" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    <span>Copy Title & Hook</span>
                  </>
                )}
              </button>
            </div>
            <div className="p-3 bg-[#F4F5F7] rounded-lg text-xs text-[#374151] space-y-1">
              <p className="font-medium text-[#111318]">{activeClip.title}</p>
              <p className="text-[#6B7280]">{activeClip.hookLine} #Shorts</p>
            </div>

            <div className="flex items-center justify-between pt-2">
              <span className="text-xs font-medium text-[#374151]">
                Watermark-Free FFmpeg CLI
              </span>
              <button
                type="button"
                onClick={() => copyText('ffmpeg', buildFfmpegCommand(activeClip))}
                className="text-xs font-medium text-[#111318] inline-flex items-center gap-1 hover:underline"
              >
                {copiedKey === 'ffmpeg' ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-[#16A34A]" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    <span>Copy Command</span>
                  </>
                )}
              </button>
            </div>
            <pre className="p-3 bg-[#F4F5F7] rounded-lg text-[11px] font-mono text-[#374151] overflow-x-auto">
              {buildFfmpegCommand(activeClip)}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
};
