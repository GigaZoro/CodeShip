import * as Console from "effect/Console";
import * as Schema from "effect/Schema";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export const printJson = (value: unknown) => Console.log(encodeJson(value));
