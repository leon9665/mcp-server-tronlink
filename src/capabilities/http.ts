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
    // An error of fetch itself may quote what it was given: the URL (which may
    // carry a key in its path) or a header's value (the API key)
    const secrets = [url, ...Object.values((init.headers ?? {}) as Record<string, string>)].filter((value) => typeof value === 'string' && value.length > 0);
    if (err instanceof Error && secrets.some((secret) => err.message.includes(secret))) {
      throw new Error(`${label} could not be sent: ${secrets.reduce((message, secret) => message.split(secret).join('[not shown]'), err.message)}`);
    }
    throw err;
  }
}
