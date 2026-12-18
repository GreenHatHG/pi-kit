import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WatchdogOnErrorPolicy } from "pi-kit-contracts";
import { DEFAULT_MAX_NUDGES, DEFAULT_TIMEOUT_SECONDS, type Decision, type StopDecision } from "./constants.ts";
import type { WatchdogMode } from "./mode.ts";

interface DecisionWindow {
	exchangeId: string;
	decision?: Decision;
	note?: string | undefined;
	aborted?: boolean;
	userInterjected?: boolean;
	failed?: boolean;
	failureMessage?: string | undefined;
	mistake?: string;
	// Captured at stop time, not read at settle: a user message landing between the two resumes us.
	suspended?: boolean;
}

type WatchdogStatus = "running" | "suspended" | "stopped";

interface WatchdogState {
	status: WatchdogStatus;
	mode: WatchdogMode;
	timeoutMs: number;
	message: string;
	maxNudges: number;
	nudgeCount: number;
	countdownDeadline: number | null;
	pausedByInput: boolean;
	pausedByActivity: boolean;
	lastInputAt: number;
	interrupted: boolean;
	escSeen: boolean;
	restored: boolean;
	onError: WatchdogOnErrorPolicy;
}

export interface PendingProactiveStop {
	exchangeId: string;
	toolCallId: string;
	suspended: boolean;
	decision: StopDecision;
	reply?: string | undefined;
	nudgeCount: number;
}

export function isRunning(): boolean {
	return globals().state.status === "running";
}
export function isSuspended(): boolean {
	return globals().state.status === "suspended";
}

/**
 * Process-global carrier for every piece of shared mutable state.
 *
 * pi loads extension modules through jiti with `moduleCache: false` (loader.js), so the same
 * src/*.ts file can be instantiated into several module graphs in one process (extension reload,
 * a second import path, a rebuilt factory). Module-level singletons are NOT shared across those
 * graphs: the tool closure in one graph set `decisionWindow` while `onAgentSettled` in another
 * graph read null — the check was answered but no card, fold marker or continuation was ever
 * written (missing on the timeline since the Oct-23 refactor). Stashing everything on globalThis
 * makes every graph resolve the same instances, whatever pi's loader does.
 */
const STATE_KEY = "__piWatchdogState";

interface WatchdogGlobals {
	state: WatchdogState;
	activeCtx: ExtensionContext | null;
	decisionWindow: DecisionWindow | null;
	pendingProactiveStop: PendingProactiveStop | null;
	lastMistake: string | undefined;
	silentStopWarned: boolean;
	onStopFired: boolean;
	toolRegistered: boolean;
	unsubTerminalInput: (() => void) | null;
	exchangeCounter: number;
	lastCheckContent: string;
	pi: ExtensionAPI | undefined;
	expandedHintIds: Set<string>;
	expandedCardIds: Set<string>;
	emptyStreak: number;
}

export function getGlobals(): WatchdogGlobals {
	return globals();
}

function globals(): WatchdogGlobals {
	const carrier = globalThis as typeof globalThis & { [STATE_KEY]?: WatchdogGlobals };
	if (!carrier[STATE_KEY]) {
		carrier[STATE_KEY] = {
			state: freshState(),
			activeCtx: null,
			decisionWindow: null,
			pendingProactiveStop: null,
			lastMistake: undefined,
			silentStopWarned: false,
			onStopFired: false,
			toolRegistered: false,
			unsubTerminalInput: null,
			exchangeCounter: 0,
			lastCheckContent: "",
			pi: undefined,
			expandedHintIds: new Set(),
			expandedCardIds: new Set(),
			emptyStreak: 0,
		};
	}
	return carrier[STATE_KEY];
}

export function resetGlobalsForNewSession() {
	const g = globals();
	g.state = freshState();
	g.activeCtx = null;
	g.decisionWindow = null;
	g.pendingProactiveStop = null;
	g.lastMistake = undefined;
	g.silentStopWarned = false;
	g.onStopFired = false;
	g.toolRegistered = false;
	g.unsubTerminalInput = null;
	g.expandedHintIds.clear();
	g.expandedCardIds.clear();
	g.emptyStreak = 0;
}

function freshState(): WatchdogState {
	return {
		status: "stopped",
		mode: "once",
		timeoutMs: DEFAULT_TIMEOUT_SECONDS * 1000,
		message: "",
		maxNudges: DEFAULT_MAX_NUDGES,
		nudgeCount: 0,
		countdownDeadline: null,
		pausedByInput: false,
		pausedByActivity: false,
		lastInputAt: 0,
		interrupted: false,
		escSeen: false,
		restored: false,
		onError: "nudge",
	};
}

export const state: WatchdogState = new Proxy({} as WatchdogState, {
	get(_t, prop) {
		return Reflect.get(globals().state, prop);
	},
	set(_t, prop, value) {
		return Reflect.set(globals().state, prop, value);
	},
});

export function getActiveCtx(): ExtensionContext | null {
	return globals().activeCtx;
}
export function setActiveCtx(ctx: ExtensionContext | null) {
	globals().activeCtx = ctx;
}

export function getDecisionWindow(): DecisionWindow | null {
	return globals().decisionWindow;
}
export function setDecisionWindow(window: DecisionWindow | null) {
	globals().decisionWindow = window;
}

export function getPendingProactiveStop(): PendingProactiveStop | null {
	return globals().pendingProactiveStop;
}
export function setPendingProactiveStop(stop: PendingProactiveStop | null) {
	globals().pendingProactiveStop = stop;
}

export function getLastMistake(): string | undefined {
	return globals().lastMistake;
}
export function setLastMistake(mistake: string | undefined) {
	globals().lastMistake = mistake;
}

export function isSilentStopWarned(): boolean {
	return globals().silentStopWarned;
}
export function setSilentStopWarned(warned: boolean) {
	globals().silentStopWarned = warned;
}

/** ON_STOP already fired for this watchdog run. One run = one stop = one hook execution; a second
 * stop (or a re-entrant stop from a child process inheriting the env) must not re-run the chain. */
export function hasOnStopFired(): boolean {
	return globals().onStopFired;
}
export function setOnStopFired(fired: boolean) {
	globals().onStopFired = fired;
}

export function isToolRegistered(): boolean {
	return globals().toolRegistered;
}
export function setToolRegistered(registered: boolean) {
	globals().toolRegistered = registered;
}

export function getUnsubTerminalInput(): (() => void) | null {
	return globals().unsubTerminalInput;
}
export function setUnsubTerminalInput(unsub: (() => void) | null) {
	globals().unsubTerminalInput = unsub;
}

export function createExchangeId(): string {
	const g = globals();
	g.exchangeCounter += 1;
	return `w${Date.now().toString(36)}-${g.exchangeCounter}`;
}

export function getEmptyStreak(): number {
	return globals().emptyStreak;
}
export function setEmptyStreak(streak: number) {
	globals().emptyStreak = streak;
}

export function setPi(api: ExtensionAPI) {
	globals().pi = api;
}

export function getPi(): ExtensionAPI {
	const pi = globals().pi;
	if (pi === undefined) throw new Error("watchdog: extension not initialized yet");
	return pi;
}

/** For code that may run before the factory stored the handle (flag reads). */
export function getPiOrNull(): ExtensionAPI | undefined {
	return globals().pi;
}

export function clearCountdown() {
	state.countdownDeadline = null;
}

export function getLastCheckContent(): string {
	return globals().lastCheckContent;
}
export function setLastCheckContent(content: string) {
	globals().lastCheckContent = content;
}

export function stopWithoutCtx() {
	state.status = "stopped";
	state.pausedByInput = false;
	state.pausedByActivity = false;
	state.interrupted = false;
	clearCountdown();
	const unsub = globals().unsubTerminalInput;
	if (unsub) {
		unsub();
		setUnsubTerminalInput(null);
	}
}
