/**
 * fetch with a time limit.
 *
 * Without one, a node or service that accepts the connection but never
 * answers keeps a tool call waiting for minutes (Node's default header
 * timeout is 5 minutes) — after the user may already have signed.
 */

export const HTTP_TIMEOUT_MS = 30_000;

export async function fetchWithTimeout(
  label: string,
  url: string,
  init: RequestInit = {},
  timeoutMs = HTTP_TIMEOUT_MS,
): Promise<Response> {
  try {
    // The signal also bounds reading the body, so resp.json() cannot hang either
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new Error(`${label} did not answer within ${timeoutMs / 1000} seconds`);
    }
    throw err;
  }
}
