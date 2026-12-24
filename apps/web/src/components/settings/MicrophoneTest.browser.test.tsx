import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { createWorkspaceFocusController } from "../../lib/workspaceFocus";
import { MicrophoneTest } from "./MicrophoneTest";
import { SettingsTestWorkspace } from "./settingsTestWorkspace";

it("keeps the keyboard on the test controls from opening the microphone to cancelling", async () => {
  using cleanup = new DisposableStack();
  const controller = createWorkspaceFocusController(document);
  cleanup.defer(() => controller.dispose());
  const audio = new AudioContext();
  cleanup.defer(() => void audio.close());
  const stream = audio.createMediaStreamDestination().stream;
  const opening = Promise.withResolvers<MediaStream>();
  using _getUserMedia = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockReturnValue(opening.promise);
  await using screen = await render(
    <SettingsTestWorkspace>
      <button type="button">First control on the page</button>
      <MicrophoneTest microphoneId="" onMicrophoneAccess={() => {}} />
    </SettingsTestWorkspace>,
  );
  const test = screen.getByRole("button", { name: "Test microphone" });
  (test.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");

  const stop = screen.getByRole("button", { name: "Stop recording" });
  await expect.element(stop).toHaveAttribute("aria-disabled", "true");
  await expect.element(stop).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByText("Opening microphone…")).toBeInTheDocument();

  opening.resolve(stream);
  await expect.element(stop).not.toHaveAttribute("aria-disabled");
  await expect.element(stop).toHaveFocus();

  const cancel = screen.getByRole("button", { name: "Cancel microphone test" });
  (cancel.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(test).toHaveFocus();
});
