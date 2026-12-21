import { RtmpsCertificates } from "./certs.ts";
import { loadConfig } from "./config.ts";
import { ControlPlane } from "./control.ts";
import { Heartbeat } from "./heartbeat.ts";
import { startHookServer } from "./hook.ts";
import { TokenVerifier } from "./jwt.ts";
import { generateKeyFile, loadKeyFile, publicKeyOf } from "./keys.ts";
import { log } from "./log.ts";
import { MediaMtx } from "./mediamtx.ts";
import { Recordings } from "./recordings.ts";

/**
 * VTubers.TV node agent.
 *
 *   node src/main.ts keygen   create the node's key pair and print the public key
 *   node src/main.ts pubkey   print the public key again
 *   node src/main.ts          run: auth hook for MediaMTX, heartbeats, RTMPS certificates
 */
async function main() {
  const command = process.argv[2] ?? "run";
  const keyFile = process.env.NODE_KEY_FILE?.trim() || "/data/node.key";
  if (command === "keygen") {
    const key = generateKeyFile(keyFile);
    console.log(`Node key created at ${keyFile}. Keep this file private and back it up.`);
    console.log(`Public key (paste into the node application): ${publicKeyOf(key)}`);
    return;
  }
  if (command === "pubkey") {
    console.log(publicKeyOf(loadKeyFile(keyFile)));
    return;
  }
  if (command !== "run") throw new Error(`Unknown command "${command}". Use keygen, pubkey or run.`);

  const config = loadConfig();
  const key = loadKeyFile(config.keyFile);
  const tokens = new TokenVerifier(config.controlPlaneUrl);
  await tokens
    .refresh()
    .catch((err) => log("warn", "could not fetch viewer token keys yet", { err: String(err) }));
  const control = config.nodeId ? new ControlPlane(config.controlPlaneUrl, config.nodeId, key) : null;
  const mtx = new MediaMtx(config.mediamtxApiUrl);
  const caps = new Map<string, number>();
  const recordings = new Recordings(config.recordingsDir, config.record);
  const heartbeat = control ? new Heartbeat(control, mtx, caps, config.version, recordings) : null;
  const certs =
    config.publicHost && process.env.RTMPS_FROM_CADDY !== "false"
      ? new RtmpsCertificates({
          caddyCertDir: config.caddyCertDir,
          outDir: config.rtmpsCertDir,
          host: config.publicHost,
          mediamtxApiUrl: config.mediamtxApiUrl,
        })
      : null;

  startHookServer(
    config.listenPort,
    config.hookSecret,
    { nodeId: config.nodeId, tokens, control, caps, recordings },
    () => ({
      ok: Boolean(heartbeat?.state.lastOkAt),
      nodeId: config.nodeId || null,
      status: heartbeat?.state.status ?? null,
      accepting: heartbeat?.state.accepting ?? false,
      lastHeartbeatAt: heartbeat?.state.lastOkAt ? new Date(heartbeat.state.lastOkAt).toISOString() : null,
      rtmps: Boolean(certs?.appliedDigest),
      version: config.version,
    }),
  );
  log("info", "agent started", {
    nodeId: config.nodeId || null,
    publicKey: publicKeyOf(key),
    controlPlane: config.controlPlaneUrl,
  });
  if (!control)
    log(
      "warn",
      "NODE_ID is not set: publishes are refused until the node is registered. See the setup guide.",
    );

  // MediaMTX starts with recording off; a recording node turns it on once MediaMTX answers.
  let recordingApplied = !config.record;
  const loop = async () => {
    try {
      if (!recordingApplied)
        recordingApplied = await mtx
          .setRecording(true)
          .then(() => {
            log("info", "recording enabled");
            return true;
          })
          .catch(() => false);
      if (certs) {
        const paths = await mtx.paths().catch(() => []);
        const rtmpsPublishers = paths.filter((p) => p.source?.type?.startsWith("rtmps")).length;
        await certs
          .sync(rtmpsPublishers)
          .catch((err) => log("warn", "RTMPS certificate sync failed", { err: String(err) }));
      }
      await heartbeat?.tick();
    } catch (err) {
      log("warn", "heartbeat cycle failed", { err: String(err) });
    }
    setTimeout(loop, (heartbeat?.intervalSec ?? 10) * 1000);
  };
  void loop();

  const stop = () => {
    log("info", "agent stopping");
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
