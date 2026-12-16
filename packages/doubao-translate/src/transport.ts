import { readdirSync, statSync } from "node:fs";
import * as http from "node:http";

const DOUBAO_PORT = 8765;
// tssh-vps.sh forwards the Mac's doubao server to a fresh unix socket per
// connection (/tmp/doubao-http-<pid>-<rand>). Bare filenames in /tmp, not paths.
const TUNNEL_PREFIX = "doubao-http-";
const HEALTH_TIMEOUT_MS = 3_000; // a black-holed tunnel must not hang the loop

export type TranslateResult = { text: string | null; reason: string | null };

// Read by the controller after a failed translateText to build the inline
// notice; translateProse records the reason on every failure.
let lastFailReason: string | null = null;

export function lastFailureReason(): string | null {
	return lastFailReason;
}

// translateBatches records the oversized-segment failure here too, so the
// controller notice shows the real cause, not a generic one.
export function recordFailReason(reason: string): void {
	lastFailReason = reason;
}

// Newest-first tunnel socket candidates. Dead sockets left behind by old
// tunnels can still be newest by mtime, so callers must probe-connect them
// in order and only fall back to TCP after every candidate fails.
function findTunnelSockets(): string[] {
	try {
		return readdirSync("/tmp")
			.filter((f) => f.startsWith(TUNNEL_PREFIX))
			.map((f) => `/tmp/${f}`)
			.filter((p) => {
				try {
					return statSync(p).isSocket();
				} catch {
					return false;
				}
			})
			.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
	} catch {
		return [];
	}
}

// One HTTP POST to the doubao server. Probes tunnel sockets newest-first
// (VPS), falling back to direct TCP 127.0.0.1:8765 (Mac) only after every
// socket candidate fails to connect. Each call re-scans /tmp, so a fresh
// socket from a new tunnel is picked up immediately — nothing is cached.
// Never rejects. /health can pass while /translate fails — health doesn't
// hit the doubao page at all.
export function translateProse(prose: string): Promise<TranslateResult> {
	return new Promise((resolve) => {
		// AI channel only (quality on prose beats the machine channel; doubao_hook
		// routes on the `service` field). translateText keeps bodies under the cap.
		const body = JSON.stringify({ text: prose, to: "zh", service: "1" });
		let settled = false;
		const done = (r: TranslateResult) => {
			if (!settled) {
				settled = true;
				if (!r.text) lastFailReason = r.reason;
				resolve(r);
			}
		};
		// AI channel latency grows with body size (~205s recorded near the 9000-
		// char cap); the server waits 300s, so the client must not give up first.
		const timer = setTimeout(() => done({ text: null, reason: "timeout after 300s" }), 300_000);
		const candidates = findTunnelSockets();

		const request = (opts: http.RequestOptions, socketIdx: number) => {
			const req = http.request(opts, (res) => {
				let out = "";
				res.on("data", (d: Buffer) => (out += d));
				res.on("end", () => {
					clearTimeout(timer);
					try {
						const data = JSON.parse(out) as { ok?: boolean; translation?: string; error?: string };
						if (data.ok && data.translation) {
							done({ text: data.translation.trim(), reason: null });
						} else {
							const why = data.error ? String(data.error).split("\n")[0]?.slice(0, 160) : "server returned ok:false";
							done({ text: null, reason: why ?? "server returned ok:false" });
						}
					} catch {
						done({ text: null, reason: `bad response: ${out.slice(0, 80)}` });
					}
				});
			});
			req.on("error", () => {
				// next dead socket candidate, then TCP; TCP miss gives up
				if (socketIdx < candidates.length - 1) {
					request({ ...opts, socketPath: candidates[socketIdx + 1] }, socketIdx + 1);
				} else if (opts.socketPath) {
					const { socketPath: _drop, ...withoutSocket } = opts;
					request({ ...withoutSocket, host: "127.0.0.1", port: DOUBAO_PORT }, candidates.length);
				} else {
					clearTimeout(timer);
					done({ text: null, reason: "doubao server unreachable (no tunnel socket, TCP 8765 failed)" });
				}
			});
			req.end(body);
		};

		request(
			{
				socketPath: candidates[0],
				host: candidates[0] ? undefined : "127.0.0.1",
				port: candidates[0] ? undefined : DOUBAO_PORT,
				path: "/translate",
				method: "POST",
				headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
			},
			0,
		);
	});
}

// GET /health through the same transport translateProse uses: probe all
// tunnel sockets newest-first, TCP fallback. Each call re-scans /tmp.
// The reply is served from server state — no doubao model call — so polling
// it is free.
export function healthCheck(): Promise<boolean> {
	return new Promise((resolve) => {
		let settled = false;
		const done = (ok: boolean) => {
			if (!settled) {
				settled = true;
				resolve(ok);
			}
		};
		const timer = setTimeout(() => done(false), HEALTH_TIMEOUT_MS);
		const candidates = findTunnelSockets();

		const request = (opts: http.RequestOptions, socketIdx: number) => {
			const req = http.request(opts, (res) => {
				let out = "";
				res.on("data", (d: Buffer) => (out += d));
				res.on("end", () => {
					clearTimeout(timer);
					try {
						done((JSON.parse(out) as { ok?: boolean }).ok === true);
					} catch {
						done(false);
					}
				});
			});
			req.on("error", () => {
				if (socketIdx < candidates.length - 1) {
					request({ ...opts, socketPath: candidates[socketIdx + 1] }, socketIdx + 1);
				} else if (opts.socketPath) {
					const { socketPath: _drop, ...withoutSocket } = opts;
					request({ ...withoutSocket, host: "127.0.0.1", port: DOUBAO_PORT }, candidates.length);
				} else {
					clearTimeout(timer);
					done(false);
				}
			});
			req.end();
		};

		request(
			{
				socketPath: candidates[0],
				host: candidates[0] ? undefined : "127.0.0.1",
				port: candidates[0] ? undefined : DOUBAO_PORT,
				path: "/health",
				method: "GET",
				headers: { "content-length": 0 },
			},
			0,
		);
	});
}
