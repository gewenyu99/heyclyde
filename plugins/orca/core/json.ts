/** Orca refuses a whole message when one field in it is undefined, so those fields are left out. */
export const json = <T>(value: T): T => JSON.parse(JSON.stringify(value));
