import { GO_DESTINATION_IDS, type GoDestinationId } from "@t3tools/shared/navigationDestinations";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopApplicationMenu from "../../window/DesktopApplicationMenu.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

const GoDestinationIdSchema = Schema.Literals(
  GO_DESTINATION_IDS as readonly [GoDestinationId, ...GoDestinationId[]],
);

export const setNavigationAvailability = makeIpcMethod({
  channel: IpcChannels.SET_NAVIGATION_AVAILABILITY_CHANNEL,
  payload: Schema.Array(GoDestinationIdSchema),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.navigationAvailability.set")(function* (hidden) {
    yield* (yield* DesktopApplicationMenu.DesktopApplicationMenu).setHiddenDestinations(hidden);
  }),
});
