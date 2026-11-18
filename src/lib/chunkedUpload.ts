import { AnalyzeYoutubeResponse } from '../types';
import { fetchWithRetry, safeParseJson } from './http';

export interface UploadProgress {
  phase: 'uploading' | 'analyzing' | 'finalizing';
  percent: number;
  uploadedBytes: number;
  totalBytes: number;
  label: string;
}

interface InitUploadResponse {
  uploadId: string;
  sourceFileId: string;
  chunkSize: number;
  error?: string;
}

interface ChunkUploadResponse {
  ok: boolean;
  receivedBytes: number;
  chunkIndex: number;
  error?: string;
}

interface CompleteSourceResponse {
  sourceFileId: string;
  originalName: string;
  sizeBytes: number;
  error?: string;
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Default 4 MB chunks stay well beneath Cloud Run's 32 MB HTTP/1.1 request body ceiling
const DEFAULT_CHUNK_SIZE = 4 * 1024 * 1024;

export async function uploadFileInChunks(
  file: File,
  onProgress?: (progress: UploadProgress) => void,
  signal?: AbortSignal
): Promise<{ uploadId: string; sourceFileId: string }> {
  const initRes = await fetchWithRetry(
    '/api/upload/init',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        originalName: file.name,
        totalSize: file.size,
        mimeType: file.type || 'video/mp4',
      }),
    },
    { retries: 3, signal }
  );

  const initData = await safeParseJson<InitUploadResponse>(initRes);
  if (!initRes.ok || !initData.uploadId) {
    throw new Error(initData.error || 'Could not initialize chunked upload session.');
  }

  const chunkSize = Math.min(
    DEFAULT_CHUNK_SIZE,
    Math.max(512 * 1024, initData.chunkSize || DEFAULT_CHUNK_SIZE)
  );
  const totalBytes = Math.max(1, file.size);
  const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));

  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
    const start = chunkIndex * chunkSize;
    const end = Math.min(file.size, start + chunkSize);
    const slice = file.slice(start, end);

    const chunkRes = await fetchWithRetry(
      '/api/upload/chunk',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'x-upload-id': initData.uploadId,
          'x-chunk-index': String(chunkIndex),
          'x-chunk-offset': String(start),
          'x-total-chunks': String(totalChunks),
        },
        body: slice,
      },
      { retries: 4, baseDelayMs: 900, signal }
    );

    const chunkData = await safeParseJson<ChunkUploadResponse>(chunkRes);
    if (!chunkRes.ok || !chunkData.ok) {
      throw new Error(
        chunkData.error || `Chunk ${chunkIndex + 1}/${totalChunks} failed to upload.`
      );
    }

    const uploadPct = Math.min(84, Math.round((end / totalBytes) * 84));
    onProgress?.({
      phase: 'uploading',
      percent: uploadPct,
      uploadedBytes: end,
      totalBytes: file.size,
      label: `Uploading ${Math.round((end / totalBytes) * 100)}% (${formatMb(end)} / ${formatMb(file.size)})`,
    });
  }

  return {
    uploadId: initData.uploadId,
    sourceFileId: initData.sourceFileId,
  };
}

export async function uploadAndAnalyzeLocalVideo(
  file: File,
  folderName: string,
  onProgress?: (progress: UploadProgress) => void,
  signal?: AbortSignal
): Promise<AnalyzeYoutubeResponse> {
  onProgress?.({
    phase: 'uploading',
    percent: 2,
    uploadedBytes: 0,
    totalBytes: file.size,
    label: `Starting upload (${formatMb(file.size)})...`,
  });

  const { uploadId } = await uploadFileInChunks(file, onProgress, signal);

  onProgress?.({
    phase: 'analyzing',
    percent: 88,
    uploadedBytes: file.size,
    totalBytes: file.size,
    label: 'Extracting audio & clipping viral Shorts with AI...',
  });

  const completeRes = await fetchWithRetry(
    '/api/upload/complete-analyze',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        uploadId,
        folderName,
      }),
    },
    { retries: 2, baseDelayMs: 1200, signal }
  );

  const data = await safeParseJson<AnalyzeYoutubeResponse & { error?: string }>(completeRes);
  if (!completeRes.ok) {
    throw new Error(data.error || 'Failed to analyze uploaded video.');
  }

  onProgress?.({
    phase: 'finalizing',
    percent: 100,
    uploadedBytes: file.size,
    totalBytes: file.size,
    label: 'Extraction complete',
  });

  return data;
}

export async function uploadSourceInChunks(
  file: File,
  onProgress?: (progress: UploadProgress) => void,
  signal?: AbortSignal
): Promise<CompleteSourceResponse> {
  onProgress?.({
    phase: 'uploading',
    percent: 2,
    uploadedBytes: 0,
    totalBytes: file.size,
    label: `Uploading source (${formatMb(file.size)})...`,
  });

  const { uploadId } = await uploadFileInChunks(file, onProgress, signal);

  onProgress?.({
    phase: 'finalizing',
    percent: 95,
    uploadedBytes: file.size,
    totalBytes: file.size,
    label: 'Finalizing video source...',
  });

  const completeRes = await fetchWithRetry(
    '/api/upload/complete-source',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId }),
    },
    { retries: 3, signal }
  );

  const data = await safeParseJson<CompleteSourceResponse>(completeRes);
  if (!completeRes.ok || !data.sourceFileId) {
    throw new Error(data.error || 'Failed to finalize uploaded source file.');
  }

  return data;
}
