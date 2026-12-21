import { randomUUID, type KeyObject } from "node:crypto";
import { signedHeaders } from "./keys.ts";

type Fetch = typeof fetch;

export class ControlPlaneError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Signed calls to the control plane's node API. */
export class ControlPlane {
  private readonly base: string;
  private readonly nodeId: string;
  private readonly key: KeyObject;
  private readonly fetchImpl: Fetch;
  constructor(base: string, nodeId: string, key: KeyObject, fetchImpl: Fetch = fetch) {
    this.base = base;
    this.nodeId = nodeId;
    this.key = key;
    this.fetchImpl = fetchImpl;
  }

  async post<T>(path: string, payload: unknown): Promise<{ status: number; body: T }> {
    const url = new URL(`${this.base}${path}`);
    // Signatures are deterministic and each is accepted once: the nonce keeps two identical requests
    // in the same second (a retried publish check) from looking like a replay.
    const body = JSON.stringify({ ...(payload as object), nonce: randomUUID() });
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...signedHeaders(this.key, this.nodeId, "POST", url.pathname, body),
      },
      body,
      signal: AbortSignal.timeout(5000),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // A proxy error page, not the API.
    }
    if (res.status >= 500 || res.status === 401 || res.status === 429 || parsed === null)
      throw new ControlPlaneError(res.status, `${path}: ${res.status}`);
    return { status: res.status, body: parsed as T };
  }
}
