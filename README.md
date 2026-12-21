# VTubers.TV Community Streaming Node

This repository contains everything needed to run a VTubers.TV streaming node: a server that accepts live broadcasts from creators and delivers them to viewers. Community nodes let the platform's streaming capacity grow with its community while VTubers.TV keeps control of accounts, stream keys and access.

Running a node requires a VTubers.TV account in good standing and approval by VTubers.TV staff.

## How a node works

A node runs three containers:

| Service | Role |
|---|---|
| MediaMTX | Receives broadcasts (WebRTC/WHIP and RTMPS) and serves viewers (WebRTC/WHEP and LL-HLS). |
| Node agent | Decides every publish and playback request, reports health to VTubers.TV, and carries out instructions such as disconnecting a stream. |
| Caddy | Provides HTTPS and obtains and renews the TLS certificate for the node's hostname or IP address automatically. |

The node never connects to the VTubers.TV database and never receives account data. Specifically:

- When a creator starts a broadcast, the agent asks the VTubers.TV control plane whether the stream key is valid and whether this node may take the stream. The node does not store stream keys.
- Viewers present a short-lived signed token. The agent verifies it against VTubers.TV's published public keys, without contacting VTubers.TV for each viewer.
- Every request the agent sends to VTubers.TV is signed with the node's own private key, which is created on the node and never leaves it.
- Broadcasts are not recorded on the node unless VTubers.TV staff have approved it to record and the operator has turned recording on (see Recording below). Otherwise VTubers.TV records the broadcast itself, reading it from the node the same way a viewer does.

Routing is automatic. Creators and viewers do not choose a node; VTubers.TV assigns streams to the nearest healthy node with available capacity and moves new connections elsewhere if a node becomes unavailable.

When a broadcast draws more viewers than its node can serve comfortably, VTubers.TV asks other nodes to help: they read the broadcast from the node it is published to and serve part of the audience. This needs no configuration. A node helping in this way uses outgoing bandwidth for its viewers and about one stream's worth of incoming bandwidth per broadcast, within the limits set for the node.

## Requirements

**Server**

| | Minimum | Recommended |
|---|---|---|
| CPU | 2 vCPU | 4 vCPU or more |
| Memory | 2 GB | 4 GB |
| Disk | 10 GB | 20 GB (SSD) |
| Network | 300 Mbps symmetric | 1 Gbps symmetric or more, unmetered |
| Operating system | 64-bit Linux with Docker Engine 24 or later and Docker Compose v2, or Windows 10/11 with Docker Desktop (see Hosting on Windows) | Linux |

Nodes do not transcode video, so CPU use is modest. Bandwidth is the limiting resource: each viewer receives the full stream (typically 3 to 8 Mbps). As a guide, 1 Gbps of upstream bandwidth serves roughly 150 to 250 concurrent viewers. Staff set the node's stream and viewer limits during approval based on the capacity you declare.

**Network**

- A public IPv4 address (IPv6 is used in addition when available). The node must not sit behind carrier-grade NAT.
- A DNS name for the node, for example `node1.example.com`, with an A (and optionally AAAA) record pointing to the server. A DNS name is recommended. A server without one can use its public IPv4 address instead (see Using an IP address).
- The following inbound ports open in every firewall and security group between the internet and the server:

| Port | Protocol | Purpose |
|---|---|---|
| 80 | TCP | Certificate validation and redirect to HTTPS |
| 443 | TCP and UDP | WHIP, WHEP and HLS over HTTPS |
| 1936 | TCP | RTMPS |
| 8189 | UDP and TCP | WebRTC media |

- An accurate system clock (NTP enabled). Signed requests are rejected when the clock is more than 60 seconds off.

## Setup

### 1. Get the files

Copy this `community-node` directory to the server, for example to `/opt/vtubers-node`, and change into it:

```sh
cd /opt/vtubers-node
```

### 2. Configure

```sh
cp .env.example .env
```

Edit `.env` and set:

| Variable | Value |
|---|---|
| `NODE_PUBLIC_HOST` | The node's DNS name, for example `node1.example.com`, or its public IPv4 address |
| `ACME_EMAIL` | A monitored address for certificate notices |
| `CONTROL_PLANE_URL` | `https://vtubers.tv` unless VTubers.TV staff instruct otherwise |
| `NODE_ID` | Leave empty for now |
| `AGENT_HOOK_SECRET` | The output of `openssl rand -hex 32` |

Restrict access to the file: `chmod 600 .env`.

### 3. Create the node key

```sh
docker compose build agent
docker compose run --rm agent keygen
```

The command prints the node's public key (43 characters). The private key is stored in the `agent-data` Docker volume. Back up that volume; if the key is lost, a new one must be generated and submitted (see Key rotation).

### 4. Apply

Sign in to VTubers.TV and submit the node application under **Settings > Streaming nodes**. Provide:

- a name for the node,
- its region,
- the hostname or IP address from `NODE_PUBLIC_HOST`,
- the public key from step 3,
- a short description of the hardware and bandwidth available.

The application returns a node id. Set it as `NODE_ID` in `.env`. The node takes no traffic until VTubers.TV staff approve it.

### 5. Start

```sh
docker compose up -d
```

Caddy requests the TLS certificate on first start; this normally completes within a minute. Check progress with:

```sh
docker compose logs -f caddy agent
```

### 6. Verify

- `https://<NODE_PUBLIC_HOST>/healthz` returns a JSON status. `"ok": true` means the agent is reporting to VTubers.TV. `"status"` shows `PENDING` until approval and `APPROVED` afterwards. `"rtmps": true` confirms RTMPS is enabled.
- The node's page under **Settings > Streaming nodes** shows the time of the last heartbeat.

A pending node may report in before approval. This lets staff confirm it is reachable as part of the review.

## Operations

### Status and logs

```sh
docker compose ps
docker compose logs --tail 200 agent
```

The agent logs one JSON line per event. It never logs keys or viewer tokens, and Caddy's access log removes tokens from URLs and masks the last part of client IP addresses.

### Planned maintenance

Before maintenance, set the node to **Draining** from its page under **Settings > Streaming nodes**. A draining node keeps its current broadcasts but receives no new ones. Once the node shows no active streams, stop it:

```sh
docker compose down
```

After maintenance, start it again and select **Resume**.

If a node stops unexpectedly, VTubers.TV removes it from routing after 30 seconds without a heartbeat. Encoders reconnect to another node automatically.

### Updates

VTubers.TV announces node updates to approved operators. To apply one, replace the files in this directory with the new release, keeping `.env`, then:

```sh
docker compose pull
docker compose up -d --build
```

Drain the node first if the release notes call for a restart of MediaMTX.

### Recording

Nodes approved to record (shown on the node's page under **Settings > Streaming nodes**) can record broadcasts locally, which makes VODs more reliable than recording over the network. To turn it on, set `RECORD=on` in `.env` and run `docker compose up -d`.

- Recordings are kept in the `recordings` volume. VTubers.TV downloads each broadcast it needs after the broadcast ends, using a token that is valid for that one recording, and then has the agent delete it.
- Broadcasts whose creators do not want a VOD are deleted as soon as they end. Anything still present after two days is deleted automatically.
- Allow about 1 GB of disk per hour of each stream at 2.5 Mbps, for the largest number of simultaneous streams the node takes.

Do not copy, open or share files in the `recordings` volume.

### Key rotation

To replace the node key (for example after a suspected compromise or a lost backup):

```sh
docker compose run --rm --entrypoint sh agent -c 'rm /data/node.key'
docker compose run --rm agent keygen
```

Submit the new public key from the node's page under **Settings > Streaming nodes**, then restart the agent with `docker compose restart agent`. The old key stops working as soon as the new one is saved.

### Retiring a node

Select **Retire** on the node's page. Retirement is permanent: the node's key is no longer accepted and its streams move to other nodes. Then remove the containers and volumes:

```sh
docker compose down -v
```

## Policies

- Do not modify, record, inspect or redistribute streams passing through the node, other than the recording described under Recording.
- Do not alter the agent or the MediaMTX authorization settings.
- Keep the server patched and restrict administrative access (SSH keys, no shared accounts).
- Report security incidents involving the node to VTubers.TV staff without delay.

VTubers.TV staff may suspend or revoke a node at any time, including for policy violations, poor reliability or a change in the operator's account standing. A suspended node disconnects its broadcasts immediately.

## Encoder settings (for reference)

Creators configure their encoders with VTubers.TV's permanent ingest addresses, not with node addresses. For WebRTC delivery the platform expects:

- Video: H.264 (Baseline, Main or High profile) with B-frames disabled and a keyframe interval of 1 to 2 seconds.
- Audio: Opus, 48 kHz stereo, for WHIP. RTMP encoders usually send AAC, which WebRTC cannot play; viewers of such streams are served over LL-HLS.
- OBS Studio 32.1 and later can send multiple quality layers over WHIP (simulcast). Nodes accept them; WebRTC viewers currently receive one layer.

## Using an IP address

A node without a DNS name can set `NODE_PUBLIC_HOST` to the server's public IPv4 address, for example `203.0.113.10`, and use the same address in its application. Caddy detects this and requests a Let's Encrypt certificate for the IP address. IPv6 addresses are not supported.

The following conditions apply:

- Let's Encrypt issues certificates for IP addresses only as short-lived certificates, valid for about six days. Caddy renews them automatically about every four days, so ports 80 and 443 must remain reachable at all times, not only during setup.
- When the certificate renews while an encoder is connected over RTMPS, the agent waits for it to disconnect before applying the new certificate. If the current certificate is within a day of expiry, the agent applies the new one anyway, and connected RTMPS encoders reconnect once. WHIP, WHEP and LL-HLS are not affected.
- The address must be static. A node whose public address changes must submit a new application with the new address. A DNS name, including one from a dynamic DNS service, avoids this.
- Private, shared (carrier-grade NAT) and reserved addresses are rejected.

## Hosting on Windows

A node can run on a Windows 10 or 11 PC (64-bit, Pro or Home) using Docker Desktop. Linux is recommended for dedicated servers: Docker Desktop only runs while a user is signed in, and a Windows PC restarts for updates. The node itself is identical on both systems. Everything in Requirements still applies.

### 1. Install Docker Desktop

1. Turn on virtualization in the PC's firmware settings if it is off (Task Manager > Performance > CPU shows "Virtualization: Enabled").
2. In PowerShell opened as administrator, install WSL2: `wsl --install`. Restart when asked.
3. Install Docker Desktop from docker.com and keep the default "Use WSL 2 based engine" setting. Review Docker Desktop's license terms; larger organizations need a paid subscription.
4. In Docker Desktop, open Settings > General and turn on "Start Docker Desktop when you sign in to your computer".
5. Confirm it works in PowerShell: `docker compose version`.

### 2. Get the files

Copy this directory to a local folder, for example `C:\vtubers-node`, not a synced folder such as OneDrive. Run the commands from Setup in PowerShell from that folder. They are the same on Windows, except:

- Create `.env` with `Copy-Item .env.example .env` and edit it with Notepad.
- Generate `AGENT_HOOK_SECRET` with `$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); -join ($b | ForEach-Object { $_.ToString('x2') })` if OpenSSL is not installed.
- Skip `chmod 600 .env`. Instead, keep the folder within your own user profile or restrict it to your account in its Properties > Security.

### 3. Open the ports

Windows Firewall blocks inbound connections by default. In PowerShell opened as administrator:

```powershell
New-NetFirewallRule -DisplayName "VTubers.TV node (TCP)" -Direction Inbound -Protocol TCP -LocalPort 80,443,1936,8189 -Action Allow -Profile Any
New-NetFirewallRule -DisplayName "VTubers.TV node (UDP)" -Direction Inbound -Protocol UDP -LocalPort 443,8189 -Action Allow -Profile Any
```

If the PC is behind a home or office router, give the PC a fixed address on the local network (a DHCP reservation in the router) and forward the following ports from the router to that address. The external and internal port numbers are the same.

| Port | Protocol | Purpose |
|---|---|---|
| 80 | TCP | Certificate validation and redirect to HTTPS |
| 443 | TCP and UDP | WHIP, WHEP and HLS over HTTPS (UDP carries HTTP/3) |
| 1936 | TCP | RTMPS ingest and relay reads |
| 8189 | UDP and TCP | WebRTC media (TCP for restrictive networks) |

Do not forward any other port. The node's internal services (the MediaMTX API, the agent and recording playback) are reachable only inside Docker. Third-party antivirus firewalls need the same ports opened.

No other program on the PC may use ports 80 or 443. Stop IIS or any local web server first.

### 4. Keep the node online

A node that goes offline is removed from routing until it returns, and streams on it move to another node. To keep it available:

- **Sleep:** in Settings > System > Power, set "When plugged in, put my device to sleep after" to Never. Keep the screen-off setting as you like; it does not affect the node.
- **Sign-in after restarts:** Docker Desktop starts only after a user signs in. Restarting for Windows updates therefore stops the node until someone signs in. Set active hours in Settings > Windows Update > Advanced options, and sign in after every restart.
- **Containers:** the node's containers restart on their own once Docker Desktop is running. Check with `docker compose ps`.
- **Planned downtime:** follow Planned maintenance before shutting the PC down or installing updates, so streams move off the node first.

### Notes

- Docker Desktop forwards inbound connections through its own network layer, so the node's logs show Docker's internal address instead of each viewer's address. This does not affect streaming or authorization.
- Let the node's `docker compose` commands run in PowerShell, not in a WSL terminal, so they use Docker Desktop's engine.

## Troubleshooting

| Symptom | Check |
|---|---|
| `/healthz` unreachable | DNS record (or the IP address in `NODE_PUBLIC_HOST`), ports 80 and 443, `docker compose logs caddy`; on Windows, the firewall rules and router port forwarding |
| Certificate not issued | Port 80 must reach the server; check for another web server on ports 80 or 443 |
| `"ok": false` in `/healthz` | `NODE_ID` set and correct, `CONTROL_PLANE_URL` reachable, system clock synchronized |
| Agent logs "heartbeat rejected" | The node id or key does not match the application, or the node was revoked |
| Viewers fail to connect over WebRTC | UDP and TCP port 8189 open; the server must have a public address |
| `"rtmps": false` | The certificate has not been issued yet, or port 1936 is blocked |

## Local testing (developers)

To try a node on a development machine together with a local VTubers.TV control plane:

1. In the control plane's `.env`, set `STREAMING_NODES=on`, `STREAMING_NODE_SCHEME=http`, and start it (`pnpm dev`).
2. In this directory, create `.env` with `NODE_PUBLIC_HOST=localhost`, `CONTROL_PLANE_URL=http://host.docker.internal:3000`, any `ACME_EMAIL` and an `AGENT_HOOK_SECRET`.
3. Create the key: `docker compose -f docker-compose.yml -f docker-compose.local.yml run --rm agent keygen`.
4. Submit an application with the hostname `localhost:8080` (accepted only by development control planes) and approve it as an admin; set `NODE_ID`.
5. Start: `docker compose -f docker-compose.yml -f docker-compose.local.yml up -d --build`.
6. In OBS Studio 30 or later, choose the **WHIP** service, set the server to `http://localhost:3000/api/ingest/whip/<publicStreamId>` and the bearer token to the stream key's secret (both shown in the studio after resetting the stream key). Set the video encoder to H.264 with B-frames off and the audio encoder to Opus.

The local override serves plain HTTP on port 8080, plain RTMP on port 1945 and WebRTC media on port 8199. It must never be used on a public server.
