import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveAdvisor, resolveAdvisorModel } from "./core/config";
import { setupFlightRecorder } from "./core/flight-recorder";
import { registerPaneFlags, resolveProcessRole } from "./core/pane";
import { launchSub } from "./launch/launch";
import { taskMode, verificationMode, webResearchMode } from "./modes/types";
import { setupAppendTool } from "./session/append-tool";
import { setupSubagentCompletion } from "./session/completion";
import { setupSubagentSelfCheck } from "./session/gate";
import { setupSubagentReaper } from "./session/reap";
import { setupVerificationGate } from "./session/verification-gate";
import { setupWriteFence } from "./session/write-fence";
import { notifyAdvisorMissingModel, setupAdvisor, setupAdvisorModelGuard } from "./tools/advisor";
import { type SessionAdvisor, setupAdvisorSettings } from "./tools/advisor-settings";
import { setupSpawnSub } from "./tools/spawn-sub";
import { setupVerification } from "./tools/verification";
import { setupVerificationSettings } from "./tools/verification-settings";
import { setupWebResearch } from "./tools/web-research";
import { registerAgentWidgetEntry, setupAgentWidget } from "./ui/agent-widget";
import { setupAttachCommand } from "./ui/attach-command";
import { registerSubagentEntryRenderers } from "./ui/subagent-entries";

export default async function (pi: ExtensionAPI) {
	// declares the pane CLI flags so pi accepts them; the pane branch below reads process.argv,
	// because pi applies flag values only after extensions load
	registerPaneFlags(pi);

	setupFlightRecorder();

	const role = resolveProcessRole();

	if (role.kind === "sub") {
		// no delegation tools inside a pane: nesting is off by design
		setupSubagentSelfCheck(pi, role);
		setupSubagentCompletion(pi, role);
		// both inert unless the launch passed --pi-kit-artifact
		setupWriteFence(pi);
		setupAppendTool(pi);
		return;
	}

	// a pane left behind keeps running commands on the user's machine with nobody watching
	setupSubagentReaper(pi);

	setupAttachCommand(pi);

	// the entry renderer owns the widget; the session_start handler appends the marker entry
	registerAgentWidgetEntry(pi);
	setupAgentWidget(pi);

	registerSubagentEntryRenderers(pi);

	const advisor = resolveAdvisor();
	const advisorSession: SessionAdvisor = { enabled: advisor.enabled, model: advisor.model };
	// guard first: it updates state from ctx.model on session_start, so the notices below see the end state
	if (advisor.enabled && advisor.model) {
		setupAdvisorModelGuard(pi, advisor.disabledModels, advisorSession);
	}
	// registered even when off, otherwise there is no way to turn advisor back on
	setupAdvisorSettings(pi, advisorSession);
	if (advisor.enabled && advisor.model) {
		const sessionModel = advisor.model;
		setupAdvisor(pi, sessionModel, () => {
			// re-read per call so a /advisor panel change applies next call; fall back to the start-of-session model
			return resolveAdvisorModel() ?? sessionModel;
		});
	} else if (advisor.missingModel) {
		notifyAdvisorMissingModel(pi);
	}

	setupWebResearch(pi, (question, context, _sessionFile, parentSessionId, _userWords, writeOptions) =>
		launchSub(pi, question, context, webResearchMode, [], { parentSessionId, writeOptions }),
	);

	setupSpawnSub(pi, (question, context, _sessionFile, parentSessionId, _userWords, writeOptions) =>
		launchSub(pi, question, context, taskMode, [], { parentSessionId, writeOptions }),
	);

	// tool always registered; when verificationEnabled resolves false, session_start deactivates it
	// (not exposed to the model) and the gate reads its enabled flag at decision time, not load time
	const verificationGate = setupVerificationGate(pi);
	setupVerification(pi, verificationGate, (question, context, _sessionFile, parentSessionId, userWords, writeOptions) =>
		launchSub(pi, question, context, verificationMode, [], { parentSessionId, userWords, writeOptions }),
	);
	setupVerificationSettings(pi);
}
