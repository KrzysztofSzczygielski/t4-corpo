import * as Effect from "effect/Effect";

import { runBrowserTask } from "../../../helper/browserHelper.ts";
import * as HelperModel from "../../../helper/HelperModel.ts";
import * as ScreenHelper from "../../../helper/ScreenHelper.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as PreviewAutomationBroker from "../../PreviewAutomationBroker.ts";
import { assertFullAccess, loadCaller } from "../../threadAccess.ts";
import { BrowserHelperToolkit, ScreenHelperToolkit } from "./tools.ts";

export const layerBrowser = McpToolAccess.toLayer(BrowserHelperToolkit, {
  browser_task: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.requireThreadMcpCapability("preview");
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const helper = yield* HelperModel.HelperModel;
      return yield* runBrowserTask(
        input,
        (operation, operationInput, tabId) =>
          broker.invoke({
            scope,
            operation,
            input: operationInput,
            ...(tabId === undefined ? {} : { tabId }),
          }),
        helper.open,
      );
    }),
  ),
});

export const layerScreen = McpToolAccess.toLayer(ScreenHelperToolkit, {
  screen_task: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      if (input.mode === "do") {
        // Clicking reaches every program of the user's, which no narrower mode allows.
        yield* assertFullAccess(
          yield* loadCaller(),
          "Operating the user's programs needs a thread with full access, outside plan mode. `mode:'show'` works.",
        );
      }
      const helper = yield* ScreenHelper.ScreenHelper;
      const { status, answer, window } = yield* helper.run(input);
      return { status, answer, ...(window === undefined ? {} : { window }) };
    }),
  ),
});
