import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Box, type Component, Text, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { DECISION_ENTRY_TYPE, DECISION_MESSAGE_TYPE, EMPTY_REPLY_NOTE } from "./constants.ts";
import { getExpandedCardIds, getExpandedHintIds } from "./expanded.ts";

// Saved as a session CustomEntry: TUI-rendered, never enters the LLM context.
export interface DecisionCardData {
	exchangeId: string;
	outcome: "continue" | "stop" | "superseded" | "failed" | "empty";
	reply?: string | undefined;
	decision?: "done" | "wait_user" | undefined;
	suspended?: boolean;
	emptyStreak?: number;
	proactive?: boolean;
	nudgeCount: number;
	maxNudges: number;
	ts: number;
}

const OUTCOME_LABEL: Record<DecisionCardData["outcome"], string> = {
	continue: "still working",
	stop: "finished — stopped on purpose",
	superseded: "superseded",
	failed: "check failed, will retry",
	empty: "no watchdog_decide call from model",
};

const MISTAKE_LABEL = "model mistake — check unanswered, will retry";

const WAIT_USER_LABEL = "waiting on you — reply to resume";

const CARD_PREFIX = "watchdog:";

abstract class DecisionRow implements Component {
	private readonly rowId: string;
	private expanded: boolean;
	// Lazy, not in the constructor: a subclass field is not set until super() returns.
	private box: Box | null = null;

	constructor(
		rowId: string,
		private readonly detail: string,
		protected readonly theme: Theme,
		private readonly openIds: Set<string>,
		expanded: boolean,
	) {
		this.rowId = rowId;
		this.expanded = expanded && detail.length > 0;
	}

	protected abstract label(theme: Theme, expanded: boolean): string;

	private build(): Box {
		const { theme } = this;
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(this.label(theme, this.expanded), 0, 0));
		if (this.expanded) box.addChild(new Text(theme.fg("dim", this.detail), 0, 0));
		return box;
	}

	protected prefix(theme: Theme): string {
		return `${theme.fg("muted", CARD_PREFIX)} `;
	}

	protected toggleHint(expanded: boolean): string {
		if (!this.detail) return "";
		return ` ${this.theme.fg("dim", `· ${expanded ? "click to collapse" : "click to expand"}`)}`;
	}

	render(width: number): string[] {
		this.box ??= this.build();
		return this.box.render(width);
	}

	handleMouse(event: TuiMouseEvent): { handled: true } | undefined {
		if (event.type !== "click" || event.button !== "left" || !this.detail) return undefined;
		this.expanded = !this.expanded;
		if (this.expanded) this.openIds.add(this.rowId);
		else this.openIds.delete(this.rowId);
		this.box = this.build();
		return { handled: true };
	}

	invalidate(): void {
		this.box?.invalidate();
	}
}

class DecisionHintComponent extends DecisionRow {
	constructor(rowId: string, prompt: string, theme: Theme, expanded: boolean) {
		super(rowId, prompt, theme, getExpandedHintIds(), expanded);
	}

	protected label(theme: Theme, expanded: boolean): string {
		return `${theme.fg("muted", "⏱")} ${this.prefix(theme)}${theme.fg("accent", "Sending decision message")}${this.toggleHint(expanded)}`;
	}
}

class DecisionCardComponent extends DecisionRow {
	constructor(
		rowId: string,
		private readonly data: DecisionCardData,
		theme: Theme,
		expanded: boolean,
	) {
		super(rowId, data.reply ?? "", theme, getExpandedCardIds(), expanded);
	}

	protected label(theme: Theme, expanded: boolean): string {
		const outcome =
			this.data.outcome === "stop" && this.data.decision === "wait_user"
				? WAIT_USER_LABEL
				: (OUTCOME_LABEL[this.data.outcome] ?? this.data.outcome);
		const paused =
			this.data.outcome === "stop" && this.data.suspended ? ` ${theme.fg("dim", "· monitoring paused")}` : "";
		const noCheck = this.data.proactive ? ` ${theme.fg("dim", "· no check")}` : "";
		// One glitch reads like the plain label; two or more in a row reads like a broken model.
		const streakSuffix =
			this.data.outcome === "empty" && this.data.emptyStreak && this.data.emptyStreak > 1
				? ` ${theme.fg("dim", `· ${this.data.emptyStreak} in a row`)}`
				: "";
		const label =
			this.data.outcome === "empty" && this.data.reply && !this.data.reply.startsWith(EMPTY_REPLY_NOTE)
				? MISTAKE_LABEL
				: outcome;
		return `${theme.fg("muted", "⏱")} ${this.prefix(theme)}${theme.fg("accent", label)}${streakSuffix}${this.toggleHint(expanded)}${paused}${noCheck}`;
	}
}

export function registerDecisionCardRenderers(pi: ExtensionAPI): void {
	pi.registerMessageRenderer(DECISION_MESSAGE_TYPE, (message, { expanded }, theme) => {
		const details = message.details as { exchangeId?: unknown } | undefined;
		const exchangeId = typeof details?.exchangeId === "string" ? details.exchangeId : "";
		const prompt = typeof message.content === "string" ? message.content : "";
		return new DecisionHintComponent(exchangeId, prompt, theme, expanded || getExpandedHintIds().has(exchangeId));
	});
	pi.registerEntryRenderer(DECISION_ENTRY_TYPE, (entry, { expanded }, theme) => {
		const data = entry.data as DecisionCardData;
		return new DecisionCardComponent(
			entry.id ?? data.exchangeId,
			data,
			theme,
			expanded || getExpandedCardIds().has(entry.id ?? data.exchangeId),
		);
	});
}
