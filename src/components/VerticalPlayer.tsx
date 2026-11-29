import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Captions,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RotateCcw,
  Smartphone,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { AspectRatioMode, FrameFitMode, ShortClip } from '../types';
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
    CropTarget?: {
      fromElement: (element: Element) => Promise<unknown>;
    };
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
    setTimeout(resolve, 4000);
  });

  return ytApiPromise;
}

export interface VerticalPlayerHandle {
  capturePreviewSegment: (
    onProgress?: (label: string, percent: number) => void
  ) => Promise<File>;
  cancelCapture: () => void;
}

interface VerticalPlayerProps {
  videoId: string;
  clip: ShortClip;
  localVideoUrl: string | null;
  aspectRatio: AspectRatioMode;
  onAspectRatioChange: (ratio: AspectRatioMode) => void;
  frameFit: FrameFitMode;
  onFrameFitChange: (fit: FrameFitMode) => void;
}

export const VerticalPlayer = forwardRef<VerticalPlayerHandle, VerticalPlayerProps>(
  (
    {
      videoId,
      clip,
      localVideoUrl,
      aspectRatio,
      onAspectRatioChange,
      frameFit,
      onFrameFitChange,
    },
    ref
  ) => {
    const [isPlaying, setIsPlaying] = useState(false);
    const [isMuted, setIsMuted] = useState(false);
    const [showCaptions, setShowCaptions] = useState(true);
    const [isFullscreen, setIsFullscreen] = useState(false);
    const [elapsed, setElapsed] = useState(0);
    const [ytReady, setYtReady] = useState(false);
    const [naturalAspect, setNaturalAspect] = useState(16 / 9);
    const [isCapturing, setIsCapturing] = useState(false);
    const [captureProgress, setCaptureProgress] = useState<{
      label: string;
      percent: number;
    } | null>(null);

    const stageContainerRef = useRef<HTMLDivElement | null>(null);
    const stageMediaRef = useRef<HTMLDivElement | null>(null);
    const ytHostRef = useRef<HTMLDivElement | null>(null);
    const ytPlayerRef = useRef<YTPlayer | null>(null);
    const ytReadyRef = useRef(false);
    const ytStateRef = useRef<number>(-1);
    const ytPlayingListenersRef = useRef<Set<() => void>>(new Set());
    const ytReadyListenersRef = useRef<Set<() => void>>(new Set());
    const videoElRef = useRef<HTMLVideoElement | null>(null);
    const captureAbortRef = useRef<(() => void) | null>(null);

    const clipDuration = Math.max(1, clip.endSeconds - clip.startSeconds);

    // Reset default source ratio when video changes
    useEffect(() => {
      setNaturalAspect(16 / 9);
    }, [videoId, localVideoUrl]);

    // Initialize or update YouTube IFrame player when no local video is attached
    useEffect(() => {
      if (localVideoUrl) {
        ytPlayerRef.current?.destroy();
        ytPlayerRef.current = null;
        ytReadyRef.current = false;
        ytStateRef.current = -1;
        setYtReady(false);
        return;
      }

      let cancelled = false;
      ytReadyRef.current = false;
      ytStateRef.current = -1;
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
              ytReadyRef.current = true;
              setYtReady(true);
              ytPlayerRef.current?.seekTo(clip.startSeconds, true);
              if (isMuted) ytPlayerRef.current?.mute();
              ytReadyListenersRef.current.forEach((fn) => fn());
              ytReadyListenersRef.current.clear();
            },
            onStateChange: (event) => {
              if (cancelled) return;
              ytStateRef.current = event.data;
              const playingCode = window.YT?.PlayerState?.PLAYING ?? 1;
              const endedCode = window.YT?.PlayerState?.ENDED ?? 0;
              if (event.data === playingCode) {
                setIsPlaying(true);
                ytPlayingListenersRef.current.forEach((fn) => fn());
                ytPlayingListenersRef.current.clear();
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
        ytReadyRef.current = false;
        ytStateRef.current = -1;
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
            if (!isCapturing) {
              videoElRef.current.currentTime = clip.startSeconds;
              setElapsed(0);
            }
          } else {
            setElapsed(Math.max(0, cur - clip.startSeconds));
          }
        } else if (ytPlayerRef.current && ytReady) {
          const cur = ytPlayerRef.current.getCurrentTime();
          if (cur >= clip.endSeconds - 0.15) {
            if (!isCapturing) {
              ytPlayerRef.current.seekTo(clip.startSeconds, true);
              setElapsed(0);
            }
          } else if (cur >= clip.startSeconds) {
            setElapsed(cur - clip.startSeconds);
          }
        } else {
          setElapsed((prev) => (prev + 0.1 >= clipDuration ? 0 : prev + 0.1));
        }
      }, 100);
      return () => clearInterval(interval);
    }, [
      isPlaying,
      isCapturing,
      localVideoUrl,
      ytReady,
      clip.startSeconds,
      clip.endSeconds,
      clipDuration,
    ]);

    const togglePlay = useCallback(() => {
      if (localVideoUrl && videoElRef.current) {
        if (videoElRef.current.paused) {
          if (
            videoElRef.current.currentTime < clip.startSeconds ||
            videoElRef.current.currentTime >= clip.endSeconds
          ) {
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
    }, [localVideoUrl, ytReady, isPlaying, clip.startSeconds, clip.endSeconds]);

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

    const toggleMute = useCallback(() => {
      setIsMuted((prev) => {
        const next = !prev;
        if (localVideoUrl && videoElRef.current) {
          videoElRef.current.muted = next;
        } else if (ytPlayerRef.current && ytReady) {
          if (next) ytPlayerRef.current.mute();
          else ytPlayerRef.current.unMute();
        }
        return next;
      });
    }, [localVideoUrl, ytReady]);

    const enterFullscreen = useCallback(() => {
      setIsFullscreen(true);
      const el = stageContainerRef.current;
      if (el?.requestFullscreen && !document.fullscreenElement) {
        el.requestFullscreen().catch(() => {});
      }
    }, []);

    const exitFullscreen = useCallback(() => {
      setIsFullscreen(false);
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
    }, []);

    const toggleFullscreen = useCallback(() => {
      if (isFullscreen) {
        exitFullscreen();
      } else {
        enterFullscreen();
      }
    }, [isFullscreen, enterFullscreen, exitFullscreen]);

    useEffect(() => {
      const onFsChange = () => {
        if (!document.fullscreenElement) {
          setIsFullscreen((prev) => (prev ? false : prev));
        }
      };
      document.addEventListener('fullscreenchange', onFsChange);
      return () => document.removeEventListener('fullscreenchange', onFsChange);
    }, []);

    useEffect(() => {
      if (!isFullscreen) return;
      const prevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';

      const onKeyDown = (e: KeyboardEvent) => {
        const target = e.target as HTMLElement | null;
        if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;

        if (e.key === 'Escape') {
          e.preventDefault();
          exitFullscreen();
        } else if (e.key === ' ') {
          e.preventDefault();
          togglePlay();
        } else if (e.key.toLowerCase() === 'm') {
          e.preventDefault();
          toggleMute();
        } else if (e.key.toLowerCase() === 'c') {
          e.preventDefault();
          setShowCaptions((v) => !v);
        }
      };

      window.addEventListener('keydown', onKeyDown);
      return () => {
        document.body.style.overflow = prevOverflow;
        window.removeEventListener('keydown', onKeyDown);
      };
    }, [isFullscreen, exitFullscreen, togglePlay, toggleMute]);

    // Expose live preview capture for when YouTube blocks server IP so downloaded MP4 matches playback
    useImperativeHandle(
      ref,
      () => ({
        cancelCapture: () => {
          captureAbortRef.current?.();
        },
        capturePreviewSegment: async (onProgress) => {
          if (!navigator.mediaDevices?.getDisplayMedia) {
            throw new Error('CAPTURE_UNSUPPORTED');
          }
          if (!stageMediaRef.current) {
            throw new Error('Preview player stage is not ready.');
          }

          let stream: MediaStream;
          try {
            stream = await navigator.mediaDevices.getDisplayMedia({
              video: { frameRate: 60 },
              audio: true,
              preferCurrentTab: true,
              selfBrowserSurface: 'include',
            } as DisplayMediaStreamOptions & {
              preferCurrentTab?: boolean;
              selfBrowserSurface?: string;
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const name = err instanceof Error ? err.name : '';
            if (
              msg.toLowerCase().includes('permissions policy') ||
              msg.toLowerCase().includes('disallowed by') ||
              name === 'SecurityError'
            ) {
              throw new Error('IFRAME_CAPTURE_BLOCKED');
            }
            throw new Error(
              name === 'NotAllowedError'
                ? 'Screen/tab capture permission was cancelled.'
                : msg || 'Could not start preview capture.'
            );
          }

          const videoTrack = stream.getVideoTracks()[0];
          if (videoTrack && window.CropTarget?.fromElement && stageMediaRef.current) {
            try {
              const target = await window.CropTarget.fromElement(stageMediaRef.current);
              const croppable = videoTrack as MediaStreamTrack & {
                cropTo?: (cropTarget: unknown) => Promise<void>;
              };
              if (croppable.cropTo) {
                await croppable.cropTo(target);
              }
            } catch {
              // Fall back cleanly if browser does not support CropTarget on current tab
            }
          }

          const preferredMime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
            ? 'video/webm;codecs=vp9,opus'
            : MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus')
            ? 'video/webm;codecs=vp8,opus'
            : 'video/webm';

          const recorder = new MediaRecorder(stream, {
            mimeType: preferredMime,
            videoBitsPerSecond: 12_000_000,
            audioBitsPerSecond: 192_000,
          });

          const chunks: Blob[] = [];
          recorder.ondataavailable = (e) => {
            if (e.data && e.data.size > 0) chunks.push(e.data);
          };

          const wasMuted = isMuted;
          setIsCapturing(true);
          setCaptureProgress({ label: 'Starting live preview capture...', percent: 2 });
          onProgress?.('Starting live preview capture...', 2);

          return await new Promise<File>((resolve, reject) => {
            let timerId: number | null = null;
            let tickId: number | null = null;
            let aborted = false;

            const cleanup = () => {
              if (timerId) window.clearTimeout(timerId);
              if (tickId) window.clearInterval(tickId);
              captureAbortRef.current = null;
              stream.getTracks().forEach((t) => t.stop());
              setIsCapturing(false);
              setCaptureProgress(null);

              if (localVideoUrl && videoElRef.current) {
                videoElRef.current.pause();
                videoElRef.current.muted = wasMuted;
              } else if (ytPlayerRef.current && ytReady) {
                ytPlayerRef.current.pauseVideo();
                if (wasMuted) ytPlayerRef.current.mute();
              }
              setIsPlaying(false);
            };

            captureAbortRef.current = () => {
              aborted = true;
              if (recorder.state !== 'inactive') {
                recorder.stop();
              }
              cleanup();
              reject(new Error('Live preview capture cancelled.'));
            };

            recorder.onstop = () => {
              if (aborted) return;
              const blob = new Blob(chunks, { type: preferredMime });
              cleanup();
              if (blob.size < 16 * 1024) {
                reject(new Error('Captured preview video was empty.'));
                return;
              }
              resolve(
                new File([blob], `${videoId}-preview.webm`, {
                  type: preferredMime,
                })
              );
            };

            recorder.onerror = () => {
              aborted = true;
              cleanup();
              reject(new Error('Live preview recording failed.'));
            };

            // Wait for YouTube/HTML5 video to actively enter PLAYING state before recording frames
            const startPlaybackAndWait = async (): Promise<void> => {
              setElapsed(0);
              if (localVideoUrl && videoElRef.current) {
                const vid = videoElRef.current;
                vid.muted = false;
                vid.currentTime = clip.startSeconds;
                await new Promise<void>((resPlay) => {
                  let done = false;
                  const finish = () => {
                    if (done) return;
                    done = true;
                    vid.removeEventListener('playing', finish);
                    vid.removeEventListener('seeked', finish);
                    resPlay();
                  };
                  vid.addEventListener('playing', finish);
                  vid.addEventListener('seeked', finish);
                  vid.play().catch(() => finish());
                  window.setTimeout(finish, 2500);
                });
                setIsPlaying(true);
                return;
              }

              // Wait up to 6s if YouTube IFrame is still initializing
              if (!ytReadyRef.current || !ytPlayerRef.current) {
                setCaptureProgress({ label: 'Waiting for YouTube player to load...', percent: 2 });
                onProgress?.('Waiting for YouTube player to load...', 2);
                await new Promise<void>((resReady, rejReady) => {
                  if (ytReadyRef.current && ytPlayerRef.current) {
                    resReady();
                    return;
                  }
                  const t = window.setTimeout(() => {
                    ytReadyListenersRef.current.delete(onReadyCb);
                    rejReady(new Error('YouTube player did not finish loading in preview.'));
                  }, 6000);
                  const onReadyCb = () => {
                    window.clearTimeout(t);
                    resReady();
                  };
                  ytReadyListenersRef.current.add(onReadyCb);
                });
              }

              const yt = ytPlayerRef.current!;
              yt.unMute();
              yt.seekTo(clip.startSeconds, true);
              yt.playVideo();

              setCaptureProgress({ label: 'Buffering video frames before capture...', percent: 3 });
              onProgress?.('Buffering video frames before capture...', 3);

              // Wait until YouTube actually enters PLAYING (state === 1) so we don't record a frozen poster
              await new Promise<void>((resPlaying, rejPlaying) => {
                const playingCode = window.YT?.PlayerState?.PLAYING ?? 1;
                if (yt.getPlayerState?.() === playingCode || ytStateRef.current === playingCode) {
                  resPlaying();
                  return;
                }
                const timeout = window.setTimeout(() => {
                  ytPlayingListenersRef.current.delete(onPlayCb);
                  rejPlaying(
                    new Error(
                      'YouTube preview did not start playing. Click Play on the preview player first and try again.'
                    )
                  );
                }, 8000);
                const onPlayCb = () => {
                  window.clearTimeout(timeout);
                  resPlaying();
                };
                ytPlayingListenersRef.current.add(onPlayCb);
              });

              // Brief 200ms paint settle AFTER YouTube confirms active PLAYING state
              await new Promise((r) => window.setTimeout(r, 200));
            };

            startPlaybackAndWait()
              .then(() => {
                if (aborted) return;
                recorder.start(500);
                const startedAt = Date.now();
                const totalMs = clipDuration * 1000;

                tickId = window.setInterval(() => {
                  const doneMs = Math.min(totalMs, Date.now() - startedAt);
                  const pct = Math.min(99, Math.max(4, Math.round((doneMs / totalMs) * 100)));
                  const secDone = Math.round(doneMs / 1000);
                  const msg = `Recording live preview (${secDone}s / ${Math.round(clipDuration)}s)...`;
                  setCaptureProgress({ label: msg, percent: pct });
                  onProgress?.(msg, pct);
                }, 250);

                timerId = window.setTimeout(() => {
                  if (recorder.state !== 'inactive') {
                    recorder.stop();
                  }
                }, totalMs + 250);
              })
              .catch((playErr) => {
                if (aborted) return;
                aborted = true;
                cleanup();
                reject(playErr instanceof Error ? playErr : new Error('Could not start playback capture.'));
              });
          });
        },
      }),
      [
        clip.startSeconds,
        clip.endSeconds,
        clipDuration,
        isMuted,
        localVideoUrl,
        videoId,
        ytReady,
      ]
    );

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

    // Continuous percentage geometry so switching Fit <-> Fill, 9:16 <-> 3:4, and crop anchor animates smoothly on ONE DOM node
    const stageAspect = aspectRatio === '3:4' ? 3 / 4 : 9 / 16;
    const sourceAspect = localVideoUrl ? naturalAspect : 16 / 9;

    const mediaBoxStyle = useMemo<React.CSSProperties>(() => {
      const anchorLeft =
        clip.cropMode === 'left' ? '0%' : clip.cropMode === 'right' ? '100%' : '50%';
      const anchorTx =
        clip.cropMode === 'left' ? '0%' : clip.cropMode === 'right' ? '-100%' : '-50%';

      if (frameFit === 'fit') {
        if (sourceAspect >= stageAspect) {
          return {
            width: '100%',
            height: `${((stageAspect / sourceAspect) * 100).toFixed(4)}%`,
            left: '50%',
            top: '50%',
            transform: 'translate(-50%, -50%)',
          };
        }
        return {
          width: `${((sourceAspect / stageAspect) * 100).toFixed(4)}%`,
          height: '100%',
          left: '50%',
          top: '50%',
          transform: 'translate(-50%, -50%)',
        };
      }

      // Fill mode
      if (sourceAspect >= stageAspect) {
        return {
          width: `${((sourceAspect / stageAspect) * 100).toFixed(4)}%`,
          height: '100%',
          left: anchorLeft,
          top: '50%',
          transform: `translate(${anchorTx}, -50%)`,
        };
      }
      return {
        width: '100%',
        height: `${((stageAspect / sourceAspect) * 100).toFixed(4)}%`,
        left: '50%',
        top: '50%',
        transform: 'translate(-50%, -50%)',
      };
    }, [frameFit, sourceAspect, stageAspect, clip.cropMode]);

    const stageSizeClass = isFullscreen
      ? aspectRatio === '9:16'
        ? 'w-[min(90vw,calc(74vh*9/16),440px)] aspect-[9/16] rounded-2xl border border-white/15 shadow-2xl'
        : 'w-[min(90vw,calc(74vh*3/4),540px)] aspect-[3/4] rounded-2xl border border-white/15 shadow-2xl'
      : `w-full max-w-[340px] ${
          aspectRatio === '9:16' ? 'aspect-[9/16]' : 'aspect-[3/4]'
        } rounded-2xl border border-[#E5E7EB] shadow-sm`;

    const captionStyleClass =
      clip.captionStyle === 'bold'
        ? `font-display font-bold uppercase tracking-tight text-white drop-shadow-[0_2px_6px_rgba(0,0,0,0.95)] ${
            isFullscreen ? 'text-xl sm:text-2xl' : 'text-lg sm:text-xl'
          }`
        : clip.captionStyle === 'minimal'
        ? `font-sans font-medium text-white/95 drop-shadow-[0_1px_4px_rgba(0,0,0,0.9)] ${
            isFullscreen ? 'text-base sm:text-lg' : 'text-sm sm:text-base'
          }`
        : `font-display font-semibold text-white bg-black/75 px-3.5 py-1.5 rounded-lg ${
            isFullscreen ? 'text-lg sm:text-xl' : 'text-base sm:text-[17px]'
          }`;

    return (
      <div
        ref={stageContainerRef}
        className={
          isFullscreen
            ? 'fixed inset-0 z-50 bg-[#090A0D] text-white flex flex-col items-center justify-between p-4 sm:p-6 overflow-y-auto'
            : 'flex flex-col items-center'
        }
      >
        {/* Top Bar: Inline Framing Header OR Fullscreen Theater Header */}
        {isFullscreen ? (
          <div className="w-full max-w-[960px] flex items-center justify-between gap-4 pb-3 shrink-0 flex-wrap">
            <div className="min-w-0 space-y-0.5">
              <h3 className="font-display text-sm sm:text-base font-semibold text-white truncate">
                {clip.title}
              </h3>
              <p className="text-xs text-white/60 font-mono tabular-nums">
                {formatClock(clip.startSeconds)} – {formatClock(clip.endSeconds)} · {aspectRatio} (
                {frameFit === 'fit' ? 'Fit' : 'Fill'})
              </p>
            </div>

            <div className="flex items-center gap-2 shrink-0 flex-wrap">
              <div className="flex items-center gap-1 p-0.5 bg-white/10 rounded-lg">
                {(['fit', 'fill'] as FrameFitMode[]).map((fitMode) => (
                  <button
                    key={fitMode}
                    type="button"
                    onClick={() => onFrameFitChange(fitMode)}
                    className={`px-2.5 py-1 text-xs font-medium capitalize rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      frameFit === fitMode
                        ? 'bg-white text-[#111318]'
                        : 'text-white/70 hover:text-white'
                    }`}
                  >
                    {fitMode}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1 p-0.5 bg-white/10 rounded-lg">
                {(['9:16', '3:4'] as AspectRatioMode[]).map((ratio) => (
                  <button
                    key={ratio}
                    type="button"
                    onClick={() => onAspectRatioChange(ratio)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      aspectRatio === ratio
                        ? 'bg-white text-[#111318]'
                        : 'text-white/70 hover:text-white'
                    }`}
                  >
                    {ratio}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={exitFullscreen}
                className="px-3.5 py-2 text-xs font-medium bg-white/10 hover:bg-white/20 text-white rounded-lg inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
              >
                <Minimize2 className="w-3.5 h-3.5" />
                <span>Exit Full Screen</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="w-full max-w-[340px] flex items-center justify-between gap-2 mb-3">
            <div className="flex items-center gap-1.5 text-xs text-[#6B7280] min-w-0">
              <Smartphone className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate">Vertical Preview</span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <div className="flex items-center gap-0.5 p-0.5 bg-[#F1F2F4] rounded-lg">
                {(['fit', 'fill'] as FrameFitMode[]).map((fitMode) => (
                  <button
                    key={fitMode}
                    type="button"
                    onClick={() => onFrameFitChange(fitMode)}
                    title={
                      fitMode === 'fit'
                        ? 'Fit full frame cleanly inside vertical stage'
                        : 'Crop edge-to-edge to fill frame'
                    }
                    className={`px-2 py-1 text-xs font-medium capitalize rounded-md transition-colors whitespace-nowrap shrink-0 ${
                      frameFit === fitMode
                        ? 'bg-white text-[#111318] shadow-xs'
                        : 'text-[#6B7280] hover:text-[#111318]'
                    }`}
                  >
                    {fitMode}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-0.5 p-0.5 bg-[#F1F2F4] rounded-lg">
                {(['9:16', '3:4'] as AspectRatioMode[]).map((ratio) => (
                  <button
                    key={ratio}
                    type="button"
                    onClick={() => onAspectRatioChange(ratio)}
                    className={`px-2 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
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
          </div>
        )}

        {/* Vertical Phone Stage (Smoothly Morphed Fit <-> Fill, Zero Remount) */}
        <div
          className={`relative ${stageSizeClass} bg-[#0B0C0F] overflow-hidden select-none shrink-0 transition-[width,aspect-ratio] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]`}
        >
          {/* Smoothly fading ambient backdrop behind YouTube video in Fit mode */}
          {!localVideoUrl && (
            <img
              src={`https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`}
              alt=""
              aria-hidden="true"
              referrerPolicy="no-referrer"
              className={`absolute inset-0 w-full h-full object-cover scale-125 blur-2xl pointer-events-none transition-opacity duration-300 ease-out ${
                frameFit === 'fit' && !isCapturing ? 'opacity-45' : 'opacity-0'
              }`}
            />
          )}

          {/* Persistent Animated Video Container (Never Unmounts on Fit <-> Fill) */}
          <div
            ref={stageMediaRef}
            style={mediaBoxStyle}
            className="absolute z-[1] overflow-hidden transition-[width,height,left,top,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] will-change-[width,height,left,transform]"
          >
            {localVideoUrl ? (
              <video
                ref={videoElRef}
                src={localVideoUrl}
                muted={isMuted}
                playsInline
                onLoadedMetadata={(e) => {
                  const vid = e.currentTarget;
                  if (vid.videoWidth > 0 && vid.videoHeight > 0) {
                    setNaturalAspect(vid.videoWidth / vid.videoHeight);
                  }
                }}
                className="w-full h-full object-fill"
              />
            ) : (
              <div className="relative w-full h-full bg-black">
                <div
                  ref={ytHostRef}
                  className="w-full h-full pointer-events-none [&>div]:w-full [&>div]:h-full [&_iframe]:w-full [&_iframe]:h-full"
                />
                {!ytReady && (
                  <img
                    src={`https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`}
                    alt={clip.title}
                    referrerPolicy="no-referrer"
                    className="absolute inset-0 w-full h-full object-cover opacity-90"
                  />
                )}
              </div>
            )}
          </div>

          {/* Measured bottom scrim for 4.5:1+ caption legibility (hidden during clean video capture) */}
          {!isCapturing && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 z-[2] h-44 bg-gradient-to-t from-black/80 via-black/35 to-transparent"
            />
          )}

          {/* Click-to-play overlay */}
          {!isCapturing && (
            <button
              type="button"
              onClick={togglePlay}
              aria-label={isPlaying ? 'Pause clip preview' : 'Play clip preview'}
              className="absolute inset-0 z-[3] w-full h-full flex items-center justify-center group focus-visible:outline-2 focus-visible:outline-[#E11D48]"
            >
              {!isPlaying && (
                <span className="w-12 h-12 rounded-full bg-white/95 text-[#111318] flex items-center justify-center shadow-md transition-transform duration-150 group-hover:scale-105">
                  <Play className="w-5 h-5 fill-current ml-0.5" />
                </span>
              )}
            </button>
          )}

          {/* Stage Full Screen Trigger */}
          {!isCapturing && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleFullscreen();
              }}
              title={isFullscreen ? 'Exit full screen (Esc)' : 'Visualize Short in full screen'}
              aria-label={isFullscreen ? 'Exit full screen' : 'Visualize Short in full screen'}
              className="absolute top-3 right-3 z-10 p-2 rounded-lg bg-black/55 hover:bg-black/80 text-white border border-white/15 transition-colors"
            >
              {isFullscreen ? (
                <Minimize2 className="w-4 h-4" />
              ) : (
                <Maximize2 className="w-4 h-4" />
              )}
            </button>
          )}

          {/* Synced Mobile Captions in Safe Lower-Third Zone */}
          {!isCapturing && showCaptions && activeCaption && (
            <div className="pointer-events-none absolute inset-x-5 bottom-12 z-[4] flex justify-center text-center">
              <p className={`max-w-[92%] leading-snug text-balance ${captionStyleClass}`}>
                {activeCaption.text}
              </p>
            </div>
          )}

          {/* Subtle bottom progress bar */}
          {!isCapturing && (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 z-[4] h-1 bg-white/20">
              <div
                className="h-full bg-[#E11D48] transition-all duration-100"
                style={{ width: `${Math.min(100, (elapsed / clipDuration) * 100)}%` }}
              />
            </div>
          )}
        </div>

        {/* Live Capture Status Strip (outside cropped stage box so never captured) */}
        {isCapturing && captureProgress && (
          <div
            className={`w-full ${
              isFullscreen ? 'max-w-[480px] pt-3' : 'max-w-[340px] mt-3'
            } p-3 bg-[#FFF1F2] border border-[#FECDD3] rounded-xl space-y-2`}
          >
            <div className="flex items-center justify-between gap-2 text-xs text-[#111318]">
              <span className="font-medium truncate">{captureProgress.label}</span>
              <button
                type="button"
                onClick={() => captureAbortRef.current?.()}
                className="text-xs font-medium text-[#E11D48] hover:underline shrink-0"
              >
                Cancel
              </button>
            </div>
            <div className="h-1 w-full bg-[#FFE4E6] rounded-full overflow-hidden">
              <div
                className="h-full bg-[#E11D48] transition-all duration-200"
                style={{ width: `${captureProgress.percent}%` }}
              />
            </div>
          </div>
        )}

        {/* Transport & Scrubber Bar */}
        <div
          className={`w-full ${
            isFullscreen ? 'max-w-[480px] pt-3' : 'max-w-[340px] mt-3'
          } space-y-2.5 shrink-0`}
        >
          <input
            type="range"
            min={0}
            max={clipDuration}
            step={0.1}
            value={elapsed}
            onChange={(e) => handleScrub(Number(e.target.value))}
            aria-label="Scrub clip playback position"
            className={`w-full accent-[#E11D48] h-1.5 rounded-lg cursor-pointer ${
              isFullscreen ? 'bg-white/20' : 'bg-[#E5E7EB]'
            }`}
          />
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={togglePlay}
                className={`p-2 rounded-lg border transition-colors ${
                  isFullscreen
                    ? 'border-white/15 bg-white/10 text-white hover:bg-white/20'
                    : 'border-[#E5E7EB] bg-white text-[#111318] hover:bg-[#F9FAFB]'
                }`}
                aria-label={isPlaying ? 'Pause' : 'Play'}
              >
                {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
              </button>
              <button
                type="button"
                onClick={handleRestart}
                className={`p-2 rounded-lg border transition-colors ${
                  isFullscreen
                    ? 'border-white/15 bg-white/10 text-white hover:bg-white/20'
                    : 'border-[#E5E7EB] bg-white text-[#111318] hover:bg-[#F9FAFB]'
                }`}
                aria-label="Restart segment"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={toggleMute}
                className={`p-2 rounded-lg border transition-colors ${
                  isFullscreen
                    ? 'border-white/15 bg-white/10 text-white hover:bg-white/20'
                    : 'border-[#E5E7EB] bg-white text-[#111318] hover:bg-[#F9FAFB]'
                }`}
                aria-label={isMuted ? 'Unmute' : 'Mute'}
              >
                {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>
              <button
                type="button"
                onClick={() => setShowCaptions((v) => !v)}
                className={`px-2.5 py-2 rounded-lg border text-xs font-medium flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0 ${
                  showCaptions
                    ? isFullscreen
                      ? 'border-white bg-white text-[#111318]'
                      : 'border-[#111318] bg-[#111318] text-white'
                    : isFullscreen
                    ? 'border-white/15 bg-white/10 text-white/75 hover:text-white'
                    : 'border-[#E5E7EB] bg-white text-[#6B7280] hover:text-[#111318]'
                }`}
              >
                <Captions className="w-3.5 h-3.5" />
                <span>{showCaptions ? 'Captions On' : 'Captions Off'}</span>
              </button>
              <button
                type="button"
                onClick={toggleFullscreen}
                className={`p-2 rounded-lg border transition-colors ${
                  isFullscreen
                    ? 'border-white/15 bg-white/10 text-white hover:bg-white/20'
                    : 'border-[#E5E7EB] bg-white text-[#111318] hover:bg-[#F9FAFB]'
                }`}
                title={isFullscreen ? 'Exit full screen' : 'Full screen'}
                aria-label={isFullscreen ? 'Exit full screen' : 'Full screen'}
              >
                {isFullscreen ? (
                  <Minimize2 className="w-4 h-4" />
                ) : (
                  <Maximize2 className="w-4 h-4" />
                )}
              </button>
            </div>

            <span
              className={`font-mono text-xs tabular-nums ${
                isFullscreen ? 'text-white/70' : 'text-[#6B7280]'
              }`}
            >
              {formatClock(elapsed)} / {formatClock(clipDuration)}
            </span>
          </div>
        </div>
      </div>
    );
  }
);

VerticalPlayer.displayName = 'VerticalPlayer';
