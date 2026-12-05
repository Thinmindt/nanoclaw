// The draft guard of the gateway setup scripts in add-calendar-tool, add-github-status and add-seat-sites.
// Publishing makes the gateway's whole draft live, so each script refuses while the draft differs from
// what is published in a rule the script does not own. Each of those skills keeps its own copy of this
// file; add-calendar-tool/scripts/draft-guard.test.ts keeps the three byte-equal.

/** A list as a set: the gateway returns a rule's targets and identities in any order. */
const unordered = (items) => items.map((i) => JSON.stringify(i)).sort();

/** Everything that defines a rule's effect. Not its id or priority number: a publish renumbers both. */
const effect = (r) =>
  JSON.stringify([
    r.name,
    r.action,
    r.enabled,
    r.requireApproval,
    r.rateLimit,
    r.rateLimitWindow,
    unordered(r.identities),
    unordered(r.targets),
  ]);

/**
 * The rules `owns` does not claim, in a form to compare. The gateway's own rules (source "equipment",
 * one allow per secret or connection) come back in any order, so they count as a set. Every other
 * rule counts in priority order; rules that share a priority count as a set in that place, so a tie
 * returned in any order matches, and a tie made or broken does not. Undefined when one of those has
 * no priority, so a rule shape nobody knows reads as a difference.
 */
function fingerprint(rules, owns) {
  const foreign = rules.filter((r) => !owns(r));
  const ordered = foreign.filter((r) => r.source !== 'equipment');
  if (ordered.some((r) => typeof r.priority !== 'number')) return undefined;
  const places = new Map();
  for (const r of ordered.sort((a, b) => a.priority - b.priority)) {
    places.set(r.priority, [...(places.get(r.priority) ?? []), effect(r)]);
  }
  return JSON.stringify([
    foreign
      .filter((r) => r.source === 'equipment')
      .map(effect)
      .sort(),
    [...places.values()].map((place) => place.sort()),
  ]);
}

/** Whether two rule lists (draft and published) differ in a rule `owns` does not claim. */
export function foreignRulesDiffer(a, b, owns) {
  const fa = fingerprint(a, owns);
  return fa === undefined || fa !== fingerprint(b, owns);
}
