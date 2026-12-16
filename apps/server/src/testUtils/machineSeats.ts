// MachinePlacement reads the host's cores and RAM when no seat count is set: 9 seats on a large dev
// server, 2 on a 4-vCPU CI runner. Every server test gets this one, so a result never depends on the host.
export const TEST_MACHINE_SEATS = "8";
