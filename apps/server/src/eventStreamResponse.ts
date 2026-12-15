import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpServerResponse } from "effect/http";

// Cloudflare closes idle streams after about 100 seconds.
export const EVENT_STREAM_HEARTBEAT_INTERVAL = Duration.seconds(20);

// no-transform keeps the compression middleware and proxies from buffering the stream.
export const EVENT_STREAM_HEADERS = {
  "cache-control": "no-store, no-transform",
  "x-accel-buffering": "no",
} as const;

/** Server-sent events with a heartbeat, never cached or buffered on the way. */
export const eventStreamResponse = <A>(
  events: Stream.Stream<A>,
  encode: (event: A) => Effect.Effect<string, Schema.SchemaError>,
) => {
  const data = events.pipe(
    Stream.mapEffect((event) =>
      encode(event).pipe(
        Effect.map((json) => [`data: ${json}\n\n`]),
        // The reader misses one update instead of the whole stream.
        Effect.catch(() =>
          Effect.logWarning("Dropped a stream event that failed to encode.").pipe(Effect.as([])),
        ),
      ),
    ),
    Stream.flattenIterable,
  );
  const heartbeat = Stream.tick(EVENT_STREAM_HEARTBEAT_INTERVAL).pipe(
    Stream.map(() => ": ping\n\n"),
  );
  return HttpServerResponse.stream(
    data.pipe(Stream.merge(heartbeat, { haltStrategy: "left" }), Stream.encodeText),
    {
      contentType: "text/event-stream",
      headers: EVENT_STREAM_HEADERS,
    },
  );
};
