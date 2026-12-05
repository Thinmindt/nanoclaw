/** A list as a set: OneCLI may return a rule's targets or identities in another order. */
const unordered = (items) => items.map((i) => JSON.stringify(i)).sort();

/**
 * Everything that defines the effect of the rules the calling script does not own. Rule order counts;
 * the order of targets and identities inside a rule does not.
 */
function fingerprint(rules, owns) {
  return JSON.stringify(
    [...rules]
      .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
      .filter((r) => !owns(r))
      .map((r) => [
        r.name,
        r.action,
        r.enabled,
        r.requireApproval,
        r.rateLimit,
        r.rateLimitWindow,
        unordered(r.identities),
        unordered(r.targets),
      ]),
  );
}

/** Whether two rule lists (draft and published) differ in a rule `owns` does not claim. */
export function foreignRulesDiffer(a, b, owns) {
  return fingerprint(a, owns) !== fingerprint(b, owns);
}
