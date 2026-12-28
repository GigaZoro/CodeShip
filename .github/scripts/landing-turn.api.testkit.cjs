// Production limits cost a test 10 minutes for each call to main a fixture hangs, 10 more of release or wait
// retries, and up to 4 hours waiting on an active sync lease. Here a call to main has a minute, sized for a loaded
// machine where a process can take 30 s to start, origin's first failure ends a wait or a release, and sync-lease
// refusals return immediately unless a test overrides syncWaitMaxMs. A lease call keeps its production minute.
const TEST_LIMITS = { mainCallMs: 60_000, failingMs: 0, syncWaitMaxMs: 0 };

const bound =
  (call) =>
  (options, ...rest) =>
    call({ ...TEST_LIMITS, ...options }, ...rest);

/** The landing API of `landingTurn`, a loaded landing-turn.cjs, bound to the test limits. */
function bindLanding(landingTurn) {
  const { acquire, acquireAsync, tryAcquire, release } = landingTurn.testing;
  return {
    acquire: bound(acquire),
    acquireAsync: bound(acquireAsync),
    tryAcquire: bound(tryAcquire),
    release: bound(release),
    withTurn: bound(landingTurn.withTurn),
    land: bound(landingTurn.land),
    landRemote: bound(landingTurn.landRemote),
    pushChecked: bound(landingTurn.pushChecked),
    main: (argv, options) => landingTurn.main(argv, { ...TEST_LIMITS, ...options }),
  };
}

// A test's child process loads this file by the path in LANDING_API. It keeps git's environment and the landing cache
// its parent set, so unlike the fixture testkits it does not load landing-turn.env.testkit.cjs.
module.exports = { ...bindLanding(require("./landing-turn.cjs")), bindLanding };
