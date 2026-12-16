import { mostlyCJK } from "./markdown.ts";
import { MIN_LENGTH, type Translator } from "./translate.ts";
import { lastFailureReason } from "./transport.ts";

// Footer status shown while a translation is in flight. Key must be unique
// per extension so other setStatus callers don't collide.
const STATUS_KEY = "doubao-zh";
const STATUS_LINGER_MS = 3_000; // how long ✓/· statuses stay in the footer before clearing
const FAIL_STATUS_LINGER_MS = 10_000; // failure hint auto-clears; the inline notice carries the detail

// After a failed translation, poll /health (local-only reply, no model call)
// every 5s until the tunnel is back, then retry the text ONCE. If that retry
// fails too, give up — no further polling. Deadline is just a safety cap.
const HEALTH_POLL_MS = 5_000;
const RETRY_GIVEUP_MS = 60 * 60_000;

export interface ControllerUi {
	setHiddenThinkingLabel: (l?: string) => void;
	notify: (message: string, type?: "info" | "warning" | "error") => void;
	setStatus?: ((key: string, text?: string) => void) | undefined;
}

export type ControllerCtx = { ui: ControllerUi };

interface Controller {
	// Auto path: skip silently when already translated / in flight; too-short
	// or already-Chinese text only gets a footer hint.
	requestTranslate(text: string, ctx: ControllerCtx): void;
	// Manual trigger must bypass EVERY gate — length, mostlyCJK, dedupe — so
	// /translate always sends and a retry actually re-sends the request.
	forceTranslate(text: string, ctx: ControllerCtx, fromRetry?: boolean): void;
	getTranslation(key: string): string | undefined;
	getFailNotice(key: string): string | null;
}

export function createController(deps: {
	translateText: Translator["translateText"];
	healthCheck: () => Promise<boolean>;
}): Controller {
	const translations = new Map<string, string>();
	const pending = new Set<string>();

	// Only the newest failed reply shows the inline notice; older failures
	// keep plain original text. Cleared when that text translates.
	// lastFailNotice carries the timestamp + reason for that failure; success
	// clears both. notify(error) is never used for failures: its chat line is
	// permanent, so an old error would outlive the success that fixed it.
	let lastFailedKey: string | null = null;
	let lastFailNotice: string | null = null;
	let failStatusTimer: ReturnType<typeof setTimeout> | null = null;
	let polling = false;

	// After a failed translation: poll /health (free, no model call) every 5s
	// until the tunnel answers, then retry the newest failed text ONCE. If that
	// retry fails too, stop polling — a manual /translate is the only way back.
	// Deadline is just a safety cap on the health wait.
	function startHealthPoll(ctx: ControllerCtx) {
		if (polling) return;
		polling = true;
		const deadline = Date.now() + RETRY_GIVEUP_MS;
		const tick = async (): Promise<void> => {
			if (!polling) return;
			if (await deps.healthCheck()) {
				polling = false;
				const key = lastFailedKey;
				if (!key) return;
				// fromRetry=true: a failed retry must not re-arm polling, or it
				// would retry forever — one auto retry, then wait for /translate.
				forceTranslate(key, ctx, true);
				return;
			}
			if (Date.now() >= deadline) {
				polling = false;
				try {
					ctx.ui.notify("(translation: tunnel still down after 1h, gave up retrying)", "warning");
				} catch {
					// non-TUI mode
				}
				return;
			}
			setTimeout(() => {
				void tick();
			}, HEALTH_POLL_MS);
		};
		setTimeout(() => {
			void tick();
		}, HEALTH_POLL_MS);
	}

	// notifyDone: manual triggers report success in chat (a dim, replaceable
	// status line); the auto path stays silent. Failures are NEVER notified —
	// notify(error) writes a permanent chat line that no success can remove.
	function requestTranslate(
		text: string,
		ctx: ControllerCtx,
		notifyDone = false,
		fromRetry = false,
		force = false,
	): void {
		const key = text.trim();
		// Footer status: show while the request is in flight. setStatus may be
		// absent in older pi builds; degrade to silent.
		const setStatus = ctx.ui.setStatus?.bind(ctx.ui);
		const clearStatus = () => setStatus?.(STATUS_KEY, undefined);
		const showStatus = (s: string) => setStatus?.(STATUS_KEY, s);
		if (!force) {
			if (translations.has(key) || pending.has(key)) return;
			// Auto path skipped this reply (too short / already Chinese). Say why
			// in the footer — same spot as the timeout notice — instead of silence.
			if (key.length < MIN_LENGTH || mostlyCJK(key)) {
				showStatus("· 无需翻译（太短或已是中文）");
				setTimeout(clearStatus, STATUS_LINGER_MS);
				return;
			}
		}
		pending.add(key);
		showStatus("⏳ 翻译中…");
		void deps.translateText(key, force).then((t) => {
			pending.delete(key);
			if (t) {
				translations.set(key, t);
				if (lastFailedKey === key) {
					lastFailedKey = null;
					lastFailNotice = null; // inline notice goes away too
				}
				// Success kills the pending failure-hint clear so ✓ lingers its own 3s.
				if (failStatusTimer) {
					clearTimeout(failStatusTimer);
					failStatusTimer = null;
				}
				showStatus("✓ 已翻译");
				setTimeout(clearStatus, STATUS_LINGER_MS);
				refresh(ctx);
				if (notifyDone) ctx.ui.notify("Translation updated", "info");
			} else {
				lastFailedKey = key;
				const reason = lastFailureReason() ?? "unknown";
				const hhmmss = new Date().toTimeString().slice(0, 8);
				lastFailNotice = `${hhmmss} 翻译不可用：${reason}`;
				// Footer: brief failure hint, auto-clears. The inline notice below
				// the message carries the time + reason until a success clears it.
				showStatus(`✗ ${lastFailNotice}`);
				if (failStatusTimer) clearTimeout(failStatusTimer);
				failStatusTimer = setTimeout(() => {
					failStatusTimer = null;
					// Don't wipe a status another request just wrote.
					if (!pending.size) clearStatus();
				}, FAIL_STATUS_LINGER_MS);
				refresh(ctx);
				// Auto path (notifyDone=false) keeps the inline transformer notice as
				// its only signal. A failed health-poll retry (fromRetry) must not
				// re-arm polling, or it would retry forever.
				if (!fromRetry) startHealthPoll(ctx);
			}
		});
	}

	function forceTranslate(text: string, ctx: ControllerCtx, fromRetry = false): void {
		const key = text.trim();
		pending.delete(key);
		translations.delete(key);
		requestTranslate(key, ctx, true, fromRetry, true);
	}

	return {
		requestTranslate: (text, ctx) => requestTranslate(text, ctx),
		forceTranslate: (text, ctx, fromRetry = false) => forceTranslate(text, ctx, fromRetry),
		getTranslation: (key) => translations.get(key),
		getFailNotice: (key) => (lastFailedKey === key ? lastFailNotice : null),
	};
}

// Force all assistant message components to rebuild (re-running transformers).
export function refresh(ctx: { ui: { setHiddenThinkingLabel: (l?: string) => void } }): void {
	try {
		ctx.ui.setHiddenThinkingLabel("Thinking...");
	} catch {
		// non-TUI mode; nothing to refresh
	}
}
