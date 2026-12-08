import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";

/** Records the spans started under `trace`, including by fibers forked inside it. */
export const countSpans = Effect.map(Effect.tracer, (base) => {
  const counts = new Map<string, number>();
  const tracer = Tracer.make({
    span(options) {
      counts.set(options.name, (counts.get(options.name) ?? 0) + 1);
      return base.span(options);
    },
  });
  return {
    trace: Effect.withTracer(tracer),
    /** App span names started at least `limit` times, so one per item of a `limit`-item input. */
    repeated: (limit: number) =>
      [...counts].filter(([name, count]) => count >= limit && !name.startsWith("sql.")),
  };
});
