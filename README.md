# Bjorkan Flasher

Based on flasher.meshcore.io (MIT, Rastislav Vysoky). Includes a self-hosted Node.js HTTP server with a demand-only firmware proxy and bounded in-memory cache.

## Start

```sh
docker compose up -d --build
```

Open http://localhost:8080 on the Docker host. For access from other computers, use a trusted HTTPS reverse proxy (Web Serial/WebUSB require a secure context). USB is connected to the browser's computer, not the server. No Docker devices, volumes, or privileged mode are needed.

## Firmware and cache

- MeshCore and ZephCore release metadata comes from their GitHub REST API.
- Ripple dynamic catalog and static legacy firmware/formatters/bootloaders use the original flasher's upstream services. Availability depends on those services.
- MQTT Observer stable and beta use the public agessaman/MeshCore rolling releases. Its device catalog is adapted from agessaman/flasher.meshcore.io (MIT).
- Select a firmware project in the device list. Add additional source definitions in server/sources.json and matching github-* firmware entries in a catalog. OpenHop revision-aware/P4 flashing is not included.
- The server never prefetches firmware binaries. Startup only reads local JSON. Visiting a catalog fetches release metadata, and clicking Flash or Download requests one binary from the same origin. All catalog firmware downloads are proxied (manual custom uploads stay local to the browser).
- The cache is RAM only, limited by size and TTL, with LRU eviction and concurrent request coalescing. Restarting the process/container always empties it; there are no volumes. No periodic downloads.
- GitHub asset length and SHA-256 digest are verified when present; static upstream files lack a trusted checksum unless separately provided. Do not treat size/hash checks as proof of authenticity.
- An optional GITHUB_TOKEN (read-only access to public repos) can be supplied through a local .env file. Never commit it.
- Metadata refresh is lazy (default 15 minutes); if refresh fails, the last successful snapshot remains in RAM until restart. Requests for unknown firmware are denied; upstream hosts are allowlisted.
- /health reports cache size and count, no upstream requests. Firmware responses include X-Firmware-Cache: MISS, HIT or COALESCED.
- Cache 128 MiB, max firmware 32 MiB, 4 concurrent upstream firmware transfers, 24-hour TTL, 12 GitHub release entries per source by default. Configure in compose.yaml. Increase memory limits when increasing cache/download bounds.
- Reverse proxy should not cache firmware responses or enable response buffering to disk if ephemeral storage is required. Add public ingress rate limiting if exposed to the internet.
- External documentation and the optional configuration GUI remain external links. BeerCSS may load external icon fonts.

## Test

```sh
node --test tests/*.test.mjs
```

No firmware hardware tests are implied by these unit tests.

## Meshtastic

The default catalog includes audited shared MeshCore/Meshtastic board aliases plus other Meshtastic targets identified by upstream board ID; the selector also offers Meshtastic only. Releases are discovered via the Meshtastic GitHub API (up to two non-prereleases and two prereleases, excluding revoked releases), with version and target manifests from release.meshtastic.org. No release ZIP or binary is downloaded during discovery. Only the selected target manifest is requested on selection. Individual BIN/UF2 files are downloaded through the shared demand-only cache; size and manifest MD5 are checked before serving. MD5 is an integrity check, not a signature. ESP32/ESP32-S3/C3/C6 require a complete, validated clean-install plan (factory, OTA and filesystem), detected matching chip and sufficient flash capacity. No guessed offsets or legacy fallback, and no non-destructive Meshtastic update yet. nRF52840/RP2040/RP2350 use UF2 download/copy, not the MeshCore serial DFU implementation. Exact target/revision selection is still the user's responsibility. Some manifests/targets may be unavailable or rejected; no flash is offered in that case. Official board-specific bootloader/erase instructions apply. No hardware testing is implied.
