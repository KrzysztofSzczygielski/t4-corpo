/** T4: import before anything that can create a session; Chromium reads switches at startup. */
import { readEgressAllowlist } from "@t3tools/shared/egressGuard";
import * as Electron from "electron";

import { egressSwitches } from "./egressSwitches.ts";

for (const [name, value] of egressSwitches(readEgressAllowlist())) {
  if (value === undefined) Electron.app.commandLine.appendSwitch(name);
  else Electron.app.commandLine.appendSwitch(name, value);
}
