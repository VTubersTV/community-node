import { loadFrontConfig, startFront } from "./front.ts";
import { log } from "../../agent/src/log.ts";

const cfg = loadFrontConfig();
const front = await startFront(cfg);
log("info", "ingest front started", { host: cfg.frontHost, region: cfg.region });
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.once(sig, () => {
    front.close();
    process.exit(0);
  });
