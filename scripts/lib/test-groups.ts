/** The group runner's flag to run the tests of its one file in random order. */
export const ANY_ORDER_FLAG = "--any-order";

/**
 * A test group is the list its task is named by (`testGroupTask`): its files in their order, or the flag and its one
 * file where the tests run in random order. That order is a pass of its own, which the plain one tells nothing about.
 */
export const isAnyOrder = (group: ReadonlyArray<string>) => group[0] === ANY_ORDER_FLAG;

export const groupFiles = (group: ReadonlyArray<string>) =>
  isAnyOrder(group) ? group.slice(1) : group;

/** Why the group runner refuses `group`, or undefined where it runs it. */
export function invalidGroup(group: ReadonlyArray<string>) {
  const files = groupFiles(group);
  const option = files.find((file) => file.startsWith("-"));
  if (option !== undefined) return `Unknown option ${option}`;
  if (files.length === 0) return "A cached test group requires at least one test file";
  if (isAnyOrder(group) && files.length > 1) return `${ANY_ORDER_FLAG} takes one test file`;
  return undefined;
}

export const groupName = (group: ReadonlyArray<string>) =>
  group.join(isAnyOrder(group) ? " " : ", ");
