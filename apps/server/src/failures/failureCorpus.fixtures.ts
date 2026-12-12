import type { LocalFailure } from "./failureExport.ts";

const occurrence = {
  component: "delegation",
  operation: "delegate_task",
  producer: "mcp",
  time: "2026-12-01T00:00:00Z",
  machine: "replica-a",
  evidence: "local-row-1",
} as const;

const codexRefusal = {
  variant: { provider: "codex" },
  catalogAdvertised: true,
} as const;

const solUltra = "Model gpt-6.2-sol does not support reasoningEffort=ultra.";
const astraMax = 'The model "gpt-6.2-astra" does not support "reasoningEffort=max".';

const providerTurnStart = {
  component: "provider",
  operation: "turn_start",
  producer: "provider",
} as const;

// Keep only the ledger dimensions and code. Neither raw payloads nor local identifiers belong here.
const recorded = { component: "codeship", producer: "codeship", operation: "error" } as const;

const corpusInputs = {
  solUltra: {
    ...codexRefusal,
    variant: { provider: "codex", model: "gpt-6.2-sol", effort: "ultra" },
    message: solUltra,
  },
  solMax: { ...codexRefusal, message: "Model gpt-6.2-sol does not support reasoningEffort=max." },
  astraUltra: {
    ...codexRefusal,
    message: "Model gpt-6.2-astra does not support reasoningEffort=ultra.",
  },
  astraMax: { ...codexRefusal, message: astraMax },
  maskedRefusal: {
    ...codexRefusal,
    maskedTemplate: "model <MODEL> does not support reasoningEffort=<EFFORT>",
  },
  typedRefusal: { ...codexRefusal, code: "reasoning_effort_refused" },
  bareRefusal: { ...codexRefusal, message: "does not support reasoningEffort=ultra" },
  bypass: { ...codexRefusal, message: solUltra, catalogAdvertised: false },
  unknownCatalog: { ...codexRefusal, message: solUltra, catalogAdvertised: null },
  otherOperation: { ...codexRefusal, message: solUltra, operation: "turn_start" },
  otherComponent: { ...codexRefusal, message: solUltra, component: "provider" },
  otherProvider: { ...codexRefusal, message: solUltra, variant: { provider: "claude" } },
  rateLimited: {
    ...codexRefusal,
    message: "Model gpt-6.2-sol request 123 returned HTTP status 429",
  },
  rateLimitedAgain: {
    ...codexRefusal,
    message: "Model gpt-6.2-astra request 9000000 returned HTTP status 429",
  },
  codedRateLimit: { ...codexRefusal, message: solUltra, code: "429" },
  badRequest: {
    ...codexRefusal,
    message: "Model gpt-6.2-sol request 123 returned HTTP status 400",
  },
  badRequestAgain: {
    ...codexRefusal,
    message: "Model gpt-6.2-astra request 432 returned HTTP status 400",
  },
  checkoutUnix: {
    message:
      "Failed to open /srv/sandbox for job 8a0f867a-c303-4d4d-b295-c264a9bb5e85 at commit 7b321cdee",
  },
  checkoutWindows: {
    message:
      "Failed to open C:\\Sandbox for job 9c6df1dc-ea4d-45cd-8fb2-54ea06f534a5 at commit 4e1b5b3b0",
  },
  checkoutMasked: { maskedTemplate: "Failed to open <PATH> for job <UUID> at commit <SHA>" },
  checkoutQuoted: {
    message:
      'Failed to open "/tmp/9c6df1dc-ea4d-45cd-8fb2-54ea06f534a5/Some Folder" for job 8a0f867a-c303-4d4d-b295-c264a9bb5e85 at commit 7b321cdee',
  },
  checkoutDifferent: {
    message:
      "Failed to close /srv/sandbox for job 8a0f867a-c303-4d4d-b295-c264a9bb5e85 at commit 7b321cdee",
  },
  modelEffort: { message: "Model claude-sonnet-4-6 could not apply effort=high to request 91" },
  modelEffortAgain: { message: "Model gpt-6.2-astra could not apply effort=ultra to request 92" },
  rpcSignIn: { message: "Session 122 refused with JSON-RPC code -32000" },
  rpcSignInAgain: { message: "Session 456 refused with JSON-RPC code -32000" },
  rpcOther: { message: "Session 122 refused with JSON-RPC code -32603" },
  rpcJsonSignIn: { message: 'Session 122 refused with {"code":-32000}' },
  rpcJsonOther: { message: 'Session 122 refused with {"code":-32603}' },
  exit1: { message: "Process 126 exited with code 1" },
  exit1Again: { message: "Process 127 exited with code 1" },
  exit2: { message: "Process 126 exited with code 2" },
  startFailed: {
    ...providerTurnStart,
    code: "turn_start_failed",
    message: "The provider could not start this turn.",
  },
  startFailedReworded: {
    ...providerTurnStart,
    code: "turn_start_failed",
    message: "The provider declined to start.",
  },
  eventClosed: { ...providerTurnStart, code: "event_stream_closed" },
  openFailed: { ...providerTurnStart, code: "open_session_failed" },
  resumeFailed: { ...providerTurnStart, code: "resume_thread_failed" },
  uncertain: { ...providerTurnStart, code: "context_handoff_delivery_uncertain" },
  workspace: { ...providerTurnStart, code: "workspace_preparation_failed" },
  promptNotSent: { ...providerTurnStart, code: "prompt_not_sent" },
  authFailed: { ...providerTurnStart, code: "authentication_failed" },
  authRefresh: { ...providerTurnStart, code: "auth_refresh_failed" },
  modelUnsupported: { ...providerTurnStart, code: "model_not_supported" },
  optionUnsupported: { ...providerTurnStart, code: "option_not_supported" },
  turnStart: { ...recorded, code: "turn_start_failed" },
  turnOption: { ...recorded, code: "option_not_supported" },
  turnAuth: { ...recorded, code: "authentication_failed" },
  turnWorkspace: { ...recorded, code: "workspace_preparation_failed" },
  toolError: { ...recorded, operation: "dynamic_tool", code: "mcp_is_error" },
  scheduledFailure: { ...recorded, operation: "scheduled_final", code: "scheduled_run_failed" },
} satisfies Record<string, Partial<LocalFailure>>;

export type CorpusCase = keyof typeof corpusInputs;

export function corpusFailure(id: CorpusCase): LocalFailure {
  return { ...occurrence, ...corpusInputs[id] };
}

// The sample includes coded error items, failed tool responses and terminal schedule failures.
export const historicalCounts = {
  turnStart: 13,
  turnOption: 26,
  turnAuth: 11,
  turnWorkspace: 7,
  toolError: 37,
  scheduledFailure: 56,
} as const satisfies Partial<Record<CorpusCase, number>>;

export const equivalentPairs: ReadonlyArray<readonly [CorpusCase, CorpusCase]> = [
  ["solUltra", "solMax"],
  ["solUltra", "astraUltra"],
  ["solUltra", "astraMax"],
  ["solUltra", "typedRefusal"],
  ["solUltra", "maskedRefusal"],
  ["solUltra", "bareRefusal"],
  ["solMax", "astraUltra"],
  ["solMax", "astraMax"],
  ["solMax", "maskedRefusal"],
  ["solMax", "typedRefusal"],
  ["astraUltra", "astraMax"],
  ["astraUltra", "maskedRefusal"],
  ["astraUltra", "typedRefusal"],
  ["astraMax", "maskedRefusal"],
  ["astraMax", "typedRefusal"],
  ["typedRefusal", "maskedRefusal"],
  ["rateLimited", "rateLimitedAgain"],
  ["badRequest", "badRequestAgain"],
  ["checkoutUnix", "checkoutWindows"],
  ["checkoutUnix", "checkoutMasked"],
  ["checkoutWindows", "checkoutMasked"],
  ["checkoutWindows", "checkoutQuoted"],
  ["modelEffort", "modelEffortAgain"],
  ["rpcSignIn", "rpcSignInAgain"],
  ["exit1", "exit1Again"],
  ["startFailed", "startFailedReworded"],
];

export const distinctPairs: ReadonlyArray<readonly [CorpusCase, CorpusCase]> = [
  ["solUltra", "bypass"],
  ["solUltra", "unknownCatalog"],
  ["solUltra", "otherOperation"],
  ["solUltra", "otherComponent"],
  ["solUltra", "otherProvider"],
  ["solUltra", "rateLimited"],
  ["solUltra", "badRequest"],
  ["bypass", "unknownCatalog"],
  ["bypass", "rateLimited"],
  ["solUltra", "codedRateLimit"],
  ["rateLimited", "badRequest"],
  ["rateLimitedAgain", "badRequestAgain"],
  ["checkoutUnix", "checkoutDifferent"],
  ["checkoutWindows", "checkoutDifferent"],
  ["checkoutMasked", "checkoutDifferent"],
  ["rpcSignIn", "rpcOther"],
  ["rpcSignInAgain", "rpcOther"],
  ["rpcJsonSignIn", "rpcJsonOther"],
  ["exit1", "exit2"],
  ["exit1Again", "exit2"],
  ["startFailed", "eventClosed"],
  ["startFailed", "openFailed"],
  ["eventClosed", "resumeFailed"],
  ["authFailed", "authRefresh"],
];

export const goldenKeys = {
  solUltra: "fpv1:65f432acd95ee829b4d087ade28fe2b77dbc67fb65ab42850596744a4c1a5e37",
  solMax: "fpv1:65f432acd95ee829b4d087ade28fe2b77dbc67fb65ab42850596744a4c1a5e37",
  astraUltra: "fpv1:65f432acd95ee829b4d087ade28fe2b77dbc67fb65ab42850596744a4c1a5e37",
  astraMax: "fpv1:65f432acd95ee829b4d087ade28fe2b77dbc67fb65ab42850596744a4c1a5e37",
  maskedRefusal: "fpv1:65f432acd95ee829b4d087ade28fe2b77dbc67fb65ab42850596744a4c1a5e37",
  typedRefusal: "fpv1:65f432acd95ee829b4d087ade28fe2b77dbc67fb65ab42850596744a4c1a5e37",
  bareRefusal: "fpv1:65f432acd95ee829b4d087ade28fe2b77dbc67fb65ab42850596744a4c1a5e37",
  bypass: "fpv1:7958cd11b27bacc3029bf4390583edfbad2138c12ec7ff3dfdab88015e052696",
  unknownCatalog: "fpv1:7c877491718c76311adff86c32d08956ad14a1fc6da4253413b001da7198aae4",
  otherOperation: "fpv1:ea737997480aec34203953fdc87c0ea7bd6512931caaef486fe247c8df29f219",
  otherComponent: "fpv1:f3a241c11450d14e4f66e951e0f98a2dfc2d3682cdea9c60dc5b07dece8ec956",
  otherProvider: "fpv1:d369d43c45758ea2ea5a4956bbc8341fda539b22627cf9c91745e21881df611e",
  rateLimited: "fpv1:14fe71a7fab8ba6ad6fe4bb50160c4eaec73173e35e3394780446007c3f9322b",
  rateLimitedAgain: "fpv1:14fe71a7fab8ba6ad6fe4bb50160c4eaec73173e35e3394780446007c3f9322b",
  codedRateLimit: "fpv1:3ad508bdd8a5e09ec46d2b73b2abb4ed2b75ff9677d0369b9ae47da1719d1793",
  badRequest: "fpv1:ed17a7ee41926e57322627ce3145737cc9ebc1273cbccc0a3a4994487804d20f",
  badRequestAgain: "fpv1:ed17a7ee41926e57322627ce3145737cc9ebc1273cbccc0a3a4994487804d20f",
  checkoutUnix: "fpv1:494f8f5ae091cf9784b4081ec1f919b56ed7e97148583236ceccd1e1939b4d6d",
  checkoutWindows: "fpv1:494f8f5ae091cf9784b4081ec1f919b56ed7e97148583236ceccd1e1939b4d6d",
  checkoutMasked: "fpv1:494f8f5ae091cf9784b4081ec1f919b56ed7e97148583236ceccd1e1939b4d6d",
  checkoutQuoted: "fpv1:494f8f5ae091cf9784b4081ec1f919b56ed7e97148583236ceccd1e1939b4d6d",
  checkoutDifferent: "fpv1:d4ab4a1672928759e11c2ca2a5371e9d538b5d5a05a7246a0ef740b1dbfb78f7",
  modelEffort: "fpv1:a0bf9777d2fa8a27b8fe6441974f04f1fea53b3251f9f7fd582978ef98b76c8b",
  modelEffortAgain: "fpv1:a0bf9777d2fa8a27b8fe6441974f04f1fea53b3251f9f7fd582978ef98b76c8b",
  rpcSignIn: "fpv1:76d4a115cfd64f9d6adec7e9f4b19c59a28ed1437aba475e9b6100a613301213",
  rpcSignInAgain: "fpv1:76d4a115cfd64f9d6adec7e9f4b19c59a28ed1437aba475e9b6100a613301213",
  rpcOther: "fpv1:3d55c5255152cc5cc9655be13ba9f3d35b29e1228d08e8b6442eb3d84a0d087c",
  rpcJsonSignIn: "fpv1:520fcef3f1761a34b10cf699ef69c05e3578598f66b924e5127ec6aea6deca84",
  rpcJsonOther: "fpv1:b512d1c8f8bb6b7dbc8aaf9df3b020c9db215b54a08eb373b19181e914f412cc",
  exit1: "fpv1:62529c11c56e01de98e5d886c44dd306e7eda9d595d0fbc047424add6b87881d",
  exit1Again: "fpv1:62529c11c56e01de98e5d886c44dd306e7eda9d595d0fbc047424add6b87881d",
  exit2: "fpv1:ff0714f1f890bbcb084efc735ce62e4dd76737da9b972fa532e1ef9832ccc57b",
  startFailed: "fpv1:40100774f6e1e70ac2e37e5e4f17172789ae2fbc1645e3a19c0cb0adc5a3ab15",
  startFailedReworded: "fpv1:40100774f6e1e70ac2e37e5e4f17172789ae2fbc1645e3a19c0cb0adc5a3ab15",
  eventClosed: "fpv1:1f300286c02708d7390a23e0876ade6e1c1ff2965b180979169846ad2bcddee3",
  openFailed: "fpv1:55284da1f521732732ef09569e415f845a02f532df9b509697e7e523843d597b",
  resumeFailed: "fpv1:f612dee516ae665d4e66aae261b55be9c4fbd0806d012213edd09586c96ed91d",
  uncertain: "fpv1:81cdd02d94e10a85d43787e916581bcbaec1fc8ffe3bb5ba662f9ffb02d48856",
  workspace: "fpv1:9179886c60c9939a6cb75cec83e25164a76004d623e8182f39a17efc000ecb9e",
  promptNotSent: "fpv1:0d426a72215ce5b42e7037423063c1ae06311e2dd920b21314b5b2838f2f5c56",
  authFailed: "fpv1:20007fed7dbcde0ba3fbc5583421eb207e2bbbad051d1f48a42d9c6772ce5ca5",
  authRefresh: "fpv1:e7859700a1e1129d78d67f6cc0144f86005d2ddc92765703b3b80884ae1a6f4b",
  modelUnsupported: "fpv1:b6c8757259e940abe91bcdbed3593ed0602ae97da802998f16dc388fd81b49b1",
  optionUnsupported: "fpv1:716b917c94b2b178f0db4639dcfa2330ec407bbf0f7d92490c01ba697e99bcba",
  turnStart: "fpv1:205318c5f361e0b4fa897f02a943efe5152fafd8f2ddfc838582390ad895498a",
  turnOption: "fpv1:75cdd22e790d9e5c175f7467c0cc813a6816819024cb72cbc08dcbac785a84cb",
  turnAuth: "fpv1:68c7ed826e7370ec8d2ff68d5e0b33db646d24fa6500e5b93b6a309f798822e5",
  turnWorkspace: "fpv1:0bcea9d2ce6b8bd93dccc4f267a9b3e2805a22daca7f341e870b1621bbd3de76",
  toolError: "fpv1:7c4c845f260d4c62a57e8fb0d06cc5029ab09aeb44bf2a64562b8ff132d52489",
  scheduledFailure: "fpv1:abb55518b10d551f56938df6bcdc03ce6b47af3defc1fb97b9e3b26f838d0916",
} as const satisfies Record<CorpusCase, string>;
