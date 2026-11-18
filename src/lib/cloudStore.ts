import { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  AnalyzeYoutubeResponse,
  CaptionCue,
  CaptionStyle,
  ClipProject,
  CropMode,
  FIELD_LIMITS,
  ShortClip,
} from '../types';
import { db, handleFirestoreError, OperationType } from './firebase';

function makeId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now()}_${rand}`.replace(/[^a-zA-Z0-9_-]/g, '');
}

function sanitizeCaptions(captions: CaptionCue[], maxDuration: number): CaptionCue[] {
  return captions
    .slice(0, FIELD_LIMITS.MAX_CAPTIONS)
    .map((c) => {
      const startOffset = Math.max(0, Math.min(maxDuration, Number(c.startOffset) || 0));
      const endOffset = Math.max(startOffset, Math.min(maxDuration, Number(c.endOffset) || startOffset + 1));
      return {
        startOffset: Number(startOffset.toFixed(2)),
        endOffset: Number(endOffset.toFixed(2)),
        text: String(c.text || '').trim().slice(0, FIELD_LIMITS.CAPTION_TEXT_MAX) || '...',
      };
    });
}

export async function ensureUserProfile(user: User): Promise<void> {
  const path = `users/${user.uid}`;
  try {
    const ref = doc(db, 'users', user.uid);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        uid: user.uid,
        displayName: (user.displayName || 'Creator').slice(0, FIELD_LIMITS.DISPLAY_NAME_MAX),
        photoUrl: (user.photoURL || '').slice(0, FIELD_LIMITS.URL_MAX),
        preferredCaptionStyle: 'clean',
        preferredAspectRatio: '9:16',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export function subscribeProjects(
  uid: string,
  onData: (projects: ClipProject[]) => void,
  onError: (err: Error) => void
): () => void {
  const path = 'projects';
  const q = query(
    collection(db, path),
    where('ownerId', '==', uid),
    orderBy('updatedAt', 'desc')
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const items = snapshot.docs.map((d) => d.data() as ClipProject);
      onData(items);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
      }
    }
  );
}

export function subscribeProjectClips(
  uid: string,
  projectId: string,
  onData: (clips: ShortClip[]) => void,
  onError: (err: Error) => void
): () => void {
  const path = `projects/${projectId}/clips`;
  const q = query(
    collection(db, 'projects', projectId, 'clips'),
    where('ownerId', '==', uid),
    orderBy('startSeconds', 'asc')
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const items = snapshot.docs.map((d) => d.data() as ShortClip);
      onData(items);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, path);
      } catch (wrapped) {
        onError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
      }
    }
  );
}

export async function saveAnalyzedProjectBatch(
  uid: string,
  analyzed: AnalyzeYoutubeResponse
): Promise<{ projectId: string; clipIds: string[] }> {
  const projectId = makeId('proj');
  const path = `projects/${projectId}`;
  try {
    const batch = writeBatch(db);
    const projectRef = doc(db, 'projects', projectId);

    batch.set(projectRef, {
      id: projectId,
      ownerId: uid,
      youtubeUrl: analyzed.project.youtubeUrl.slice(0, FIELD_LIMITS.URL_MAX),
      videoId: analyzed.project.videoId.slice(0, 32),
      title: analyzed.project.title.slice(0, FIELD_LIMITS.PROJECT_TITLE_MAX) || 'Untitled Video',
      channelName:
        analyzed.project.channelName.slice(0, FIELD_LIMITS.CHANNEL_NAME_MAX) || 'Creator',
      thumbnailUrl: analyzed.project.thumbnailUrl.slice(0, FIELD_LIMITS.URL_MAX),
      durationSeconds: Math.max(0, Math.min(86400, Number(analyzed.project.durationSeconds) || 0)),
      transcriptSource: analyzed.project.transcriptSource,
      status: 'ready',
      clipCount: Math.min(50, analyzed.clips.length),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    const clipIds: string[] = [];
    for (const clip of analyzed.clips.slice(0, 50)) {
      const clipId = makeId('clip');
      clipIds.push(clipId);
      const clipRef = doc(db, 'projects', projectId, 'clips', clipId);
      const startSeconds = Math.max(0, Math.min(86399, Number(clip.startSeconds) || 0));
      const endSeconds = Math.max(
        startSeconds + 1,
        Math.min(86400, Number(clip.endSeconds) || startSeconds + 25)
      );
      const clipDuration = endSeconds - startSeconds;

      batch.set(clipRef, {
        id: clipId,
        projectId,
        ownerId: uid,
        title: clip.title.slice(0, FIELD_LIMITS.CLIP_TITLE_MAX) || 'Short Clip',
        hookLine: clip.hookLine.slice(0, FIELD_LIMITS.HOOK_LINE_MAX) || 'Opening hook',
        uploadRecommendation: clip.uploadRecommendation,
        uploadReason:
          clip.uploadReason.slice(0, FIELD_LIMITS.UPLOAD_REASON_MAX) || 'Engaging segment',
        startSeconds,
        endSeconds,
        captions: sanitizeCaptions(clip.captions, clipDuration),
        captionStyle: clip.captionStyle,
        cropMode: clip.cropMode,
        isSavedForUpload: Boolean(clip.isSavedForUpload),
        isUploaded: Boolean(clip.isUploaded),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    await batch.commit();
    return { projectId, clipIds };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function updateClipEdits(
  projectId: string,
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
): Promise<void> {
  const path = `projects/${projectId}/clips/${clipId}`;
  try {
    const startSeconds = Math.max(0, Math.min(86399, Number(updates.startSeconds) || 0));
    const endSeconds = Math.max(
      startSeconds + 1,
      Math.min(86400, Number(updates.endSeconds) || startSeconds + 20)
    );
    const clipDuration = endSeconds - startSeconds;

    await updateDoc(doc(db, 'projects', projectId, 'clips', clipId), {
      title: updates.title.trim().slice(0, FIELD_LIMITS.CLIP_TITLE_MAX) || 'Untitled Short',
      hookLine: updates.hookLine.trim().slice(0, FIELD_LIMITS.HOOK_LINE_MAX) || 'Hook',
      startSeconds,
      endSeconds,
      captions: sanitizeCaptions(updates.captions, clipDuration),
      captionStyle: updates.captionStyle,
      cropMode: updates.cropMode,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updateClipUploadState(
  projectId: string,
  clipId: string,
  isSavedForUpload: boolean,
  isUploaded: boolean
): Promise<void> {
  const path = `projects/${projectId}/clips/${clipId}`;
  try {
    await updateDoc(doc(db, 'projects', projectId, 'clips', clipId), {
      isSavedForUpload,
      isUploaded,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteProjectCascade(uid: string, projectId: string): Promise<void> {
  const path = `projects/${projectId}`;
  try {
    const clipsSnap = await getDocs(
      query(collection(db, 'projects', projectId, 'clips'), where('ownerId', '==', uid))
    );
    const batch = writeBatch(db);
    for (const d of clipsSnap.docs) {
      batch.delete(d.ref);
    }
    await batch.commit();
    await deleteDoc(doc(db, 'projects', projectId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}
