# RTMPS ingest front

The ingest front gives creators one permanent RTMPS address, for example `rtmps://rtmp.vtubers.tv/live`, and passes each encoder to a healthy streaming node. It is operated by VTubers.TV staff. Community node operators do not need it.

## How it works

- The front holds the TLS certificate for its address. Caddy obtains and renews the certificate; the front reads it from Caddy's storage and reloads it when it changes.
- Every 10 seconds the front fetches the nodes that can take a new stream from the control plane (`/api/nodes/v1/ingest-targets`), authorized with a shared secret. Only approved, healthy nodes with free capacity are listed, nearest to the front's region first.
- For each encoder connection, the front decrypts the TLS layer, picks one of the best-ranked nodes at random and opens an RTMPS connection to it, verifying the node's own certificate. If the node does not answer, it tries up to two more. The encoder's data is then passed through unchanged.
- The front never reads the stream key. The node checks it with the control plane exactly as for a direct publish, and the control plane records which node the stream reached.

WHIP does not use the front. Encoders using WHIP connect to `https://<WHIP host>/api/ingest/whip/<id>` on the control plane, which routes them to a node.

## Requirements

- A Linux server with Docker Engine 24 or later and Docker Compose v2. The front only relays traffic; 1 vCPU and 1 GB of memory are sufficient. Its bandwidth must cover the incoming bitrate of every stream it carries, in and out.
- A public IPv4 address with inbound TCP ports 80 (certificate validation) and 443 (RTMPS) open.
- A DNS-only A record (not proxied through Cloudflare) for the front's address pointing to the server. A Cloudflare Tunnel cannot carry RTMPS.

## Setup

1. On the control plane, set `INGEST_FRONT_SECRET` to a random value of at least 32 characters (`openssl rand -hex 32`), and set `INGEST_RTMP_URL` to `rtmps://<FRONT_HOST>/live`. Restart the application.
2. Copy this repository to the server and change into `ingest-front`.
3. Create the configuration: `cp .env.example .env`, then set `FRONT_HOST`, `ACME_EMAIL`, `CONTROL_PLANE_URL` and the same `INGEST_FRONT_SECRET`. Optionally set `FRONT_REGION`. Restrict the file: `chmod 600 .env`.
4. Start it: `docker compose up -d --build`.

## Verification

- `docker compose logs front` shows `RTMPS front listening` once the certificate has been issued.
- `docker compose exec front wget -qO- http://127.0.0.1:9100/healthz` returns `"ok": true` with the number of available nodes. `"ok": false` with `"targets": 0` means no node can take a stream, or the control plane could not be reached (see `lastError`).
- An encoder publishing to `rtmps://<FRONT_HOST>/live` with its stream key appears on a node, and the creator's dashboard shows the stream live.

## Several regions

To route encoders to a nearby front, run one front per region, each with its own `FRONT_REGION`, and point the front's address at all of them using GeoDNS or latency-based DNS. Each front prefers nodes in its region and uses nodes elsewhere when none nearby have capacity.

## Operations

- Updates: `git pull`, then `docker compose up -d --build`.
- Rotating the secret: set the new value on the control plane and on every front, then restart both. Fronts cannot fetch nodes in between and keep using their last list for up to two minutes.
- When no node is available, the front closes new connections. Encoders retry on their own and connect once a node has capacity again.
