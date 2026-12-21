  const handoffMessages = context.messages ?? [];
  let handoffStart = -1;
  for (let index = handoffMessages.length - 1; index >= 0; index -= 1) {
    const message = handoffMessages[index];
    const text = (Array.isArray(message.content) ? message.content : [{ text: message.content }]).map(part => part?.text ?? "").join("");
    if (message.role === "user" && (text.startsWith("COMPUTER-HANDOFF-E2E") || text.startsWith("[from: tron-home; kind: brief"))) { handoffStart = index; break; }
  }
  const handoffScenario = handoffStart < 0 ? undefined : /COMPUTER-HANDOFF-E2E (native|home|worker-task|worker|chrome|decision)/u.exec(JSON.stringify(handoffMessages[handoffStart]))?.[1];
  if (handoffScenario) {
    const step = handoffMessages.slice(handoffStart + 1).filter(message => message.role === "toolResult").length;
    const call = (name, args, id) => fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" });
    const observe = id => call("computer", { tool: "get_window_state", arguments: { pid: __FINDER__, window_id: 3012 } }, id);
    if (handoffScenario === "worker") {
      if (step === 0) return call("delegate", { taskId: "handoff-worker", target: __WORKSPACE__, title: "Hand-off worker", intent: "COMPUTER-HANDOFF-E2E worker-task: hand the synthetic window to the iPhone, then observe it again and report." }, "home-delegate");
      return fauxAssistantMessage("Home delegated the hand-off worker.");
    }
    if (handoffScenario === "chrome") {
      const chrome = (args, id) => call("chrome", { tab: 7, ...args }, id);
      if (step === 0) return chrome({ action: "handoff" }, "chrome-offer");
      if (step === 1) return chrome({ action: "click", ref: "e0" }, "chrome-early");
      if (step === 2) return chrome({ action: "snapshot" }, "chrome-fresh");
      if (step === 3) return chrome({ action: "screenshot" }, "chrome-next");
      return fauxAssistantMessage("Chrome hand-off returned; fresh snapshot completed.");
    }
    if (handoffScenario === "decision") {
      if (step === 0) return observe("handoff-observe");
      if (step === 1) return fauxAssistantMessage([
        fauxToolCall("decision", { action: "post", key: "handoff-decision", kind: "choice", category: "hands-on", pattern: "one-off", title: "Sign in on the Mac",
          question: "Take over the Mac to finish signing in?", context: "The agent waits on a login only you can pass.",
          options: [{ id: "take", label: "Take over", consequence: "You sign in, then hand back" }, { id: "later", label: "Later", consequence: "The agent keeps waiting" }],
          recommended: "take", why: "Only you can pass the login", blocks: { text: "The login" }, sources: [{ kind: "handoff" }] }, { id: "handoff-decision" }),
        fauxToolCall("computer", { tool: "handoff", arguments: { pid: __FINDER__, window_id: 3012 } }, { id: "handoff-offer" })], { stopReason: "toolUse" });
      if (step === 3) return observe("handoff-resume-observe");
      if (step === 4) {
        const posted = JSON.stringify(handoffMessages.find(message => message.role === "toolResult" && message.toolCallId === "handoff-decision")?.content ?? "");
        return call("decision", { action: "withdraw", id: /dc-[0-9a-f-]{36}/u.exec(posted)?.[0] ?? "missing", reason: "The hand-off it asked for was handed back." }, "handoff-withdraw");
      }
      return fauxAssistantMessage("Decision hand-off returned; fresh observation completed.");
    }
    if (step === 0) return observe("handoff-observe");
    if (step === 1) return call("computer", { tool: "handoff", arguments: { pid: __FINDER__, window_id: 3012 } }, "handoff-offer");
    if (step === 2) return observe("handoff-resume-observe");
    if (handoffScenario === "worker-task") return call("report", { resultId: "handoff-worker-result", outcome: "final", text: "Worker continued after Hand Back.", evidence: ["fresh observation after Hand Back"] }, "worker-report");
    return fauxAssistantMessage("Synthetic handoff returned; fresh observation completed.");
  }
