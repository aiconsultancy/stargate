function announcedIdentifier(text: string): string | undefined {
  const [first] = text.trimStart().split("\n", 1);

  return /^Decision requested: (\S+)\s*$/u.exec(first ?? "")?.[1];
}

const subspaceIdentifier = /^D-[0-9]{5,10}-[A-Z][A-Z0-9]{1,9}$/u;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

/** The captain's plain-text announcement also works in clients without cards. */
export function decisionQuestionReference(text: string): string | undefined {
  const identifier = announcedIdentifier(text);

  return identifier && subspaceIdentifier.test(identifier)
    ? identifier
    : undefined;
}

/** Slack relays also support backends whose decision links are UUIDs. */
export function slackDecisionReference(text: string): string | undefined {
  const identifier = announcedIdentifier(text);

  return identifier &&
    (subspaceIdentifier.test(identifier) || uuid.test(identifier))
    ? identifier
    : undefined;
}
