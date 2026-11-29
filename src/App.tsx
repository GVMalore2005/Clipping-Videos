import React, { useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut, User } from 'firebase/auth';
import { collection, getDocs, orderBy, query, where } from 'firebase/firestore';
import {
  ArrowUpRight,
  Bookmark,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  FileVideo,
  FolderUp,
  Link2,
  Loader2,
  Scissors,
  Upload,
  WifiOff,
} from 'lucide-react';
import { auth, db, googleProvider } from './lib/firebase';
import {
  deleteProjectCascade,
  ensureUserProfile,
  saveAnalyzedProjectBatch,
  subscribeProjectClips,
  subscribeProjects,
  updateClipEdits,
  updateClipUploadState,
} from './lib/cloudStore';
import {
  AnalyzeYoutubeResponse,
  AspectRatioMode,
  CaptionCue,
  CaptionStyle,
  ClipProject,
  CropMode,
  FrameFitMode,
  ShortClip,
} from './types';
import { formatClock } from './lib/formatters';
import { VerticalPlayer, VerticalPlayerHandle } from './components/VerticalPlayer';
import { ClipEditorPanel } from './components/ClipEditorPanel';
import { CloudLibraryView } from './components/CloudLibraryView';
import { DesktopAppView } from './components/DesktopAppView';
import { useOnlineStatus } from './hooks/useOnlineStatus';
import { usePWAInstall } from './hooks/usePWAInstall';
import { fetchWithRetry, safeParseJson } from './lib/http';
import { uploadAndAnalyzeLocalVideo, uploadSourceInChunks } from './lib/chunkedUpload';
import {
  deleteVideoFromVault,
  getVideoFromVault,
  saveVideoToVault,
} from './lib/mediaVault';

type AppView = 'extractor' | 'queue' | 'library' | 'desktop';
type SourceInputMode = 'youtube' | 'files';

interface LocalBatchItem {
  id: string;
  file: File;
  folderName: string;
  status: 'ready' | 'analyzing' | 'done' | 'error';
  progressPercent?: number;
  phaseLabel?: string;
  error?: string;
  projectId?: string;
  videoId?: string;
}

interface LocalSourceRef {
  localVideoUrl: string;
  sourceFileId: string;
  originalName: string;
}

const VIDEO_EXT_RE = /\.(mp4|mov|webm|mkv|m4v|avi)$/i;

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);

  const isOnline = useOnlineStatus();
  const { isInstallable, isInstalled, install } = usePWAInstall();

  const [view, setView] = useState<AppView>('extractor');
  const [inputMode, setInputMode] = useState<SourceInputMode>('youtube');
  const [youtubeUrl, setYoutubeUrl] = useState('');
  const [showManualTranscript, setShowManualTranscript] = useState(false);
  const [manualTranscript, setManualTranscript] = useState('');
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Local Files & Folders batch state
  const [batchItems, setBatchItems] = useState<LocalBatchItem[]>([]);
  const [isBatchRunning, setIsBatchRunning] = useState(false);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  // Cloud state
  const [cloudProjects, setCloudProjects] = useState<ClipProject[]>([]);
  const [activeProject, setActiveProject] = useState<ClipProject | null>(null);
  const [clips, setClips] = useState<ShortClip[]>([]);
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [aspectRatio, setAspectRatio] = useState<AspectRatioMode>('9:16');
  const [frameFit, setFrameFit] = useState<FrameFitMode>('fit');

  // Map videoId -> local ObjectURL & server sourceFileId for instant playback/MP4 render
  const [localSourcesByVideoId, setLocalSourcesByVideoId] = useState<
    Record<string, LocalSourceRef>
  >({});
  const [capturedSourcesByClipId, setCapturedSourcesByClipId] = useState<
    Record<string, string>
  >({});
  const [isUploadingSource, setIsUploadingSource] = useState(false);
  const [sourceUploadLabel, setSourceUploadLabel] = useState<string | null>(null);
  const playerRef = useRef<VerticalPlayerHandle | null>(null);

  // Track unsaved local extraction if user signs in afterward
  const [pendingLocalAnalysis, setPendingLocalAnalysis] =
    useState<AnalyzeYoutubeResponse | null>(null);

  // Firebase Auth listener
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
      if (nextUser) {
        try {
          await ensureUserProfile(nextUser);
        } catch {
          // Handled via ErrorBoundary / handleFirestoreError if fatal
        }
      } else {
        setCloudProjects([]);
      }
    });
    return () => unsub();
  }, []);

  // Subscribe to user's cloud projects once signed in
  useEffect(() => {
    if (!authReady || !user) return;
    const unsub = subscribeProjects(
      user.uid,
      (projects) => {
        setCloudProjects(projects);
        setActiveProject((prev) => {
          if (prev && projects.some((p) => p.id === prev.id)) {
            return projects.find((p) => p.id === prev.id) || prev;
          }
          return prev || projects[0] || null;
        });
      },
      (err) => {
        setErrorMessage(err.message);
      }
    );
    return () => unsub();
  }, [authReady, user]);

  // Auto-sync any local extraction to cloud right after user signs in
  useEffect(() => {
    if (!user || !pendingLocalAnalysis) return;
    const payload = pendingLocalAnalysis;
    setPendingLocalAnalysis(null);
    saveAnalyzedProjectBatch(user.uid, payload).then(({ projectId }) => {
      setActiveProject({
        ...payload.project,
        id: projectId,
        ownerId: user.uid,
      });
    });
  }, [user, pendingLocalAnalysis]);

  // Subscribe to clips of active cloud project
  useEffect(() => {
    if (!user || !activeProject || activeProject.id.startsWith('local_')) return;
    const unsub = subscribeProjectClips(
      user.uid,
      activeProject.id,
      (nextClips) => {
        const sorted = [...nextClips].sort((a, b) => {
          const rank = { upload_now: 0, strong_short: 1, optional_cut: 2 };
          return rank[a.uploadRecommendation] - rank[b.uploadRecommendation];
        });
        setClips(sorted);
        setSelectedClipId((prevId) =>
          prevId && sorted.some((c) => c.id === prevId)
            ? prevId
            : sorted[0]?.id || null
        );
      },
      (err) => {
        setErrorMessage(err.message);
      }
    );
    return () => unsub();
  }, [user, activeProject?.id]);

  // Rehydrate large local video playback automatically from OPFS/IndexedDB vault
  useEffect(() => {
    if (!activeProject || !activeProject.youtubeUrl.startsWith('local://')) return;
    if (localSourcesByVideoId[activeProject.videoId]?.localVideoUrl) return;

    let cancelled = false;
    getVideoFromVault(activeProject.videoId).then((vaultFile) => {
      if (cancelled || !vaultFile) return;
      const objectUrl = URL.createObjectURL(vaultFile);
      setLocalSourcesByVideoId((prev) => {
        if (prev[activeProject.videoId]?.localVideoUrl) {
          URL.revokeObjectURL(objectUrl);
          return prev;
        }
        return {
          ...prev,
          [activeProject.videoId]: {
            localVideoUrl: objectUrl,
            sourceFileId: '',
            originalName: vaultFile.name,
          },
        };
      });
    });

    return () => {
      cancelled = true;
    };
  }, [activeProject?.videoId, activeProject?.youtubeUrl, localSourcesByVideoId]);

  const activeClip = useMemo(
    () => clips.find((c) => c.id === selectedClipId) || clips[0] || null,
    [clips, selectedClipId]
  );

  const activeLocalSource = useMemo(
    () => (activeProject ? localSourcesByVideoId[activeProject.videoId] || null : null),
    [activeProject, localSourcesByVideoId]
  );

  const queuedClips = useMemo(
    () => clips.filter((c) => c.isSavedForUpload || c.uploadRecommendation === 'upload_now'),
    [clips]
  );

  const handleSignIn = async () => {
    setErrorMessage(null);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google sign-in was cancelled.';
      if (!msg.includes('popup-closed-by-user')) {
        setErrorMessage(msg);
      }
    }
  };

  const handleSignOut = async () => {
    await signOut(auth);
    setActiveProject(null);
    setClips([]);
    setSelectedClipId(null);
  };

  const applyAnalyzedResult = async (
    data: AnalyzeYoutubeResponse,
    localObjectUrl?: string,
    localFile?: File
  ): Promise<{ projectId: string; videoId: string }> => {
    if (localFile) {
      await saveVideoToVault(data.project.videoId, localFile).catch(() => {});
    }

    if (localObjectUrl && data.sourceFileId) {
      setLocalSourcesByVideoId((prev) => ({
        ...prev,
        [data.project.videoId]: {
          localVideoUrl: localObjectUrl,
          sourceFileId: data.sourceFileId!,
          originalName: data.originalName || data.project.title,
        },
      }));
    }

    if (user) {
      const { projectId } = await saveAnalyzedProjectBatch(user.uid, data);
      setActiveProject({
        ...data.project,
        id: projectId,
        ownerId: user.uid,
      });
      return { projectId, videoId: data.project.videoId };
    } else {
      const localProjId = `local_${Date.now()}`;
      const localProject: ClipProject = {
        ...data.project,
        id: localProjId,
        ownerId: 'local',
      };
      const localClips: ShortClip[] = data.clips.map((c, idx) => ({
        ...c,
        id: `local_clip_${idx}_${Date.now()}`,
        projectId: localProjId,
        ownerId: 'local',
      }));
      setPendingLocalAnalysis(data);
      setActiveProject(localProject);
      setClips(localClips);
      setSelectedClipId(localClips[0]?.id || null);
      return { projectId: localProjId, videoId: data.project.videoId };
    }
  };

  const handleExtractYoutube = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = youtubeUrl.trim();
    if (!trimmed) {
      setErrorMessage('Paste a YouTube video link to extract Shorts.');
      return;
    }

    setIsAnalyzing(true);
    setErrorMessage(null);

    try {
      const res = await fetchWithRetry(
        '/api/analyze-youtube',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            youtubeUrl: trimmed,
            manualTranscript: manualTranscript.trim() || undefined,
          }),
        },
        { retries: 2 }
      );

      const data = await safeParseJson<AnalyzeYoutubeResponse & { error?: string }>(res);
      if (!res.ok) {
        throw new Error(data.error || 'Could not extract segments from this YouTube URL.');
      }

      await applyAnalyzedResult(data);
      setView('extractor');
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : 'Unexpected error analyzing YouTube link.'
      );
    } finally {
      setIsAnalyzing(false);
    }
  };

  const addLocalFiles = (fileList: FileList | File[]) => {
    const valid = Array.from(fileList).filter(
      (f) => f.type.startsWith('video/') || VIDEO_EXT_RE.test(f.name)
    );
    if (valid.length === 0) {
      setErrorMessage('No supported video files (.mp4, .mov, .webm, .mkv) were found.');
      return;
    }
    setErrorMessage(null);
    const items: LocalBatchItem[] = valid.map((file, idx) => {
      const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || '';
      const folderName = rel.includes('/') ? rel.split('/')[0] : 'Local Files';
      return {
        id: `batch_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
        file,
        folderName,
        status: 'ready',
      };
    });
    setBatchItems((prev) => [...prev, ...items]);
  };

  const processSingleBatchItem = async (item: LocalBatchItem) => {
    setBatchItems((prev) =>
      prev.map((b) =>
        b.id === item.id
          ? {
              ...b,
              status: 'analyzing',
              error: undefined,
              progressPercent: 1,
              phaseLabel: 'Preparing chunked upload...',
            }
          : b
      )
    );
    try {
      const data = await uploadAndAnalyzeLocalVideo(item.file, item.folderName, (prog) => {
        setBatchItems((prev) =>
          prev.map((b) =>
            b.id === item.id
              ? {
                  ...b,
                  progressPercent: prog.percent,
                  phaseLabel: prog.label,
                }
              : b
          )
        );
      });

      const objectUrl = URL.createObjectURL(item.file);
      const saved = await applyAnalyzedResult(data, objectUrl, item.file);

      setBatchItems((prev) =>
        prev.map((b) =>
          b.id === item.id
            ? {
                ...b,
                status: 'done',
                progressPercent: 100,
                phaseLabel: 'Ready',
                projectId: saved.projectId,
                videoId: saved.videoId,
              }
            : b
        )
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to extract clips.';
      setBatchItems((prev) =>
        prev.map((b) =>
          b.id === item.id
            ? { ...b, status: 'error', progressPercent: undefined, phaseLabel: undefined, error: msg }
            : b
        )
      );
    }
  };

  const handleExtractAllBatch = async () => {
    const pending = batchItems.filter((b) => b.status === 'ready' || b.status === 'error');
    if (pending.length === 0) return;
    setIsBatchRunning(true);
    setErrorMessage(null);
    for (const item of pending) {
      await processSingleBatchItem(item);
    }
    setIsBatchRunning(false);
  };

  const handleSaveClipEdits = async (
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
  ) => {
    if (user && activeProject && !activeProject.id.startsWith('local_')) {
      await updateClipEdits(activeProject.id, clipId, updates);
    } else {
      setClips((prev) =>
        prev.map((c) => (c.id === clipId ? { ...c, ...updates } : c))
      );
    }
  };

  const handleToggleQueue = async (clip: ShortClip) => {
    const nextQueued = !clip.isSavedForUpload;
    if (user && activeProject && !activeProject.id.startsWith('local_')) {
      await updateClipUploadState(
        activeProject.id,
        clip.id,
        nextQueued,
        clip.isUploaded
      );
    } else {
      setClips((prev) =>
        prev.map((c) =>
          c.id === clip.id ? { ...c, isSavedForUpload: nextQueued } : c
        )
      );
    }
  };

  const handleToggleUploaded = async (clip: ShortClip) => {
    const nextUploaded = !clip.isUploaded;
    if (user && activeProject && !activeProject.id.startsWith('local_')) {
      await updateClipUploadState(
        activeProject.id,
        clip.id,
        clip.isSavedForUpload,
        nextUploaded
      );
    } else {
      setClips((prev) =>
        prev.map((c) =>
          c.id === clip.id ? { ...c, isUploaded: nextUploaded } : c
        )
      );
    }
  };

  const ensureServerSource = async (videoId: string): Promise<string | null> => {
    const existing = localSourcesByVideoId[videoId];
    if (existing?.sourceFileId) {
      const checkRes = await fetchWithRetry(`/api/source-exists/${existing.sourceFileId}`).catch(
        () => null
      );
      if (checkRes && checkRes.ok) {
        const status = await safeParseJson<{ exists: boolean }>(checkRes).catch(() => ({
          exists: false,
        }));
        if (status.exists) return existing.sourceFileId;
      }
    }

    const vaultFile = await getVideoFromVault(videoId);
    if (!vaultFile) return existing?.sourceFileId || null;

    setIsUploadingSource(true);
    setSourceUploadLabel(`Syncing ${vaultFile.name} for MP4 render...`);
    try {
      const uploaded = await uploadSourceInChunks(vaultFile, (prog) => {
        setSourceUploadLabel(prog.label);
      });
      const nextUrl = existing?.localVideoUrl || URL.createObjectURL(vaultFile);
      setLocalSourcesByVideoId((prev) => ({
        ...prev,
        [videoId]: {
          localVideoUrl: nextUrl,
          sourceFileId: uploaded.sourceFileId,
          originalName: uploaded.originalName,
        },
      }));
      return uploaded.sourceFileId;
    } finally {
      setIsUploadingSource(false);
      setSourceUploadLabel(null);
    }
  };

  const handleCaptureLivePreview = async (clip: ShortClip): Promise<string | null> => {
    if (!playerRef.current) return null;
    const existingId = capturedSourcesByClipId[clip.id];
    if (existingId) {
      const checkRes = await fetchWithRetry(`/api/source-exists/${existingId}`).catch(
        () => null
      );
      if (checkRes && checkRes.ok) {
        const status = await safeParseJson<{ exists: boolean }>(checkRes).catch(() => ({
          exists: false,
        }));
        if (status.exists) return existingId;
      }
    }

    const recordedFile = await playerRef.current.capturePreviewSegment((label) => {
      setSourceUploadLabel(label);
    });

    setIsUploadingSource(true);
    setSourceUploadLabel('Uploading captured clip for 60fps MP4 encoding...');
    try {
      const uploaded = await uploadSourceInChunks(recordedFile, (prog) => {
        setSourceUploadLabel(prog.label);
      });
      setCapturedSourcesByClipId((prev) => ({
        ...prev,
        [clip.id]: uploaded.sourceFileId,
      }));
      return uploaded.sourceFileId;
    } finally {
      setIsUploadingSource(false);
      setSourceUploadLabel(null);
    }
  };

  const handleUploadSourceFile = async (file: File) => {
    if (!activeProject) return;
    setIsUploadingSource(true);
    setSourceUploadLabel(`Preparing ${file.name}...`);
    setErrorMessage(null);
    try {
      await saveVideoToVault(activeProject.videoId, file).catch(() => {});
      const data = await uploadSourceInChunks(file, (prog) => {
        setSourceUploadLabel(prog.label);
      });
      const oldUrl = localSourcesByVideoId[activeProject.videoId]?.localVideoUrl;
      if (oldUrl) URL.revokeObjectURL(oldUrl);
      setLocalSourcesByVideoId((prev) => ({
        ...prev,
        [activeProject.videoId]: {
          localVideoUrl: URL.createObjectURL(file),
          sourceFileId: data.sourceFileId,
          originalName: data.originalName || file.name,
        },
      }));
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Source upload failed.');
    } finally {
      setIsUploadingSource(false);
      setSourceUploadLabel(null);
    }
  };

  const handleOpenProject = (project: ClipProject) => {
    setActiveProject(project);
    setSelectedClipId(null);
    setView('extractor');
  };

  const handleDownloadProjectClip = async (project: ClipProject) => {
    if (!user) return;
    const snap = await getDocs(
      query(
        collection(db, 'projects', project.id, 'clips'),
        where('ownerId', '==', user.uid),
        orderBy('startSeconds', 'asc')
      )
    );
    const folderClips = snap.docs.map((d) => d.data() as ShortClip);
    if (folderClips.length === 0) {
      throw new Error('This folder has no clips yet.');
    }
    const sorted = [...folderClips].sort((a, b) => {
      const rank = { upload_now: 0, strong_short: 1, optional_cut: 2 };
      return rank[a.uploadRecommendation] - rank[b.uploadRecommendation];
    });
    const topClip = sorted[0];
    const resolvedSourceFileId = await ensureServerSource(project.videoId);

    if (project.youtubeUrl.startsWith('local://') && !resolvedSourceFileId) {
      setActiveProject(project);
      setSelectedClipId(topClip.id);
      setView('extractor');
      throw new Error(
        'Original file not cached on this device. Attach the source video in Export & Upload to render MP4.'
      );
    }

    const capturedClipSource = capturedSourcesByClipId[topClip.id];
    const effectiveSourceId = capturedClipSource || resolvedSourceFileId;
    const isPreTrimmed = Boolean(capturedClipSource);
    const clipDur = Math.max(3, topClip.endSeconds - topClip.startSeconds);

    const res = await fetchWithRetry(
      '/api/render-clip',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoId: project.videoId,
          sourceFileId: effectiveSourceId || undefined,
          startSeconds: isPreTrimmed ? 0 : topClip.startSeconds,
          endSeconds: isPreTrimmed ? clipDur : topClip.endSeconds,
          cropMode: topClip.cropMode,
          aspectRatio,
          frameFit,
          burnCaptions: true,
          captionStyle: topClip.captionStyle,
          captions: topClip.captions,
          title: topClip.title,
        }),
      },
      { retries: 1 }
    );

    if (!res.ok) {
      const errData = await safeParseJson<{ code?: string; error?: string }>(res);
      if (errData.code === 'MISSING_LOCAL_SOURCE') {
        setActiveProject(project);
        setSelectedClipId(topClip.id);
        setView('extractor');
        throw new Error(
          errData.error ||
            'Original video file is not cached on this device. Re-attach the source video in Export & Upload to render MP4.'
        );
      }
      if (errData.code === 'NEEDS_LIVE_CAPTURE') {
        setActiveProject(project);
        setSelectedClipId(topClip.id);
        setView('extractor');
        throw new Error(
          errData.error ||
            'Opened this clip in the preview studio—click Download Clip there to capture live video playback.'
        );
      }
      throw new Error(errData.error || 'Could not render clip MP4.');
    }

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const slug =
      topClip.title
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

  const handleDeleteProject = async (projectId: string) => {
    if (!user) return;
    const target = cloudProjects.find((p) => p.id === projectId);
    await deleteProjectCascade(user.uid, projectId);
    if (target) {
      await deleteVideoFromVault(target.videoId);
    }
    if (activeProject?.id === projectId) {
      setActiveProject(null);
      setClips([]);
      setSelectedClipId(null);
    }
  };

  return (
    <div className="min-h-screen bg-[#FAFAFA] text-[#111318] flex flex-col">
      {/* Three-Zone Top Bar Contract */}
      <header className="bg-white border-b border-[#E5E7EB] sticky top-0 z-30">
        <div className="max-w-[1200px] mx-auto px-6 h-16 flex items-center justify-between gap-8">
          <button
            type="button"
            onClick={() => setView('extractor')}
            className="font-display text-lg font-bold tracking-tight text-[#111318] whitespace-nowrap shrink-0"
          >
            Cutline
          </button>

          <nav className="flex items-center gap-6 text-sm font-medium overflow-x-auto">
            <button
              type="button"
              onClick={() => setView('extractor')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                view === 'extractor'
                  ? 'text-[#111318] underline underline-offset-8 decoration-2 decoration-[#E11D48]'
                  : 'text-[#6B7280] hover:text-[#111318]'
              }`}
            >
              Extractor
            </button>
            <button
              type="button"
              onClick={() => setView('queue')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                view === 'queue'
                  ? 'text-[#111318] underline underline-offset-8 decoration-2 decoration-[#E11D48]'
                  : 'text-[#6B7280] hover:text-[#111318]'
              }`}
            >
              Upload Queue
            </button>
            <button
              type="button"
              onClick={() => setView('library')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                view === 'library'
                  ? 'text-[#111318] underline underline-offset-8 decoration-2 decoration-[#E11D48]'
                  : 'text-[#6B7280] hover:text-[#111318]'
              }`}
            >
              Cloud Library
            </button>
            <button
              type="button"
              onClick={() => setView('desktop')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                view === 'desktop'
                  ? 'text-[#111318] underline underline-offset-8 decoration-2 decoration-[#E11D48]'
                  : 'text-[#6B7280] hover:text-[#111318]'
              }`}
            >
              Desktop App
            </button>
          </nav>

          <div className="shrink-0">
            {user ? (
              <button
                type="button"
                onClick={handleSignOut}
                className="px-4 py-2 text-xs font-medium border border-[#E5E7EB] bg-white text-[#111318] rounded-lg hover:bg-[#F9FAFB] transition-colors whitespace-nowrap shrink-0"
              >
                Sign Out
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSignIn}
                className="px-4 py-2 text-xs font-medium bg-[#111318] text-white rounded-lg hover:bg-[#272A34] transition-colors whitespace-nowrap shrink-0"
              >
                Sign in with Google
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Main Content Container */}
      <main className="flex-1 max-w-[1200px] w-full mx-auto px-6 py-8 space-y-8">
        {/* Offline Mode Indicator */}
        {!isOnline && (
          <div className="bg-white border border-[#F59E0B] rounded-xl px-4 py-3 flex items-center gap-2.5 text-xs text-[#92400E]">
            <WifiOff className="w-4 h-4 text-[#D97706] shrink-0" />
            <span>Offline Mode — Cached studio interface is active. Reconnect to extract new clips or sync cloud storage.</span>
          </div>
        )}

        {/* Global Error Banner */}
        {errorMessage && (
          <div className="bg-white border border-[#FCA5A5] rounded-xl px-4 py-3 flex items-center justify-between gap-4 text-xs text-[#DC2626]">
            <span>{errorMessage}</span>
            <button
              type="button"
              onClick={() => setErrorMessage(null)}
              className="font-medium text-[#111318] hover:underline whitespace-nowrap shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        {view === 'extractor' && (
          <>
            {/* Minimalist Input Section: YouTube URL or Files & Folders */}
            <section className="space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
                <div className="max-w-2xl space-y-2">
                  <h1 className="font-display text-2xl sm:text-3xl font-semibold tracking-tight text-[#111318] text-balance">
                    Extract vertical Shorts from links, files, or folders.
                  </h1>
                  <p className="text-sm text-[#6B7280] leading-relaxed">
                    Isolate high-retention moments, review which clips to upload first, edit synced captions, and download clean 9:16 MP4 video with zero watermarks.
                  </p>
                </div>

                {/* Source Mode Switch & Install Action */}
                <div className="flex items-center gap-3 shrink-0 flex-wrap">
                  {isInstallable && !isInstalled && (
                    <button
                      type="button"
                      onClick={() => install()}
                      className="px-3 py-1.5 text-xs font-medium border border-[#E5E7EB] bg-white text-[#111318] rounded-lg hover:bg-[#F9FAFB] inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Install App</span>
                    </button>
                  )}
                  <div className="flex items-center gap-1 p-1 bg-[#F1F2F4] rounded-lg">
                    <button
                      type="button"
                      onClick={() => setInputMode('youtube')}
                      className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                        inputMode === 'youtube'
                          ? 'bg-white text-[#111318] shadow-xs'
                          : 'text-[#6B7280] hover:text-[#111318]'
                      }`}
                    >
                      YouTube URL
                    </button>
                    <button
                      type="button"
                      onClick={() => setInputMode('files')}
                      className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                        inputMode === 'files'
                          ? 'bg-white text-[#111318] shadow-xs'
                          : 'text-[#6B7280] hover:text-[#111318]'
                      }`}
                    >
                      Files & Folders
                    </button>
                  </div>
                </div>
              </div>

              {inputMode === 'youtube' ? (
                <form onSubmit={handleExtractYoutube} className="space-y-3">
                  <div className="flex flex-col sm:flex-row gap-3">
                    <div className="relative flex-1">
                      <Link2 className="w-4 h-4 text-[#9CA3AF] absolute left-3.5 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={youtubeUrl}
                        onChange={(e) => setYoutubeUrl(e.target.value)}
                        placeholder="https://www.youtube.com/watch?v=..."
                        aria-label="YouTube video URL"
                        className="w-full pl-10 pr-4 py-3 text-sm bg-white border border-[#E5E7EB] rounded-xl focus:outline-none focus:border-[#111318]"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={isAnalyzing}
                      className="px-6 py-3 text-sm font-medium bg-[#E11D48] text-white rounded-xl hover:bg-[#BE123C] disabled:opacity-60 inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0"
                    >
                      {isAnalyzing ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Extracting Shorts...</span>
                        </>
                      ) : (
                        <>
                          <Scissors className="w-4 h-4" />
                          <span>Extract Shorts</span>
                        </>
                      )}
                    </button>
                  </div>

                  <div className="flex items-center justify-between gap-4 flex-wrap text-xs text-[#6B7280]">
                    <div className="flex items-center gap-3 flex-wrap">
                      <button
                        type="button"
                        onClick={() =>
                          setYoutubeUrl('https://www.youtube.com/watch?v=jNQXAC9IVRw')
                        }
                        className="hover:text-[#111318] underline underline-offset-4"
                      >
                        Try sample link
                      </button>
                      <span aria-hidden="true">·</span>
                      <button
                        type="button"
                        onClick={() => setShowManualTranscript((v) => !v)}
                        className="inline-flex items-center gap-1 hover:text-[#111318]"
                      >
                        <span>Optional transcript override</span>
                        {showManualTranscript ? (
                          <ChevronUp className="w-3.5 h-3.5" />
                        ) : (
                          <ChevronDown className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>

                    {!user && (
                      <button
                        type="button"
                        onClick={handleSignIn}
                        className="hover:text-[#111318] underline underline-offset-4"
                      >
                        Sign in with Google to save clips to cloud
                      </button>
                    )}
                  </div>

                  {showManualTranscript && (
                    <textarea
                      rows={4}
                      value={manualTranscript}
                      onChange={(e) => setManualTranscript(e.target.value)}
                      placeholder="Optional: Paste timestamped transcript or script notes for unlisted videos..."
                      className="w-full p-3 text-xs bg-white border border-[#E5E7EB] rounded-xl focus:outline-none focus:border-[#111318]"
                    />
                  )}
                </form>
              ) : (
                <div className="space-y-4">
                  {/* Files & Folders Dropzone */}
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setIsDraggingFiles(true);
                    }}
                    onDragLeave={() => setIsDraggingFiles(false)}
                    onDrop={(e) => {
                      e.preventDefault();
                      setIsDraggingFiles(false);
                      if (e.dataTransfer.files?.length) {
                        addLocalFiles(e.dataTransfer.files);
                      }
                    }}
                    className={`bg-white border border-dashed rounded-2xl p-6 transition-colors flex flex-col sm:flex-row items-center justify-between gap-4 ${
                      isDraggingFiles ? 'border-[#E11D48] bg-[#FFF1F2]/40' : 'border-[#D1D5DB]'
                    }`}
                  >
                    <div className="flex items-center gap-4">
                      <div className="w-11 h-11 rounded-xl bg-[#F4F5F7] text-[#111318] flex items-center justify-center shrink-0">
                        <FolderUp className="w-5 h-5" />
                      </div>
                      <div className="space-y-0.5">
                        <p className="font-display text-sm font-semibold text-[#111318]">
                          Upload videos from files or entire folders
                        </p>
                        <p className="text-xs text-[#6B7280]">
                          Supports large MP4, MOV, WebM, and MKV files (multi-GB via 4 MB chunked streaming + local OPFS/IndexedDB vault).
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0 flex-wrap">
                      <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        accept="video/*,.mp4,.mov,.webm,.mkv,.m4v"
                        className="hidden"
                        onChange={(e) => {
                          if (e.target.files) addLocalFiles(e.target.files);
                          e.target.value = '';
                        }}
                      />
                      <input
                        ref={folderInputRef}
                        type="file"
                        multiple
                        {...({ webkitdirectory: '', directory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
                        className="hidden"
                        onChange={(e) => {
                          if (e.target.files) addLocalFiles(e.target.files);
                          e.target.value = '';
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => fileInputRef.current?.click()}
                        className="px-4 py-2 text-xs font-medium bg-white border border-[#E5E7EB] text-[#111318] rounded-lg hover:bg-[#F9FAFB] inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        <span>Select Files</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => folderInputRef.current?.click()}
                        className="px-4 py-2 text-xs font-medium bg-[#111318] text-white rounded-lg hover:bg-[#272A34] inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                      >
                        <FolderUp className="w-3.5 h-3.5" />
                        <span>Select Folder</span>
                      </button>
                    </div>
                  </div>

                  {/* Discovered Files / Folder Batch Queue */}
                  {batchItems.length > 0 && (
                    <div className="bg-white border border-[#E5E7EB] rounded-2xl overflow-hidden">
                      <div className="px-5 py-3 border-b border-[#E5E7EB] flex items-center justify-between gap-4">
                        <span className="text-xs font-medium text-[#111318] tabular-nums">
                          {batchItems.length} video {batchItems.length === 1 ? 'file' : 'files'} queued
                        </span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setBatchItems([])}
                            className="px-2.5 py-1.5 text-xs text-[#6B7280] hover:text-[#111318]"
                          >
                            Clear
                          </button>
                          <button
                            type="button"
                            disabled={isBatchRunning}
                            onClick={handleExtractAllBatch}
                            className="px-4 py-1.5 text-xs font-medium bg-[#E11D48] text-white rounded-lg hover:bg-[#BE123C] disabled:opacity-60 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                          >
                            {isBatchRunning ? (
                              <>
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                <span>Processing Folder...</span>
                              </>
                            ) : (
                              <>
                                <Scissors className="w-3.5 h-3.5" />
                                <span>Extract All Videos</span>
                              </>
                            )}
                          </button>
                        </div>
                      </div>

                      <div className="divide-y divide-[#E5E7EB] max-h-72 overflow-y-auto">
                        {batchItems.map((item) => (
                          <div key={item.id} className="px-5 py-3 space-y-2">
                            <div className="flex items-center justify-between gap-4">
                              <div className="flex items-center gap-3 min-w-0">
                                <FileVideo className="w-4 h-4 text-[#6B7280] shrink-0" />
                                <div className="min-w-0">
                                  <p className="text-xs font-medium text-[#111318] truncate">
                                    {item.file.name}
                                  </p>
                                  <p className="text-[11px] text-[#6B7280] tabular-nums">
                                    {item.folderName} · {(item.file.size / (1024 * 1024)).toFixed(1)} MB
                                    {item.phaseLabel ? ` · ${item.phaseLabel}` : ''}
                                    {item.error ? ` · ${item.error}` : ''}
                                  </p>
                                </div>
                              </div>

                              <div className="shrink-0">
                                {item.status === 'analyzing' ? (
                                  <span className="inline-flex items-center gap-1.5 text-xs text-[#6B7280] tabular-nums">
                                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    <span>{item.progressPercent ?? 0}%</span>
                                  </span>
                                ) : item.status === 'done' ? (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const match = cloudProjects.find(
                                        (p) => p.id === item.projectId
                                      );
                                      if (match) handleOpenProject(match);
                                    }}
                                    className="px-3 py-1 text-xs font-medium text-[#16A34A] border border-[#16A34A]/30 bg-[#16A34A]/5 rounded-lg whitespace-nowrap"
                                  >
                                    Extracted
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={isBatchRunning}
                                    onClick={() => processSingleBatchItem(item)}
                                    className="px-3 py-1 text-xs font-medium border border-[#E5E7EB] bg-white text-[#111318] rounded-lg hover:bg-[#F9FAFB] whitespace-nowrap"
                                  >
                                    {item.status === 'error' ? 'Retry' : 'Extract'}
                                  </button>
                                )}
                              </div>
                            </div>

                            {item.status === 'analyzing' && (
                              <div className="h-1 w-full bg-[#F1F2F4] rounded-full overflow-hidden">
                                <div
                                  className="h-full bg-[#E11D48] transition-all duration-200"
                                  style={{ width: `${Math.max(4, item.progressPercent ?? 4)}%` }}
                                />
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* Studio Workspace */}
            {activeProject && activeClip ? (
              <section className="space-y-4 pt-2 border-t border-[#E5E7EB]">
                {/* Active Source Context Strip */}
                <div className="flex items-center justify-between gap-4 flex-wrap">
                  <div className="min-w-0 space-y-0.5">
                    <h2 className="font-display text-base font-semibold text-[#111318] truncate">
                      {activeProject.title}
                    </h2>
                    <div className="flex items-center gap-2 text-xs text-[#6B7280] flex-wrap">
                      <span>{activeProject.channelName}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {formatClock(activeProject.durationSeconds)}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {activeProject.transcriptSource === 'youtube_captions'
                          ? 'Timed YouTube captions'
                          : activeProject.transcriptSource === 'local_audio'
                          ? 'Local video audio transcript'
                          : activeProject.transcriptSource === 'manual_transcript'
                          ? 'Creator transcript'
                          : 'AI URL context'}
                      </span>
                    </div>
                  </div>
                </div>

                {/* 2-Column Studio Grid: 9:16 Mobile Player + Clip Inspector */}
                <div className="grid grid-cols-1 lg:grid-cols-[360px_1fr] gap-8 items-start">
                  <VerticalPlayer
                    ref={playerRef}
                    videoId={activeProject.videoId}
                    clip={activeClip}
                    localVideoUrl={activeLocalSource?.localVideoUrl || null}
                    aspectRatio={aspectRatio}
                    onAspectRatioChange={setAspectRatio}
                    frameFit={frameFit}
                    onFrameFitChange={setFrameFit}
                  />

                  <ClipEditorPanel
                    videoId={activeProject.videoId}
                    projectDuration={activeProject.durationSeconds}
                    aspectRatio={aspectRatio}
                    frameFit={frameFit}
                    clips={clips}
                    activeClip={activeClip}
                    sourceFileId={activeLocalSource?.sourceFileId || null}
                    capturedSourceFileId={capturedSourcesByClipId[activeClip.id] || null}
                    sourceFileName={activeLocalSource?.originalName || null}
                    isUploadingSource={isUploadingSource}
                    sourceUploadLabel={sourceUploadLabel}
                    onSelectClip={setSelectedClipId}
                    onSaveEdits={handleSaveClipEdits}
                    onToggleQueue={handleToggleQueue}
                    onToggleUploaded={handleToggleUploaded}
                    onUploadSourceFile={handleUploadSourceFile}
                    onEnsureServerSource={ensureServerSource}
                    onCaptureLivePreview={handleCaptureLivePreview}
                  />
                </div>
              </section>
            ) : (
              <section className="bg-white border border-[#E5E7EB] rounded-2xl p-10 text-center space-y-3">
                <p className="font-display text-base font-semibold text-[#111318]">
                  Ready for your first YouTube URL or local video folder
                </p>
                <p className="text-sm text-[#6B7280] max-w-md mx-auto">
                  Paste a YouTube link or switch to Files & Folders above to automatically extract high-retention segments, generate mobile-ready captions, and download clean 9:16 Shorts.
                </p>
              </section>
            )}
          </>
        )}

        {/* Upload Queue View */}
        {view === 'queue' && (
          <section className="bg-white border border-[#E5E7EB] rounded-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-[#E5E7EB] flex items-center justify-between gap-4">
              <div>
                <h1 className="font-display text-base font-semibold text-[#111318]">
                  Recommended Upload Queue
                </h1>
                <p className="text-xs text-[#6B7280]">
                  Priority clips selected for publishing in 9:16 vertical format.
                </p>
              </div>
              <span className="font-mono text-xs text-[#6B7280] tabular-nums">
                {queuedClips.length} queued
              </span>
            </div>

            {queuedClips.length === 0 ? (
              <div className="p-10 text-center space-y-3">
                <p className="text-sm text-[#6B7280]">
                  No clips queued yet. Extract a video and mark your best cuts with Queue.
                </p>
                <button
                  type="button"
                  onClick={() => setView('extractor')}
                  className="px-4 py-2 text-xs font-medium bg-[#111318] text-white rounded-lg hover:bg-[#272A34] transition-colors whitespace-nowrap"
                >
                  Open Extractor
                </button>
              </div>
            ) : (
              <div className="divide-y divide-[#E5E7EB]">
                {queuedClips.map((clip) => (
                  <div
                    key={clip.id}
                    className="p-5 flex items-center justify-between gap-4 flex-wrap"
                  >
                    <div className="space-y-1 min-w-0 flex-1">
                      <div className="flex items-center gap-2 text-xs text-[#6B7280]">
                        <span className="inline-flex items-center gap-1 font-medium text-[#16A34A]">
                          <ArrowUpRight className="w-3.5 h-3.5" />
                          <span>
                            {clip.uploadRecommendation === 'upload_now'
                              ? 'Upload Now'
                              : 'Queued'}
                          </span>
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">
                          {formatClock(clip.startSeconds)}–{formatClock(clip.endSeconds)}
                        </span>
                      </div>
                      <h3 className="font-display text-sm font-semibold text-[#111318]">
                        {clip.title}
                      </h3>
                      <p className="text-xs text-[#6B7280]">{clip.uploadReason}</p>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedClipId(clip.id);
                          setView('extractor');
                        }}
                        className="px-3 py-1.5 text-xs font-medium border border-[#E5E7EB] bg-white text-[#111318] rounded-lg hover:bg-[#F9FAFB] whitespace-nowrap"
                      >
                        Preview & Export
                      </button>
                      <button
                        type="button"
                        onClick={() => handleToggleQueue(clip)}
                        className="px-3 py-1.5 text-xs font-medium border border-[#E5E7EB] bg-white text-[#6B7280] hover:text-[#111318] rounded-lg inline-flex items-center gap-1 whitespace-nowrap"
                      >
                        <Bookmark className="w-3.5 h-3.5" />
                        <span>{clip.isSavedForUpload ? 'Remove' : 'Queue'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleToggleUploaded(clip)}
                        className={`px-3 py-1.5 text-xs font-medium rounded-lg border inline-flex items-center gap-1 whitespace-nowrap ${
                          clip.isUploaded
                            ? 'border-[#16A34A] bg-[#16A34A]/10 text-[#16A34A]'
                            : 'border-[#E5E7EB] bg-white text-[#111318]'
                        }`}
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>{clip.isUploaded ? 'Uploaded' : 'Mark Uploaded'}</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* Cloud Library View */}
        {view === 'library' && (
          <CloudLibraryView
            projects={cloudProjects}
            activeProjectId={activeProject?.id || null}
            isSignedIn={Boolean(user)}
            onSignIn={handleSignIn}
            onOpenProject={handleOpenProject}
            onDownloadProjectClip={handleDownloadProjectClip}
            onDeleteProject={handleDeleteProject}
            onStartNew={() => setView('extractor')}
          />
        )}

        {/* Personal Downloadable & Desktop App View */}
        {view === 'desktop' && <DesktopAppView />}
      </main>
    </div>
  );
}
