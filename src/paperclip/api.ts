// Paperclip's own HTTP API, on this computer, in its no-login mode.
const REQUEST_MS = 10_000;

export interface Reply {
  status: number;
  body: any;
}

export type Api = (method: string, path: string, body?: unknown) => Promise<Reply>;

/** Rejects only when there is no answer at all. */
export function api(url: string, signal: AbortSignal): Api {
  return async (method, path, body) => {
    const response = await fetch(`${url}/api${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
}

/** The reply's body; anything but success is an error. The error names no body: it may echo what was sent. */
export function ok(reply: Reply, what: string): any {
  if (reply.status < 200 || reply.status > 299) throw new Error(`Paperclip answered ${reply.status} to ${what}`);
  return reply.body;
}
