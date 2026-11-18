import React, { useMemo, useState } from 'react';
import { Download, FolderOpen, Search, Trash2, Video } from 'lucide-react';
import { ClipProject } from '../types';
import { formatClock } from '../lib/formatters';

interface CloudLibraryViewProps {
  projects: ClipProject[];
  activeProjectId: string | null;
  isSignedIn: boolean;
  onSignIn: () => void;
  onOpenProject: (project: ClipProject) => void;
  onDownloadProjectClip: (project: ClipProject) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
  onStartNew: () => void;
}

export const CloudLibraryView: React.FC<CloudLibraryViewProps> = ({
  projects,
  activeProjectId,
  isSignedIn,
  onSignIn,
  onOpenProject,
  onDownloadProjectClip,
  onDeleteProject,
  onStartNew,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(activeProjectId);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [isDownloading, setIsDownloading] = useState(false);
  const [downloadMessage, setDownloadMessage] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.title.toLowerCase().includes(q) ||
        p.channelName.toLowerCase().includes(q) ||
        p.videoId.toLowerCase().includes(q)
    );
  }, [projects, searchQuery]);

  const targetFolder = useMemo(
    () =>
      filtered.find((p) => p.id === selectedFolderId) ||
      filtered.find((p) => p.id === activeProjectId) ||
      filtered[0] ||
      null,
    [filtered, selectedFolderId, activeProjectId]
  );

  const handleConfirmDelete = async (projectId: string) => {
    setDeletingId(projectId);
    try {
      await onDeleteProject(projectId);
      setConfirmDeleteId(null);
    } finally {
      setDeletingId(null);
    }
  };

  const handleDownloadClick = async () => {
    if (!targetFolder) return;
    setIsDownloading(true);
    setDownloadMessage(null);
    try {
      await onDownloadProjectClip(targetFolder);
    } catch (err) {
      setDownloadMessage(
        err instanceof Error ? err.message : 'Could not download clip from this folder.'
      );
    } finally {
      setIsDownloading(false);
    }
  };

  if (!isSignedIn) {
    return (
      <div className="bg-white border border-[#E5E7EB] rounded-2xl p-8 text-center space-y-4">
        <div className="w-10 h-10 rounded-xl bg-[#F4F5F7] text-[#111318] flex items-center justify-center mx-auto">
          <FolderOpen className="w-5 h-5" />
        </div>
        <div className="space-y-1.5 max-w-md mx-auto">
          <h2 className="font-display text-lg font-semibold text-[#111318]">
            Unlimited Cloud Library
          </h2>
          <p className="text-sm text-[#6B7280] leading-relaxed">
            Sign in with Google to save extracted vertical clip folders, custom captions, and upload queues across all your devices.
          </p>
        </div>
        <button
          type="button"
          onClick={onSignIn}
          className="px-4 py-2 text-sm font-medium bg-[#111318] text-white rounded-lg hover:bg-[#272A34] transition-colors whitespace-nowrap"
        >
          Sign in with Google
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="bg-white border border-[#E5E7EB] rounded-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-[#E5E7EB] flex items-center justify-between gap-4 flex-wrap">
          <div>
            <h2 className="font-display text-base font-semibold text-[#111318]">
              Clip Folders & Cloud Library
            </h2>
            <p className="text-xs text-[#6B7280]">
              {projects.length} saved clip {projects.length === 1 ? 'folder' : 'folders'}
            </p>
          </div>

          <div className="flex items-center gap-3">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#9CA3AF] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter folders..."
                className="pl-8 pr-3 py-1.5 text-xs bg-[#FAFAFA] border border-[#E5E7EB] rounded-lg focus:outline-none focus:border-[#111318] w-48 sm:w-60"
              />
            </div>
            <button
              type="button"
              onClick={onStartNew}
              className="px-3 py-1.5 text-xs font-medium bg-[#111318] text-white rounded-lg hover:bg-[#272A34] transition-colors whitespace-nowrap shrink-0"
            >
              New Extraction
            </button>
          </div>
        </div>

        {filtered.length === 0 ? (
          <div className="p-10 text-center space-y-3">
            <p className="text-sm text-[#6B7280]">
              {projects.length === 0
                ? 'No saved clip folders yet. Paste a YouTube URL or upload videos from files and folders to get started.'
                : 'No clip folders matched your search.'}
            </p>
            {projects.length === 0 && (
              <button
                type="button"
                onClick={onStartNew}
                className="px-4 py-2 text-xs font-medium bg-[#E11D48] text-white rounded-lg hover:bg-[#BE123C] transition-colors whitespace-nowrap"
              >
                Extract First Video
              </button>
            )}
          </div>
        ) : (
          <div className="divide-y divide-[#E5E7EB]">
            {filtered.map((project) => {
              const isSelected = targetFolder?.id === project.id;
              return (
                <div
                  key={project.id}
                  onClick={() => setSelectedFolderId(project.id)}
                  className={`px-5 py-4 flex items-center justify-between gap-4 transition-colors cursor-pointer ${
                    isSelected ? 'bg-[#F8F9FB]' : 'hover:bg-[#FAFAFA]'
                  }`}
                >
                  <div className="flex items-center gap-4 min-w-0 flex-1">
                    <div className="w-20 h-12 rounded-lg bg-[#F1F2F4] overflow-hidden shrink-0 border border-[#E5E7EB] flex items-center justify-center">
                      {project.thumbnailUrl ? (
                        <img
                          src={project.thumbnailUrl}
                          alt={project.title}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <Video className="w-4 h-4 text-[#9CA3AF]" />
                      )}
                    </div>

                    <div className="min-w-0 space-y-1">
                      <h3 className="font-display text-sm font-semibold text-[#111318] truncate">
                        {project.title}
                      </h3>
                      <div className="flex items-center gap-2 text-xs text-[#6B7280] flex-wrap">
                        <span className="truncate max-w-[160px]">{project.channelName}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">
                          {formatClock(project.durationSeconds)}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="tabular-nums">{project.clipCount} clips</span>
                      </div>
                    </div>
                  </div>

                  <div
                    className="flex items-center gap-2 shrink-0"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      onClick={() => onOpenProject(project)}
                      className="px-3 py-1.5 text-xs font-medium border border-[#E5E7EB] bg-white text-[#111318] rounded-lg hover:bg-[#F9FAFB] transition-colors whitespace-nowrap shrink-0"
                    >
                      Open Folder
                    </button>

                    {confirmDeleteId === project.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          disabled={deletingId === project.id}
                          onClick={() => handleConfirmDelete(project.id)}
                          className="px-2.5 py-1.5 text-xs font-medium bg-[#DC2626] text-white rounded-lg hover:bg-[#B91C1C] whitespace-nowrap"
                        >
                          {deletingId === project.id ? 'Deleting...' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="px-2 py-1.5 text-xs text-[#6B7280] hover:text-[#111318]"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(project.id)}
                        className="p-2 text-[#6B7280] hover:text-[#DC2626] rounded-lg transition-colors"
                        aria-label={`Delete ${project.title}`}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Download Clip Action Bar Below the Clip Folders */}
      {targetFolder && (
        <div className="bg-white border border-[#E5E7EB] rounded-2xl px-5 py-4 flex items-center justify-between gap-4 flex-wrap">
          <div className="min-w-0 space-y-0.5">
            <p className="text-xs font-medium text-[#111318] truncate">
              Selected Folder: {targetFolder.title}
            </p>
            <p className="text-xs text-[#6B7280]">
              {downloadMessage ||
                'Downloads the top recommended 9:16 vertical clip without watermarks.'}
            </p>
          </div>
          <button
            type="button"
            disabled={isDownloading}
            onClick={handleDownloadClick}
            className="px-4 py-2 text-xs font-medium bg-[#E11D48] text-white rounded-lg hover:bg-[#BE123C] disabled:opacity-60 inline-flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{isDownloading ? 'Rendering Clip...' : 'Download Clip'}</span>
          </button>
        </div>
      )}
    </div>
  );
};
