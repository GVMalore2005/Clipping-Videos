import React, { useState } from 'react';
import { CheckCircle2, Download, Laptop, Monitor, Smartphone } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

export const DesktopAppView: React.FC = () => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [installNotice, setInstallNotice] = useState<string | null>(null);
  const [isDownloadingBundle, setIsDownloadingBundle] = useState(false);

  const handleInstallClick = async () => {
    setInstallNotice(null);
    if (isInstallable) {
      const accepted = await install();
      if (accepted) {
        setInstallNotice('Cutline Studio has been installed as a standalone app.');
      }
      return;
    }
    if (isIOS) {
      setInstallNotice(
        'Tap the Share button in Safari, then choose "Add to Home Screen" to install Cutline.'
      );
      return;
    }
    setInstallNotice(
      'Open your browser address bar menu (or Chrome/Edge App menu) and click "Install Cutline Studio" to launch as a standalone desktop window.'
    );
  };

  const handleDownloadElectronZip = async () => {
    setIsDownloadingBundle(true);
    try {
      const res = await fetch('/api/download-desktop-app');
      if (!res.ok) throw new Error('Could not generate desktop app archive.');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'Cutline-Desktop-App.zip';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } finally {
      setIsDownloadingBundle(false);
    }
  };

  return (
    <section className="space-y-6">
      <div className="max-w-2xl space-y-2">
        <h1 className="font-display text-2xl font-semibold tracking-tight text-[#111318] text-balance">
          Personal Downloadable & Desktop App
        </h1>
        <p className="text-sm text-[#6B7280] leading-relaxed">
          Install Cutline directly on Windows, macOS, Linux, or mobile as a standalone application with offline shell caching and instant access to your cloud library.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6 items-stretch">
        {/* Card 1: Instant Standalone App (PWA) */}
        <div className="bg-white border border-[#E5E7EB] rounded-2xl p-6 flex flex-col justify-between space-y-6">
          <div className="space-y-3">
            <div className="w-10 h-10 rounded-xl bg-[#F4F5F7] text-[#111318] flex items-center justify-center">
              <Monitor className="w-5 h-5" />
            </div>
            <div className="space-y-1">
              <h2 className="font-display text-base font-semibold text-[#111318]">
                Instant Standalone App (Windows, macOS, Mobile)
              </h2>
              <p className="text-xs text-[#6B7280] leading-relaxed">
                Installs directly from your browser into your Dock, Start Menu, or Home Screen. Runs in its own dedicated window without browser tabs or URL bars.
              </p>
            </div>
            <ul className="text-xs text-[#4B5563] space-y-1.5 pt-2">
              <li className="flex items-center gap-2">
                <Smartphone className="w-3.5 h-3.5 text-[#6B7280] shrink-0" />
                <span>Works on Desktop Chrome, Edge, Safari, iOS, and Android</span>
              </li>
              <li className="flex items-center gap-2">
                <CheckCircle2 className="w-3.5 h-3.5 text-[#16A34A] shrink-0" />
                <span>Automatic updates and offline-ready workspace shell</span>
              </li>
            </ul>
          </div>

          <div className="space-y-3 pt-2 border-t border-[#E5E7EB]">
            {isInstalled ? (
              <div className="inline-flex items-center gap-2 text-xs font-medium text-[#16A34A]">
                <CheckCircle2 className="w-4 h-4" />
                <span>Running in Standalone App Mode</span>
              </div>
            ) : (
              <button
                type="button"
                onClick={handleInstallClick}
                className="w-full px-4 py-2.5 text-xs font-medium bg-[#111318] text-white rounded-xl hover:bg-[#272A34] inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
              >
                <Download className="w-4 h-4" />
                <span>
                  {isInstallable
                    ? 'Install Cutline App Now'
                    : isIOS
                    ? 'Install on iPhone / iPad'
                    : 'Install Desktop App'}
                </span>
              </button>
            )}

            {installNotice && (
              <p className="text-xs text-[#374151] bg-[#F4F5F7] p-3 rounded-lg leading-relaxed">
                {installNotice}
              </p>
            )}
          </div>
        </div>

        {/* Card 2: Dedicated Electron Desktop Launcher */}
        <div className="bg-white border border-[#E5E7EB] rounded-2xl p-6 flex flex-col justify-between space-y-6">
          <div className="space-y-3">
            <div className="w-10 h-10 rounded-xl bg-[#F4F5F7] text-[#111318] flex items-center justify-center">
              <Laptop className="w-5 h-5" />
            </div>
            <div className="space-y-1">
              <h2 className="font-display text-base font-semibold text-[#111318]">
                Cutline Desktop Package (Electron)
              </h2>
              <p className="text-xs text-[#6B7280] leading-relaxed">
                Download the standalone Electron desktop launcher pre-configured for your Cutline Studio, ready to run or package into native .dmg, .exe, or .AppImage installers.
              </p>
            </div>
            <pre className="text-[11px] font-mono bg-[#F4F5F7] text-[#374151] p-3 rounded-lg overflow-x-auto">
{`unzip Cutline-Desktop-App.zip
cd cutline-desktop
npm install && npm start`}
            </pre>
          </div>

          <div className="pt-2 border-t border-[#E5E7EB]">
            <button
              type="button"
              disabled={isDownloadingBundle}
              onClick={handleDownloadElectronZip}
              className="w-full px-4 py-2.5 text-xs font-medium bg-[#E11D48] text-white rounded-xl hover:bg-[#BE123C] disabled:opacity-60 inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
            >
              <Download className="w-4 h-4" />
              <span>
                {isDownloadingBundle
                  ? 'Packaging Desktop App...'
                  : 'Download Desktop App (.zip)'}
              </span>
            </button>
          </div>
        </div>
      </div>
    </section>
  );
};
