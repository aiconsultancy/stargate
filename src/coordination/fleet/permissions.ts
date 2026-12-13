import { FleetError, type FleetRequest } from "./protocol";

export type FleetPermissionRule = {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
};

type FleetAction =
  | "fleet_verify_instruction"
  | "fleet_dispatch"
  | "fleet_status"
  | "fleet_peer_message"
  | "fleet_answer_offer"
  | "fleet_timer"
  | "fleet_defer_result";

type ReviewAction = "fleet_review";

const actions: readonly (FleetAction | ReviewAction)[] = [
  "fleet_verify_instruction",
  "fleet_dispatch",
  "fleet_status",
  "fleet_review",
  "fleet_answer_offer",
  "fleet_peer_message",
  "fleet_timer",
  "fleet_defer_result",
];

// Deliberately smaller than a general native glob language. Punctuation that
// Could introduce a regex, character class, alternation, negation or escaping
// Is rejected. '*' is supported only alone or after one literal prefix.
const literal = /^[A-Za-z0-9_./:@%#=-]+$/;

type Pattern = { kind: "exact" | "prefix"; text: string };

function pattern(value: string): Pattern | undefined {
  if (value === "*") {
    return { kind: "prefix", text: "" };
  }

  if (literal.test(value)) {
    return { kind: "exact", text: value };
  }

  if (value.endsWith("*") && literal.test(value.slice(0, -1))) {
    return { kind: "prefix", text: value.slice(0, -1) };
  }

  return;
}

function matches(value: string, rule: Pattern) {
  return rule.kind === "exact"
    ? value === rule.text
    : value.startsWith(rule.text);
}

function potentiallyFleet(supported: Pattern | undefined) {
  if (supported) {
    return actions.some((action) => matches(action, supported));
  }

  // An unsupported expression can contain alternatives or negation: its
  // Apparent leading namespace proves nothing. Only supported exact/prefix
  // Patterns (for example subspace_*) can establish disjoint action scope.
  return true;
}

/** Validate root-controlled policy before opening an IPC listener. */
export function validateFleetPermissions(
  rules: readonly FleetPermissionRule[],
): void {
  for (const rule of rules) {
    const action = pattern(rule.action);

    if (!potentiallyFleet(action)) {
      continue;
    }

    if (!action || !pattern(rule.resource)) {
      throw new FleetError(
        "Fleet IPC permissions support only exact literals, '*' or a literal prefix followed by '*'.",
      );
    }

    if (rule.effect === "ask") {
      throw new FleetError(
        "Fleet IPC does not support ask permissions; configure an explicit allow or deny.",
      );
    }

    if (rule.effect !== "allow" && rule.effect !== "deny") {
      throw new FleetError("Invalid fleet IPC permission effect.");
    }
  }
}

export function fleetRequestAction(request: FleetRequest): {
  action: FleetAction | ReviewAction;
  resource: string;
} {
  switch (request.operation) {
    case "defer-result":
      return { action: "fleet_defer_result", resource: "crew" };
    case "timer":
      return { action: "fleet_timer", resource: request.irc ? "irc" : "teams" };
    case "review":
      return {
        action: "fleet_review",
        resource:
          request.input.op === "start"
            ? request.input.reviewID
            : request.input.id,
      };
    case "verify":
      return {
        action: "fleet_verify_instruction",
        resource: request.input.reference,
      };
    case "dispatch":
      return { action: "fleet_dispatch", resource: request.input.target };
    case "peer-message":
      return { action: "fleet_peer_message", resource: request.input.to };
    case "status":
      return {
        action: "fleet_status",
        resource: request.input.requestID ?? "fleet",
      };
    case "answer":
      return { action: "fleet_answer_offer", resource: request.input.offerID };
  }
}

/** Last matching rule wins. Missing, invalid and ask policies fail closed. */
export function fleetRequestAllowed(
  rules: readonly FleetPermissionRule[],
  request: FleetRequest,
): boolean {
  try {
    validateFleetPermissions(rules);
    const { action, resource } = fleetRequestAction(request);
    let allowed = false;

    for (const rule of rules) {
      const actionPattern = pattern(rule.action);

      if (!potentiallyFleet(actionPattern)) {
        continue;
      }

      const resourcePattern = pattern(rule.resource);

      if (
        actionPattern &&
        resourcePattern &&
        matches(action, actionPattern) &&
        matches(resource, resourcePattern)
      ) {
        allowed = rule.effect === "allow";
      }
    }

    return allowed;
  } catch {
    return false;
  }
}
