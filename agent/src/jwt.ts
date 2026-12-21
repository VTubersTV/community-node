import { createPublicKey, verify, type KeyObject } from "node:crypto";

type Jwk = { kty: string; crv: string; kid: string; x: string };
type Fetch = typeof fetch;

/**
 * Viewer tokens are Ed25519 JWTs signed by the control plane. The agent checks them locally against
 * the published keys (JWKS), so watching a stream needs no call to the control plane. The key set is
 * refreshed periodically, and early (at most every 30 seconds) when a token names an unknown key.
 */
export class TokenVerifier {
  private keys = new Map<string, KeyObject>();
  private issuer: string | null = null;
  private fetchedAt = 0;
  private lastForced = 0;
  private readonly jwksUrl: string;
  private readonly fetchImpl: Fetch;
  private readonly refreshMs: number;

  constructor(controlPlaneUrl: string, opts: { fetchImpl?: Fetch; refreshMs?: number } = {}) {
    this.jwksUrl = `${controlPlaneUrl}/api/nodes/v1/jwks`;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.refreshMs = opts.refreshMs ?? 10 * 60_000;
  }

  async refresh(now = Date.now()) {
    const res = await this.fetchImpl(this.jwksUrl, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`JWKS ${res.status}`);
    const body = (await res.json()) as { keys?: Jwk[]; issuer?: string };
    const next = new Map<string, KeyObject>();
    for (const k of body.keys ?? []) {
      if (k.kty !== "OKP" || k.crv !== "Ed25519" || !k.kid || !k.x) continue;
      next.set(k.kid, createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: k.x }, format: "jwk" }));
    }
    if (next.size === 0) throw new Error("JWKS has no usable keys");
    this.keys = next;
    this.issuer = body.issuer ?? null;
    this.fetchedAt = now;
  }

  private async keyFor(kid: string, now: number): Promise<KeyObject | null> {
    if (now - this.fetchedAt > this.refreshMs) await this.refresh(now).catch(() => {});
    let key = this.keys.get(kid) ?? null;
    if (!key && now - this.lastForced > 30_000) {
      this.lastForced = now;
      await this.refresh(now).catch(() => {});
      key = this.keys.get(kid) ?? null;
    }
    return key;
  }

  /** Whether `token` lets its holder read `path` on this node. */
  allowsRead(token: string | null | undefined, nodeId: string, path: string, now = Date.now()) {
    return this.allows(token, nodeId, path, "read", now);
  }

  /**
   * Whether `token` allows `act` on `path` on this node: "read" to watch the live stream, "playback" to
   * download this node's recording of it (only the control plane is given those).
   */
  async allows(
    token: string | null | undefined,
    nodeId: string,
    path: string,
    act: "read" | "playback",
    now = Date.now(),
  ) {
    if (!token) return false;
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const [h, p, s] = parts as [string, string, string];
    let header: { alg?: string; kid?: string };
    let claims: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
      claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    } catch {
      return false;
    }
    if (header.alg !== "EdDSA" || !header.kid) return false;
    const key = await this.keyFor(header.kid, now);
    if (!key) return false;
    let valid = false;
    try {
      valid = verify(null, Buffer.from(`${h}.${p}`), key, Buffer.from(s, "base64url"));
    } catch {
      return false;
    }
    if (!valid) return false;
    if (typeof claims.exp !== "number" || claims.exp * 1000 <= now) return false;
    if (this.issuer && claims.iss !== this.issuer) return false;
    return claims.aud === nodeId && claims.act === act && claims.path === path;
  }
}
