export type CaptionStyle = 'clean' | 'bold' | 'minimal';
export type CropMode = 'center' | 'left' | 'right';
export type AspectRatioMode = '9:16' | '3:4';
export type FrameFitMode = 'fit' | 'fill';
export type UploadRecommendation = 'upload_now' | 'strong_short' | 'optional_cut';
export type TranscriptSource = 'youtube_captions' | 'gemini_grounding' | 'manual_transcript' | 'local_audio';

export interface CaptionCue {
  startOffset: number;
  endOffset: number;
  text: string;
}

export interface ShortClip {
  id: string;
  projectId: string;
  ownerId: string;
  title: string;
  hookLine: string;
  uploadRecommendation: UploadRecommendation;
  uploadReason: string;
  startSeconds: number;
  endSeconds: number;
  captions: CaptionCue[];
  captionStyle: CaptionStyle;
  cropMode: CropMode;
  isSavedForUpload: boolean;
  isUploaded: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ClipProject {
  id: string;
  ownerId: string;
  youtubeUrl: string;
  videoId: string;
  title: string;
  channelName: string;
  thumbnailUrl: string;
  durationSeconds: number;
  transcriptSource: TranscriptSource;
  status: 'ready' | 'archived';
  clipCount: number;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface UserProfile {
  uid: string;
  displayName: string;
  photoUrl?: string;
  preferredCaptionStyle: CaptionStyle;
  preferredAspectRatio: AspectRatioMode;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface AnalyzeYoutubeResponse {
  project: Omit<ClipProject, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>;
  clips: Array<
    Omit<
      ShortClip,
      'id' | 'projectId' | 'ownerId' | 'createdAt' | 'updatedAt'
    >
  >;
  transcriptPreview: string;
  selfHealNotes: string[];
  sourceFileId?: string;
  originalName?: string;
}

export const FIELD_LIMITS = {
  DISPLAY_NAME_MAX: 100,
  PROJECT_TITLE_MAX: 200,
  CHANNEL_NAME_MAX: 120,
  CLIP_TITLE_MAX: 160,
  HOOK_LINE_MAX: 240,
  UPLOAD_REASON_MAX: 600,
  CAPTION_TEXT_MAX: 200,
  MAX_CAPTIONS: 120,
  URL_MAX: 500,
  ID_PATTERN: /^[a-zA-Z0-9_-]+$/,
} as const;
