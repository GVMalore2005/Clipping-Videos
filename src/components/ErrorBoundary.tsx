import React from 'react';

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error.message || 'An unexpected application error occurred.',
    };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#FAFAFA] text-[#111318] flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-white border border-[#E5E7EB] rounded-xl p-6 space-y-4">
            <h1 className="font-display text-lg font-semibold">Workspace Recovery</h1>
            <p className="text-sm text-[#6B7280] leading-relaxed">
              Cutline encountered an issue while syncing your studio state. Your cloud projects remain safely stored.
            </p>
            <pre className="text-xs font-mono bg-[#F4F5F7] p-3 rounded-lg overflow-x-auto text-[#374151] max-h-40">
              {this.state.errorMessage}
            </pre>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-4 py-2 text-sm font-medium bg-[#111318] text-white rounded-lg hover:bg-[#272A34] transition-colors whitespace-nowrap"
            >
              Reload Studio
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
