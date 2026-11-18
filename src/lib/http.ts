export async function safeParseJson<T>(res: Response): Promise<T> {
  const rawText = await res.text();
  if (!rawText) {
    if (!res.ok) {
      throw new Error(`Server returned HTTP ${res.status} (${res.statusText || 'Error'})`);
    }
    return {} as T;
  }

  try {
    return JSON.parse(rawText) as T;
  } catch {
    const trimmed = rawText.trim().slice(0, 200);
    if (res.status === 413 || /payload too large/i.test(trimmed)) {
      throw new Error(
        'Request chunk exceeded proxy payload limit (413 Payload Too Large). Retrying with smaller chunks.'
      );
    }
    if (res.status >= 500) {
      throw new Error(
        `Server temporarily unavailable (HTTP ${res.status}): ${trimmed || res.statusText}`
      );
    }
    throw new Error(trimmed || `Unexpected non-JSON response (HTTP ${res.status})`);
  }
}

export interface RetryOptions {
  retries?: number;
  baseDelayMs?: number;
  signal?: AbortSignal;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 502 || status === 503 || status === 504;
}

async function waitOnline(signal?: AbortSignal): Promise<void> {
  if (typeof window === 'undefined' || navigator.onLine) return;
  await new Promise<void>((resolve, reject) => {
    const onOnline = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Upload aborted while offline.', 'AbortError'));
    };
    const cleanup = () => {
      window.removeEventListener('online', onOnline);
      signal?.removeEventListener('abort', onAbort);
    };
    window.addEventListener('online', onOnline, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function fetchWithRetry(
  input: RequestInfo | URL,
  init: RequestInit = {},
  options: RetryOptions = {}
): Promise<Response> {
  const maxRetries = options.retries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 900;
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (options.signal?.aborted) {
      throw new DOMException('Request aborted', 'AbortError');
    }

    await waitOnline(options.signal);

    try {
      const res = await fetch(input, { ...init, signal: options.signal });
      if (!isRetryableStatus(res.status) || attempt === maxRetries) {
        return res;
      }
    } catch (err) {
      lastError = err;
      if (
        (err instanceof DOMException && err.name === 'AbortError') ||
        attempt === maxRetries
      ) {
        throw err;
      }
    }

    const delay = baseDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 250);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        options.signal?.removeEventListener('abort', onAbort);
        resolve();
      }, delay);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new DOMException('Request aborted', 'AbortError'));
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  throw lastError instanceof Error ? lastError : new Error('Network request failed.');
}
