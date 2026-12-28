// @effect-diagnostics nodeBuiltinImport:off - the test cuts and stops real Node streams.
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import { describe, expect, it } from "vite-plus/test";

import { createLineReader } from "./lineReader.ts";

describe("createLineReader", () => {
  it("gives each whole line, however its bytes are cut into chunks", async () => {
    const bytes = Buffer.from("€\r\n\nb\n");
    for (let cuts = 0; cuts < 2 ** (bytes.length - 1); cuts++) {
      const stream = new NodeStream.PassThrough();
      const reader = createLineReader(stream);
      let start = 0;
      for (let end = 1; end <= bytes.length; end++) {
        const cutHere = end === bytes.length || (cuts & (1 << (end - 1))) !== 0;
        if (!cutHere) continue;
        stream.write(bytes.subarray(start, end));
        start = end;
      }
      const read = [await reader.nextLine(), await reader.nextLine(), await reader.nextLine()];
      expect(read).toEqual(["€", "", "b"]);
    }
  });

  it.each([
    { reason: "ended", stop: (stream: NodeStream.Duplex) => stream.end() },
    { reason: "closed", stop: (stream: NodeStream.Duplex) => stream.destroy() },
    {
      reason: "failed (connection reset)",
      stop: (stream: NodeStream.Duplex) => stream.destroy(new Error("connection reset")),
    },
  ])("rejects with the unfinished text when the stream $reason", async ({ reason, stop }) => {
    const stream = new NodeStream.PassThrough();
    const reader = createLineReader(stream);
    stream.write("whole\nhalf a li");
    expect(await reader.nextLine()).toBe("whole");

    const waiting = reader.nextLine();
    stop(stream);

    const message = `The stream ${reason} before the next whole line. Unfinished text: "half a li"`;
    await expect(waiting).rejects.toThrow(message);
    await expect(reader.nextLine()).rejects.toThrow(message);
    await expect(createLineReader(stream).nextLine()).rejects.toThrow(`The stream ${reason}`);
  });

  it("gives the lines it read before the stream ended", async () => {
    const stream = new NodeStream.PassThrough();
    const reader = createLineReader(stream);
    stream.end("one\ntwo\n");
    await NodeEvents.EventEmitter.once(stream, "close");

    expect([await reader.nextLine(), await reader.nextLine()]).toEqual(["one", "two"]);
    await expect(reader.nextLine()).rejects.toThrow("The stream ended");
  });
});
