/** The captain's plain-text announcement also works in clients without cards. */
export function decisionQuestionReference(text: string): string | undefined {
  const [first] = text.trimStart().split("\n", 1);

  return /^Decision requested: (D-[0-9]{5,10}-[A-Z][A-Z0-9]{1,9})\s*$/u.exec(
    first ?? "",
  )?.[1];
}
