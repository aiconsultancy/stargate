import { Predicate, Result, Schema, type SchemaAST, SchemaIssue } from "effect";
import { type SubspaceAgentsConfig, settingsIssues } from "./settings-schema";

type Issue = ReturnType<typeof settingsIssues>["issues"][number];

const pathOf = (issue: Issue): PropertyKey[] =>
  issue.path?.map((part) => (typeof part === "object" ? part.key : part)) ?? [];

function decodeShape(ast: SchemaAST.AST, input: unknown, errors?: "all") {
  return Schema.decodeUnknownResult(Schema.make<Schema.Codec<unknown>>(ast), {
    disableChecks: true,
    ...(errors && { errors }),
  })(input);
}

/** Failure-only diagnostics: execute the original custom checks on values
 * decoded by the original codec with constraints disabled. Structural failures
 * still stop that node's domain checks; sibling nodes remain independently
 * readable. Annotated exactness checks inspect raw keys independently.
 * This never supplies a decoded configuration or changes acceptance.
 */
function customIssues(
  ast: SchemaAST.AST,
  input: unknown,
  path: PropertyKey[],
  issues: Issue[],
): void {
  let decoded: Result.Result<unknown, Schema.SchemaError> | undefined;

  try {
    decoded = decodeShape(ast, input, "all");
  } catch {
    // A transform may require a previously checked format (for example a URL).
    // Its authoritative failure is already present; do not invent diagnostics.
  }

  const check = (filter: SchemaAST.Check<unknown>): void => {
    if (Predicate.isTagged(filter, "FilterGroup")) {
      for (const child of filter.checks) {
        check(child);
      }
    } else if (
      filter.annotations?.["settingsRawDiagnostic"] === true ||
      (filter.annotations?.["settingsDiagnostic"] === true &&
        decoded &&
        Result.isSuccess(decoded))
    ) {
      try {
        const value =
          filter.annotations?.["settingsRawDiagnostic"] === true
            ? input
            : decoded && Result.isSuccess(decoded)
              ? decoded.success
              : undefined;

        const issue = filter.run(value, ast, { errors: "all" });

        if (issue) {
          for (const item of settingsIssues(
            new SchemaIssue.Filter(filter, issue),
          ).issues) {
            issues.push({
              path: [...path, ...pathOf(item)],
              message: item.message,
            });
          }
        }
      } catch {
        // Never replace an authoritative rejection with a formatter failure.
      }
    }
  };

  for (const filter of ast.checks ?? []) {
    check(filter);
  }

  for (const link of ast.encoding ?? []) {
    customIssues(link.to, input, path, issues);
  }

  if (Predicate.isTagged(ast, "Objects")) {
    if (Predicate.isObject(input)) {
      const fields = new Set(
        ast.propertySignatures.map((property) => property.name),
      );

      for (const property of ast.propertySignatures) {
        customIssues(
          property.type,
          input[property.name],
          [...path, property.name],
          issues,
        );
      }

      for (const key of Object.keys(input)) {
        if (!fields.has(key)) {
          for (const index of ast.indexSignatures) {
            customIssues(index.type, input[key], [...path, key], issues);
          }
        }
      }
    }
  } else if (Predicate.isTagged(ast, "Arrays")) {
    if (Array.isArray(input)) {
      for (const [index, value] of input.entries()) {
        const item = ast.elements[index] ?? ast.rest[0];

        if (item) {
          customIssues(item, value, [...path, index], issues);
        }
      }
    }
  } else if (Predicate.isTagged(ast, "Union")) {
    for (const member of ast.types) {
      try {
        if (Result.isSuccess(decodeShape(member, input))) {
          customIssues(member, input, path, issues);
          break;
        }
      } catch {
        /* A different branch can still be structurally valid. */
      }
    }
  }
}

/** Human-facing config errors retain paths and custom text, never raw values. */
export function decodeSettings<S extends Schema.Codec<unknown, unknown>>(
  schema: S,
  input: unknown,
): S["Type"] {
  const result = Schema.decodeUnknownResult(schema, { errors: "all" })(input);

  if (Result.isSuccess(result)) {
    return result.success;
  }

  const issues = [...settingsIssues(result.failure.issue).issues];
  customIssues(schema.ast, input, [], issues);

  const lines = new Set(
    issues.map((issue) => `${JSON.stringify(pathOf(issue))}: ${issue.message}`),
  );

  throw new Error(`Invalid configuration:\n${[...lines].join("\n")}`);
}

/** Independent Slack and Teams sessions need an explicit signing officer too. */
export function checkStatusBindings(
  section: SubspaceAgentsConfig,
  registrations: readonly { id: string; account?: string; role?: string }[],
  issues: [PropertyKey[], string][],
) {
  const { officers } = section;

  if (section.channelStatus) {
    for (const registration of registrations) {
      const explicit = officers.filter(
        (o) =>
          o.registration === registration.id ||
          o.statusRegistrations?.includes(registration.id) === true,
      );

      const account = registration.account?.toLowerCase();

      // Match the runtime's account-only fallback. A nick cannot select
      // Between registrations, or override an officer's existing IRC binding.
      const owners =
        explicit.length > 0 ||
        !account ||
        registrations.filter((r) => r.account?.toLowerCase() === account)
          .length !== 1
          ? explicit
          : officers.filter(
              (o) =>
                o.ircNick?.toLowerCase() === account &&
                !registrations.some(
                  (r) => r.account !== undefined && r.id === o.registration,
                ),
            );

      if (
        registration.role !== "crew" &&
        (owners.length !== 1 || !owners[0]?.socketPath)
      ) {
        issues.push([
          ["officers"],
          "Bind each channel status registration to exactly one officer",
        ]);
      }
    }

    for (const officer of officers) {
      if (
        officer.statusRegistrations?.some(
          (id) => !registrations.some((r) => r.id === id && r.role !== "crew"),
        )
      ) {
        issues.push([
          ["officers"],
          "Channel status names an unknown work registration",
        ]);
      }
    }
  }
}

export function checkManagedIrc(
  irc: readonly {
    account: string;
    fleetPolicy?:
      | { role: string; permissionSource?: string | undefined }
      | undefined;
  }[],
  teams: readonly {
    fleetPolicy?: { permissionSource?: string | undefined } | undefined;
  }[],
  subspaceAgents: SubspaceAgentsConfig | undefined,
  context: { addIssue(issue: { code: "custom"; message: string }): void },
) {
  if (teams.some((team) => team.fleetPolicy?.permissionSource)) {
    context.addIssue({
      code: "custom",
      message: "Managed fleet permissions are only supported on IRC",
    });
  }

  for (const entry of irc) {
    if (!entry.fleetPolicy?.permissionSource) {
      continue;
    }

    const officers = subspaceAgents?.officers.filter(
      (o) => o.ircNick?.toLowerCase() === entry.account.toLowerCase(),
    );

    if (
      officers?.length !== 1 ||
      !officers[0]?.socketPath ||
      officers[0].rank !==
        (entry.fleetPolicy.role === "captain" ? "captain" : "rearAdmiral")
    ) {
      context.addIssue({
        code: "custom",
        message:
          "Managed IRC requires a unique matching Subspace officer and signing socket",
      });
    }
  }
}
