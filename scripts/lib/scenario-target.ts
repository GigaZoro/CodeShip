/** The one target a scenario runs on: an iOS scenario imports `t3-mobile.ts`, a web one does not. */
export const scenarioTarget = (source: string): "ios" | "web" =>
  source.includes("t3-mobile") ? "ios" : "web";
