// Paperclip's own HTTP API, on this computer, in its no-login mode.
const REQUEST_MS = 10_000;
/** The most of one answer that is read, unpacked. A page of 1000 tasks, each with 20,000 characters of three bytes, fits. */
const REPLY_LIMIT = 64 * 1024 * 1024;
/** What an id may look like: it becomes part of an address. */
export const ID = /^[A-Za-z0-9-]{1,100}$/;

export function id(value: unknown, what: string): string {
  if (typeof value !== 'string' || !ID.test(value)) throw new Error(`Paperclip gave no id for ${what}`);
  return value;
}

export interface Reply {
  status: number;
  body: any;
}

export type Api = (method: string, path: string, body?: unknown) => Promise<Reply>;

/** The body as JSON, or null. Counted as it arrives, unpacked; leaving the loop closes the connection. */
async function read(response: Response): Promise<any> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > REPLY_LIMIT) throw new Error('Paperclip answered with more than 64 MB, which is not read');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
  } catch {
    return null;
  }
}

/** Rejects only when there is no whole answer, in time and in size. */
export function api(url: string, signal: AbortSignal): Api {
  return async (method, path, body) => {
    const response = await fetch(`${url}/api${path}`, {
      method,
      redirect: 'error', // it is on this computer: nothing sends us elsewhere
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]),
    });
    return { status: response.status, body: await read(response) }; // the time limit holds here too
  };
}

/** The reply's body; anything but success is an error. The error names no body: it may echo what was sent. */
export function ok(reply: Reply, what: string): any {
  if (reply.status < 200 || reply.status > 299) throw new Error(`Paperclip answered ${reply.status} to ${what}`);
  return reply.body;
}
