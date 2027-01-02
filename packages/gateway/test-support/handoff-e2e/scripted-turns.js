  const guide = { task: "Review test window", action: "Tap", target: "the blue sample", landmark: "left column", until: "the sample opens.", resume: "check the sample and finish the review." };
  const handoffMessages = context.messages ?? [];
  let handoffStart = -1;
  for (let index = handoffMessages.length - 1; index >= 0; index -= 1) {
    const message = handoffMessages[index];
    const text = (Array.isArray(message.content) ? message.content : [{ text: message.content }]).map(part => part?.text ?? "").join("");
    if (message.role === "user" && (text.startsWith("COMPUTER-HANDOFF-E2E") || text.startsWith("[from: tron-home; kind: brief"))) { handoffStart = index; break; }
  }
  const handoffScenario = handoffStart < 0 ? undefined : /COMPUTER-HANDOFF-E2E (native|home|worker-task|worker|chrome|decision|approval)/u.exec(JSON.stringify(handoffMessages[handoffStart]))?.[1];
  if (handoffScenario) {
    const step = handoffMessages.slice(handoffStart + 1).filter(message => message.role === "toolResult").length;
    const call = (name, args, id) => fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" });
    const observe = id => call("computer", { tool: "get_window_state", arguments: { pid: __FINDER__, window_id: 3012 } }, id);
    if (handoffScenario === "worker") {
      if (step === 0) return call("delegate", { parent: "standalone", taskId: "handoff-worker", target: __WORKSPACE__, title: "Hand-off worker", intent: "COMPUTER-HANDOFF-E2E worker-task: hand the synthetic window to the iPhone, then observe it again and report." }, "home-delegate");
      return fauxAssistantMessage("Home delegated the hand-off worker.");
    }
    if (handoffScenario === "chrome") {
      const chrome = (args, id) => call("chrome", { tab: 7, ...args }, id);
      if (step === 0) return chrome({ action: "handoff", guide }, "chrome-offer");
      if (step === 1) return chrome({ action: "click", ref: "e0" }, "chrome-early");
      if (step === 2) return chrome({ action: "snapshot" }, "chrome-fresh");
      if (step === 3) return chrome({ action: "screenshot" }, "chrome-next");
      return fauxAssistantMessage("Chrome hand-off returned; fresh snapshot completed.");
    }
    if (handoffScenario === "approval") {
      if (step === 0) return call("decision", { action: "post", key: "fixture-access", kind: "choice", category: "access", pattern: "one-off",
        title: "Test workspace", question: "Allow access to the test workspace?", context: "This is a synthetic request. No access changes.",
        options: [{ id: "allow", label: "Allow access", consequence: "Record the choice only." },
          { id: "decline", label: "Keep closed", consequence: "Make no change." }],
        recommended: "decline", why: "The test does not require access.", blocks: { text: "Test workspace access" } }, "fixture-approval");
      return fauxAssistantMessage("Workspace decision ready.");
    }
    if (step === 0) return observe("handoff-observe");
    if (step === 1) return call("computer", { tool: "handoff", guide, arguments: { pid: __FINDER__, window_id: 3012 } }, "handoff-offer");
    if (step === 2) return observe("handoff-resume-observe");
    if (handoffScenario === "decision") {
      const results = handoffMessages.slice(handoffStart + 1).filter(message => message.role === "toolResult");
      if (results.length !== 3 || results.some(result => result.isError) || results[2].toolCallId !== "handoff-resume-observe") {
        return fauxAssistantMessage("Hand-off not verified.");
      }
      return fauxAssistantMessage("Decision hand-off returned; fresh observation completed.");
    }
    if (handoffScenario === "worker-task") return call("report", { resultId: "handoff-worker-result", outcome: "final", text: "Worker continued after Hand Back.", evidence: ["fresh observation after Hand Back"] }, "worker-report");
    return fauxAssistantMessage("Synthetic handoff returned; fresh observation completed.");
  }
