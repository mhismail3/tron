# Real-Gateway computer handoff E2E seam

This is opt-in test support for `RealGatewayHandoffUITests`. The default
`ios-gateway-e2e-test` launch path is unchanged. Set
`TRON_E2E_HANDOFF_TEST_ONLY=1` to admit the `testRealGateway*Handoff*` selectors and start the isolated
Gateway with `preload.mjs`, which also refuses to run outside the `tron-ios-e2e` machine group; without the flag those selectors are refused and the Gateway starts as before.

The preload enables `+computer` and `+chrome` in the isolated fixture's `settings.json`,
modifies only its `tron-e2e.ts` extension and installs a Node loader for
`native-capture-transport.js`. The loader supplies
protocol-shaped, in-process native-host replies; it never loads the installed
native-capture addon. The driver shim serves the endpoint's driver socket, in a private directory created for
this run and handed to the loader, with `../fake-cua-daemon.mjs` (pinned metadata,
`synthetic-cua-driver.mjs` per call) and intercepts only the
hard-coded CUA driver's `describe` and the osascript console probe (the same line-oriented
`console-probe-fixture.mjs` used by the Gateway handoff tests). It reports one synthetic window (window 3012)
owned by Finder so the normal live `codesign`/`plutil` identity path still runs, and one synthetic
Google Chrome window (pid 424242, window 9) with a single page area for the Chrome journey.
No CUA command reaches Finder or another real window. A synthetic click writes a
marker under the isolated fixture's HOME, changing the next PNG. Codesign,
plutil and all other child commands remain real. The driver records its
operation timestamps to the isolated `~/.tron/handoff-driver-events.jsonl`.

Six on-demand journeys share the seam; the prompt picks the scripted turns:
`testRealGatewayComputerHandoffRoundTrip` (ordinary chat, native window, leaving the app and resuming with
Take Over), `testRealGatewayHomeHandoff` (Home's own `computer`), `testRealGatewayWorkerHandoff` (Home
delegates; the worker's chat is opened from Home's task sheet) and `testRealGatewayDecisionHandoff` (one bound handoff creates its own direct Decision Center
invitation and retires without an answer), `testRealGatewayApprovalWithoutHandoff` (ordinary access
choice without control), plus `testRealGatewayChromeHandoff` from the chat action
(`synthetic-chrome.mjs` runs the bridge's rendered service worker against its native host script with
synthetic `chrome` APIs; only the Google-Chrome codesign requirement for the synthetic pid 424242 is
answered by the preload). Run one at a time with the simulator slot free and a short state directory (the
Chrome bridge socket path must stay short):

```bash
TRON_E2E_HANDOFF_TEST_ONLY=1 TRON_IOS_E2E_STATE_DIR=/tmp/thc TRON_IOS_E2E_NO_INSTALL=1 \
scripts/ios-gateway-e2e-test run-ui --only-testing TronMobileUITests/RealGatewayHandoffUITests/testRealGatewayChromeHandoff
```

Each control journey taps ten times, waiting for a changed frame each time, hands back and waits for the agent's
continuation. The app logs `computer.handoff.input-to-changed-frame` and
`computer.handoff.takeover-to-frame` durations to the fixture's `app-log`; Gateway handler times are the
`computer.handoff` lines in its `gateway.jsonl`.
