// @effect-diagnostics nodeBuiltinImport:off - tests read the raw streams of child processes and sockets.
import type * as NodeStream from "node:stream";
import * as NodeStringDecoder from "node:string_decoder";

/**
 * Reads whole lines from a live stream, such as a child's stdout or a socket. Once the stream
 * ended, closed or failed, `nextLine` gives the lines it already has, then rejects with the reason
 * and the unfinished text. A test whose line never comes fails there, not at its time limit.
 */
export const createLineReader = (stream: NodeStream.Readable) => {
  const decoder = new NodeStringDecoder.StringDecoder("utf8");
  const lines: Array<string> = [];
  const waiters: Array<(line: string | undefined) => void> = [];
  let partial = "";
  let stopped: string | undefined;

  const stop = () => {
    if (stopped !== undefined) return;
    partial += decoder.end();
    if (stream.errored) stopped = `failed (${stream.errored.message})`;
    else stopped = stream.readableEnded ? "ended" : "closed";
    for (const resolve of waiters.splice(0)) resolve(undefined);
  };

  stream.on("data", (chunk: Buffer | string) => {
    partial += typeof chunk === "string" ? chunk : decoder.write(chunk);
    const parts = partial.split("\n");
    partial = parts.pop() ?? "";
    for (const part of parts) {
      const line = part.replace(/\r$/, "");
      const resolve = waiters.shift();
      if (resolve === undefined) lines.push(line);
      else resolve(line);
    }
  });
  stream.on("end", stop).on("error", stop).on("close", stop);
  // A stream that is already over sends no more events.
  if (stream.readableEnded || stream.destroyed) stop();

  return {
    nextLine: async (): Promise<string> => {
      let line = lines.shift();
      if (line === undefined && stopped === undefined) {
        line = await new Promise<string | undefined>((resolve) => waiters.push(resolve));
      }
      if (line !== undefined) return line;
      // Built here, after the wait, so its stack names the caller that wanted the line.
      throw new Error(
        `The stream ${stopped} before the next whole line. Unfinished text: ${JSON.stringify(partial)}`,
        { cause: stream.errored ?? undefined },
      );
    },
  };
};
