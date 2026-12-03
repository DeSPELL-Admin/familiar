/**
 * Server-side reads from the Familiar server for the web app's route handlers. The browser calls `/api/...` on the
 * web app, so the server needs no CORS and its address stays out of the page.
 */
const DEFAULT_SERVER_URL = "http://127.0.0.1:3402";

/**
 * `SERVER_URL` is read when the app runs. Next writes `NEXT_PUBLIC_*` values in at build time, even in server code, so
 * that one is only the fallback.
 */
export function serverUrl(): string {
  const url = process.env.SERVER_URL?.trim() || process.env.NEXT_PUBLIC_SERVER_URL?.trim() || DEFAULT_SERVER_URL;
  return url.replace(/\/+$/, "");
}

/** GETs `path` from the server and passes its JSON and status through; 502 with a reason when it is unreachable. */
export async function proxyGet(path: string): Promise<Response> {
  try {
    const res = await fetch(`${serverUrl()}${path}`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
    const body = await res.text();
    return new Response(body, { status: res.status, headers: { "content-type": "application/json; charset=utf-8" } });
  } catch {
    return Response.json(
      { error: "server_unreachable", reason: "the Familiar server did not answer" },
      { status: 502 },
    );
  }
}
