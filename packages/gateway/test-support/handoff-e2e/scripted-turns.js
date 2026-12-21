  const handoffMessages = context.messages ?? [];
  let handoffStart = -1;
  for (let index = handoffMessages.length - 1; index >= 0; index -= 1) {
    const message = handoffMessages[index];
    const text = (Array.isArray(message.content) ? message.content : [{ text: message.content }]).map(part => part?.text ?? "").join("");
    if (message.role === "user" && (text.startsWith("COMPUTER-HANDOFF-E2E") || text.startsWith("[from: tron-home; kind: brief"))) { handoffStart = index; break; }
  }
  const handoffScenario = handoffStart < 0 ? undefined : /COMPUTER-HANDOFF-E2E (native|home|worker-task|worker|chrome)/u.exec(JSON.stringify(handoffMessages[handoffStart]))?.[1];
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
    if (step === 0) return observe("handoff-observe");
    if (step === 1) return call("computer", { tool: "handoff", arguments: { pid: __FINDER__, window_id: 3012 } }, "handoff-offer");
    if (step === 2) return observe("handoff-resume-observe");
    if (handoffScenario === "worker-task") return call("report", { resultId: "handoff-worker-result", outcome: "final", text: "Worker continued after Hand Back.", evidence: ["fresh observation after Hand Back"] }, "worker-report");
    return fauxAssistantMessage("Synthetic handoff returned; fresh observation completed.");
  }
