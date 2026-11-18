import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Captions, Pause, Play, RotateCcw, Smartphone, Volume2, VolumeX } from 'lucide-react';
import { AspectRatioMode, ShortClip } from '../types';
import { formatClock } from '../lib/formatters';

interface YTPlayer {
  destroy: () => void;
  seekTo: (seconds: number, allowSeekAhead: boolean) => void;
  playVideo: () => void;
  pauseVideo: () => void;
  mute: () => void;
  unMute: () => void;
  getCurrentTime: () => number;
  getPlayerState: () => number;
}

declare global {
  interface Window {
    YT?: {
      Player: new (
        el: HTMLElement | string,
        opts: {
          videoId: string;
          playerVars?: Record<string, string | number>;
          events?: {
            onReady?: () => void;
            onStateChange?: (event: { data: number }) => void;
          };
        }
      ) => YTPlayer;
      PlayerState?: {
        PLAYING: number;
        PAUSED: number;
        ENDED: number;
      };
    };
    onYouTubeIframeAPIReady?: () => void;
  }
}

let ytApiPromise: Promise<void> | null = null;

function loadYouTubeIframeApi(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  if (window.YT?.Player) return Promise.resolve();
  if (ytApiPromise) return ytApiPromise;

  ytApiPromise = new Promise<void>((resolve) => {
    const existing = document.querySelector('script[src="https://www.youtube.com/iframe_api"]');
    const prevCallback = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prevCallback?.();
      resolve();
    };
    if (!existing) {
      const tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      tag.async = true;
      document.head.appendChild(tag);
    }
    // Safety fallback if script fails in offline mode
    setTimeout(resolve, 4000);
  });

  return ytApiPromise;
}

interface VerticalPlayerProps {
  videoId: string;
  clip: ShortClip;
  localVideoUrl: string | null;
  aspectRatio: AspectRatioMode;
  onAspectRatioChange: (ratio: AspectRatioMode) => void;
}

export const VerticalPlayer: React.FC<VerticalPlayerProps> = ({
  videoId,
  clip,
  localVideoUrl,
  aspectRatio,
  onAspectRatioChange,
}) => {
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [showCaptions, setShowCaptions] = useState(true);
  const [elapsed, setElapsed] = useState(0);
  const [ytReady, setYtReady] = useState(false);

  const ytHostRef = useRef<HTMLDivElement | null>(null);
  const ytPlayerRef = useRef<YTPlayer | null>(null);
  const videoElRef = useRef<HTMLVideoElement | null>(null);

  const clipDuration = Math.max(1, clip.endSeconds - clip.startSeconds);

  // Initialize or update YouTube IFrame player when no local video is attached
  useEffect(() => {
    if (localVideoUrl) {
      ytPlayerRef.current?.destroy();
      ytPlayerRef.current = null;
      setYtReady(false);
      return;
    }

    let cancelled = false;
    setElapsed(0);
    setIsPlaying(false);

    loadYouTubeIframeApi().then(() => {
      if (cancelled || !ytHostRef.current || !window.YT?.Player) return;

      ytPlayerRef.current?.destroy();
      ytHostRef.current.innerHTML = '';
      const mountNode = document.createElement('div');
      ytHostRef.current.appendChild(mountNode);

      ytPlayerRef.current = new window.YT.Player(mountNode, {
        videoId,
        playerVars: {
          start: Math.floor(clip.startSeconds),
          end: Math.ceil(clip.endSeconds),
          controls: 0,
          modestbranding: 1,
          rel: 0,
          playsinline: 1,
          iv_load_policy: 3,
          disablekb: 1,
        },
        events: {
          onReady: () => {
            if (cancelled) return;
            setYtReady(true);
            ytPlayerRef.current?.seekTo(clip.startSeconds, true);
            if (isMuted) ytPlayerRef.current?.mute();
          },
          onStateChange: (event) => {
            if (cancelled) return;
            const playingCode = window.YT?.PlayerState?.PLAYING ?? 1;
            const endedCode = window.YT?.PlayerState?.ENDED ?? 0;
            if (event.data === playingCode) {
              setIsPlaying(true);
            } else if (event.data === endedCode) {
              ytPlayerRef.current?.seekTo(clip.startSeconds, true);
              ytPlayerRef.current?.playVideo();
            } else {
              setIsPlaying(false);
            }
          },
        },
      });
    });

    return () => {
      cancelled = true;
      ytPlayerRef.current?.destroy();
      ytPlayerRef.current = null;
    };
  }, [videoId, clip.id, clip.startSeconds, clip.endSeconds, localVideoUrl]);

  // Sync local HTML5 video element to [startSeconds, endSeconds]
  useEffect(() => {
    const vid = videoElRef.current;
    if (!localVideoUrl || !vid) return;
    vid.currentTime = clip.startSeconds;
    setElapsed(0);
    setIsPlaying(false);
  }, [localVideoUrl, clip.id, clip.startSeconds]);

  // Poll playback timer for synced captions & segment looping
  useEffect(() => {
    if (!isPlaying) return;
    const interval = setInterval(() => {
      if (localVideoUrl && videoElRef.current) {
        const cur = videoElRef.current.currentTime;
        if (cur >= clip.endSeconds) {
          videoElRef.current.currentTime = clip.startSeconds;
          setElapsed(0);
        } else {
          setElapsed(Math.max(0, cur - clip.startSeconds));
        }
      } else if (ytPlayerRef.current && ytReady) {
        const cur = ytPlayerRef.current.getCurrentTime();
        if (cur >= clip.endSeconds - 0.15) {
          ytPlayerRef.current.seekTo(clip.startSeconds, true);
          setElapsed(0);
        } else if (cur >= clip.startSeconds) {
          setElapsed(cur - clip.startSeconds);
        }
      } else {
        setElapsed((prev) => (prev + 0.1 >= clipDuration ? 0 : prev + 0.1));
      }
    }, 100);
    return () => clearInterval(interval);
  }, [isPlaying, localVideoUrl, ytReady, clip.startSeconds, clip.endSeconds, clipDuration]);

  const togglePlay = () => {
    if (localVideoUrl && videoElRef.current) {
      if (videoElRef.current.paused) {
        if (videoElRef.current.currentTime < clip.startSeconds || videoElRef.current.currentTime >= clip.endSeconds) {
          videoElRef.current.currentTime = clip.startSeconds;
        }
        videoElRef.current.play().catch(() => {});
        setIsPlaying(true);
      } else {
        videoElRef.current.pause();
        setIsPlaying(false);
      }
      return;
    }

    if (ytPlayerRef.current && ytReady) {
      if (isPlaying) {
        ytPlayerRef.current.pauseVideo();
        setIsPlaying(false);
      } else {
        const cur = ytPlayerRef.current.getCurrentTime();
        if (cur < clip.startSeconds || cur >= clip.endSeconds) {
          ytPlayerRef.current.seekTo(clip.startSeconds, true);
        }
        ytPlayerRef.current.playVideo();
        setIsPlaying(true);
      }
      return;
    }

    setIsPlaying((prev) => !prev);
  };

  const handleRestart = () => {
    setElapsed(0);
    if (localVideoUrl && videoElRef.current) {
      videoElRef.current.currentTime = clip.startSeconds;
      videoElRef.current.play().catch(() => {});
      setIsPlaying(true);
    } else if (ytPlayerRef.current && ytReady) {
      ytPlayerRef.current.seekTo(clip.startSeconds, true);
      ytPlayerRef.current.playVideo();
      setIsPlaying(true);
    } else {
      setIsPlaying(true);
    }
  };

  const toggleMute = () => {
    const next = !isMuted;
    setIsMuted(next);
    if (localVideoUrl && videoElRef.current) {
      videoElRef.current.muted = next;
    } else if (ytPlayerRef.current && ytReady) {
      if (next) ytPlayerRef.current.mute();
      else ytPlayerRef.current.unMute();
    }
  };

  const handleScrub = (val: number) => {
    const clamped = Math.max(0, Math.min(clipDuration, val));
    setElapsed(clamped);
    const absTime = clip.startSeconds + clamped;
    if (localVideoUrl && videoElRef.current) {
      videoElRef.current.currentTime = absTime;
    } else if (ytPlayerRef.current && ytReady) {
      ytPlayerRef.current.seekTo(absTime, true);
    }
  };

  const activeCaption = useMemo(() => {
    const match = clip.captions.find(
      (c) => elapsed >= c.startOffset && elapsed <= c.endOffset
    );
    return match || clip.captions[0] || null;
  }, [clip.captions, elapsed]);

  // 16:9 inside 9:16 requires ~316% horizontal width to fill vertical height cleanly
  const ytCropShiftClass =
    clip.cropMode === 'left'
      ? 'left-0 translate-x-0'
      : clip.cropMode === 'right'
      ? 'left-full -translate-x-full'
      : 'left-1/2 -translate-x-1/2';

  const localCropPosition =
    clip.cropMode === 'left'
      ? 'object-left'
      : clip.cropMode === 'right'
      ? 'object-right'
      : 'object-center';

  const captionStyleClass =
    clip.captionStyle === 'bold'
      ? 'font-display font-bold text-lg sm:text-xl uppercase tracking-tight text-white drop-shadow-[0_2px_6px_rgba(0,0,0,0.95)]'
      : clip.captionStyle === 'minimal'
      ? 'font-sans font-medium text-sm sm:text-base text-white/95 drop-shadow-[0_1px_4px_rgba(0,0,0,0.9)]'
      : 'font-display font-semibold text-base sm:text-[17px] text-white bg-black/75 px-3.5 py-1.5 rounded-lg';

  return (
    <div className="flex flex-col items-center">
      {/* Framing & Aspect Controls */}
      <div className="w-full max-w-[340px] flex items-center justify-between mb-3">
        <div className="flex items-center gap-1.5 text-xs text-[#6B7280]">
          <Smartphone className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Mobile Vertical · Zero Watermark</span>
        </div>
        <div className="flex items-center gap-1 p-0.5 bg-[#F1F2F4] rounded-lg">
          {(['9:16', '3:4'] as AspectRatioMode[]).map((ratio) => (
            <button
              key={ratio}
              type="button"
              onClick={() => onAspectRatioChange(ratio)}
              className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                aspectRatio === ratio
                  ? 'bg-white text-[#111318] shadow-xs'
                  : 'text-[#6B7280] hover:text-[#111318]'
              }`}
            >
              {ratio}
            </button>
          ))}
        </div>
      </div>

      {/* Vertical Phone Stage (Zero Watermark) */}
      <div
        className={`relative w-full max-w-[340px] ${
          aspectRatio === '9:16' ? 'aspect-[9/16]' : 'aspect-[3/4]'
        } bg-[#0B0C0F] rounded-2xl overflow-hidden border border-[#E5E7EB] shadow-sm select-none`}
      >
        {localVideoUrl ? (
          <video
            ref={videoElRef}
            src={localVideoUrl}
            muted={isMuted}
            playsInline
            className={`w-full h-full object-cover ${localCropPosition}`}
          />
        ) : (
          <div className="relative w-full h-full overflow-hidden bg-[#0B0C0F]">
            <div
              ref={ytHostRef}
              className={`absolute top-0 bottom-0 h-full w-[316.5%] max-w-none pointer-events-none ${ytCropShiftClass} [&>div]:w-full [&>div]:h-full [&_iframe]:w-full [&_iframe]:h-full`}
            />
            {!ytReady && (
              <img
                src={`https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`}
                alt={clip.title}
                referrerPolicy="no-referrer"
                className={`absolute inset-0 w-full h-full object-cover ${localCropPosition} opacity-80`}
              />
            )}
          </div>
        )}

        {/* Measured bottom scrim for 4.5:1+ caption legibility */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-44 bg-gradient-to-t from-black/80 via-black/35 to-transparent"
        />

        {/* Click-to-play overlay */}
        <button
          type="button"
          onClick={togglePlay}
          aria-label={isPlaying ? 'Pause clip preview' : 'Play clip preview'}
          className="absolute inset-0 w-full h-full flex items-center justify-center group focus-visible:outline-2 focus-visible:outline-[#E11D48]"
        >
          {!isPlaying && (
            <span className="w-12 h-12 rounded-full bg-white/95 text-[#111318] flex items-center justify-center shadow-md transition-transform duration-150 group-hover:scale-105">
              <Play className="w-5 h-5 fill-current ml-0.5" />
            </span>
          )}
        </button>

        {/* Synced Mobile Captions in Safe Lower-Third Zone */}
        {showCaptions && activeCaption && (
          <div className="pointer-events-none absolute inset-x-5 bottom-12 flex justify-center text-center">
            <p className={`max-w-[92%] leading-snug text-balance ${captionStyleClass}`}>
              {activeCaption.text}
            </p>
          </div>
        )}

        {/* Subtle bottom progress bar */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-1 bg-white/20">
          <div
            className="h-full bg-[#E11D48] transition-all duration-100"
            style={{ width: `${Math.min(100, (elapsed / clipDuration) * 100)}%` }}
          />
        </div>
      </div>

      {/* Transport & Scrubber Bar */}
      <div className="w-full max-w-[340px] mt-3 space-y-2.5">
        <input
          type="range"
          min={0}
          max={clipDuration}
          step={0.1}
          value={elapsed}
          onChange={(e) => handleScrub(Number(e.target.value))}
          aria-label="Scrub clip playback position"
          className="w-full accent-[#E11D48] h-1.5 bg-[#E5E7EB] rounded-lg cursor-pointer"
        />
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={togglePlay}
              className="p-2 rounded-lg border border-[#E5E7EB] bg-white text-[#111318] hover:bg-[#F9FAFB] transition-colors"
              aria-label={isPlaying ? 'Pause' : 'Play'}
            >
              {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
            </button>
            <button
              type="button"
              onClick={handleRestart}
              className="p-2 rounded-lg border border-[#E5E7EB] bg-white text-[#111318] hover:bg-[#F9FAFB] transition-colors"
              aria-label="Restart segment"
            >
              <RotateCcw className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={toggleMute}
              className="p-2 rounded-lg border border-[#E5E7EB] bg-white text-[#111318] hover:bg-[#F9FAFB] transition-colors"
              aria-label={isMuted ? 'Unmute' : 'Mute'}
            >
              {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
            </button>
            <button
              type="button"
              onClick={() => setShowCaptions((v) => !v)}
              className={`px-2.5 py-2 rounded-lg border text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                showCaptions
                  ? 'border-[#111318] bg-[#111318] text-white'
                  : 'border-[#E5E7EB] bg-white text-[#6B7280] hover:text-[#111318]'
              }`}
            >
              <Captions className="w-3.5 h-3.5" />
              <span>{showCaptions ? 'Captions On' : 'Captions Off'}</span>
            </button>
          </div>

          <span className="font-mono text-xs text-[#6B7280] tabular-nums">
            {formatClock(elapsed)} / {formatClock(clipDuration)}
          </span>
        </div>
      </div>
    </div>
  );
};
