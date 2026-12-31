import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AntigravityAuthMethod } from "@t3tools/contracts/settings";
import { watchWait } from "@t3tools/shared/AwakeTime";
import type * as AcpErrors from "effect-acp/errors";
import * as Effect from "effect/Effect";

import { DriverNetworkProbe } from "../orchestration-v2/NetworkProbe.ts";
import {
  antigravitySignInUnconfirmedError,
  isAntigravityBrowserSignInRequest,
  readAntigravitySignIn,
} from "./antigravityAuthSupport.ts";

const GOOGLE_TOKEN_HOST = "oauth2.googleapis.com";

/**
 * Tells a Google sign-in that was refused from one that could not be checked.
 *
 * The runtime asks for a browser sign-in either way, so its answer counts only when the machine
 * stayed awake and Google was reachable. Google can still have answered too late, so the sign-in is
 * refused at the second attempt that counts.
 */
export const makeAntigravitySignInCheck = Effect.gen(function* () {
  const canReach = yield* DriverNetworkProbe;
  let counted: { readonly refreshToken: string } | undefined;

  /** The saved sign-in works, or a new one has just replaced it. */
  const accepted = Effect.sync(() => {
    counted = undefined;
  });

  /** Watches one use of the saved sign-in, by a process with `environment`, until the scope closes. */
  const attempt = Effect.fn("AntigravitySignInCheck.attempt")(function* (
    environment: NodeJS.ProcessEnv,
  ) {
    const earlier = counted;
    const wait = yield* watchWait;
    return {
      /** Whether the runtime's request to sign in means that this sign-in no longer works. */
      refused: Effect.fn("AntigravitySignInCheck.refused")(function* (
        refreshToken: string | undefined,
      ) {
        if (refreshToken === undefined) return true;
        const { slept, stalled } = yield* wait;
        const reachable = !slept && !stalled && (yield* canReach([GOOGLE_TOKEN_HOST], environment));
        if (reachable) {
          // Attempts that overlap can all fail for one reason, so they count once.
          if (counted?.refreshToken !== refreshToken) counted = { refreshToken };
          else if (counted === earlier) return true;
        }
        yield* Effect.logWarning("Antigravity's saved Google sign-in could not be confirmed.", {
          slept,
          stalled,
          reachable,
        });
        return false;
      }),
    };
  });
  return { attempt, accepted };
});

export type AntigravitySignInCheck = Effect.Success<typeof makeAntigravitySignInCheck>;
export type AntigravitySignInAttempt = Effect.Success<
  ReturnType<AntigravitySignInCheck["attempt"]>
>;

/** A runtime's failure, once it is known whether it means that the saved sign-in is gone. */
export const resolveAntigravitySignInFailure = Effect.fn("resolveAntigravitySignInFailure")(
  function* (input: {
    readonly cause: AcpErrors.AcpError;
    readonly signIn: AntigravitySignInAttempt;
    readonly profileDirectory: string;
    readonly authMethod: AntigravityAuthMethod;
    readonly instanceId: ProviderInstanceId;
  }) {
    if (!isAntigravityBrowserSignInRequest(input.cause)) return input.cause;
    const refused = yield* readAntigravitySignIn(input.profileDirectory, input.authMethod).pipe(
      Effect.flatMap((saved) => input.signIn.refused(saved?.refreshToken)),
      Effect.catch((error) =>
        Effect.logWarning("Antigravity's saved sign-in could not be read.", {
          instanceId: input.instanceId,
          reason: error.reason._tag,
        }).pipe(Effect.as(false)),
      ),
    );
    return refused ? input.cause : antigravitySignInUnconfirmedError(input.instanceId);
  },
);
