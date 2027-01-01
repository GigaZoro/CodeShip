/** The group runner's flag to run the tests of its one file in random order. */
export const ANY_ORDER_FLAG = "--any-order";

/**
 * A test group is the list its task is named by (`testGroupTask`): its files in their order, or the flag and its one
 * file where the tests run in random order. That order is a pass of its own, which the plain one tells nothing about.
 */
export const isAnyOrder = (group: ReadonlyArray<string>) => group[0] === ANY_ORDER_FLAG;

export const groupFiles = (group: ReadonlyArray<string>) =>
  isAnyOrder(group) ? group.slice(1) : group;

export const groupName = (group: ReadonlyArray<string>) =>
  group.join(isAnyOrder(group) ? " " : ", ");
