import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * The node's own Ed25519 key pair. The private key is created on the node and never leaves it; the
 * operator submits only the public key. Every request to the control plane is signed with it.
 */

export function generateKeyFile(file: string): KeyObject {
  if (existsSync(file)) throw new Error(`${file} already exists. Delete it first to make a new key.`);
  const { privateKey } = generateKeyPairSync("ed25519");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
  chmodSync(file, 0o600);
  return privateKey;
}

export function loadKeyFile(file: string): KeyObject {
  if (!existsSync(file)) throw new Error(`No node key at ${file}. Run: docker compose run --rm agent keygen`);
  return createPrivateKey(readFileSync(file));
}

/** The public key in the form the application form asks for: raw 32 bytes, base64url (43 characters). */
export function publicKeyOf(key: KeyObject): string {
  return createPublicKey(key).export({ format: "jwk" }).x as string;
}

/** Must match the control plane's signingString (src/server/streaming/node-api.ts). */
export function signingString(timestamp: string, method: string, path: string, body: string) {
  const digest = createHash("sha256").update(body).digest("hex");
  return `${timestamp}\n${method.toUpperCase()}\n${path}\n${digest}`;
}

/** Headers that authenticate one request to the node API. */
export function signedHeaders(
  key: KeyObject,
  nodeId: string,
  method: string,
  path: string,
  body: string,
  now = Date.now(),
): Record<string, string> {
  const ts = String(Math.floor(now / 1000));
  const signature = sign(null, Buffer.from(signingString(ts, method, path, body)), key).toString("base64url");
  return { "x-vtn-node": nodeId, "x-vtn-timestamp": ts, "x-vtn-signature": signature };
}
