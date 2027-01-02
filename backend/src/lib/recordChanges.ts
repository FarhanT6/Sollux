/**
 * Which owners' records changed, in this process: counted up after every save the API answered (`attachDbUser`),
 * so what is worked out from the records — the to-dos that close themselves (services/todos.ts) — is worked out
 * again on the next read instead of when its own clock comes round. A payment logged two minutes after the to-do
 * list was last checked left "Pay Sample Water — $110.00 past due" open beside the payment that paid it.
 */
const versions = new Map<string, number>();

export function recordsChanged(userId: string): void { versions.set(userId, recordsVersion(userId) + 1); }
export function recordsVersion(userId: string): number { return versions.get(userId) ?? 0; }
