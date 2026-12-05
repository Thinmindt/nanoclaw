// Everything that defines a rule's effect, in rule order, for rules the calling script doesn't own.
function fingerprint(rules, owns) {
  return JSON.stringify(
    [...rules]
      .sort((a, b) => a.priority - b.priority)
      .filter((r) => !owns(r))
      .map((r) => [
        r.name,
        r.action,
        r.enabled,
        r.requireApproval,
        r.rateLimit,
        r.rateLimitWindow,
        r.identities,
        r.targets,
      ]),
  );
}

/** Whether two rule lists (draft and published) differ in a rule `owns` does not claim. */
export function foreignRulesDiffer(a, b, owns) {
  return fingerprint(a, owns) !== fingerprint(b, owns);
}
