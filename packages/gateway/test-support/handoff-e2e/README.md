# Real-Gateway computer handoff E2E seam

This is opt-in test support for `RealGatewayHandoffUITests`. The default
`ios-gateway-e2e-test` launch path is unchanged. Set
`TRON_E2E_HANDOFF_TEST_ONLY=1` to admit the one selector and start the isolated
Gateway with `preload.mjs`, which also refuses to run outside the `tron-ios-e2e` machine group; without the flag the selector is refused and the Gateway starts as before.

The preload enables `+computer` in the isolated fixture's `settings.json`,
modifies only its `tron-e2e.ts` extension and installs a Node loader for
`native-capture-transport.js`. The loader supplies
protocol-shaped, in-process native-host replies; it never loads the installed
native-capture addon. The driver shim intercepts only the hard-coded CUA driver
and the osascript console probe. It reports one synthetic window (window 3012)
owned by Finder so the normal live `codesign`/`plutil` identity path still runs.
No CUA command reaches Finder or another real window. A synthetic click writes a
marker under the isolated fixture's HOME, changing the next PNG. Codesign,
plutil and all other child commands remain real. The driver records its
operation timestamps to the isolated `~/.tron/handoff-driver-events.jsonl`.

Run it with the simulator slot free:

```bash
TRON_E2E_HANDOFF_TEST_ONLY=1 \
TRON_IOS_E2E_STATE_DIR="$PWD/.scratch/handoff-e2e" \
TRON_IOS_E2E_NO_INSTALL=1 \
scripts/ios-gateway-e2e-test run-ui \
  --only-testing TronMobileUITests/RealGatewayHandoffUITests/testRealGatewayComputerHandoffRoundTrip
```

The scripted turn observes the synthetic window, offers it, and after Hand Back observes it again and
answers. The test prints `HANDOFF_E2E_MS` with the first frame after Take Over, ten tap-to-changed-frame
durations and Hand Back to the agent's answer, measured as XCTest wall time: a changed frame is detected by
screenshot polling, which adds up to about a second. Gateway handler times are the `computer.handoff`
log lines in the fixture's `gateway.jsonl`.
