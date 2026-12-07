import fs from 'fs';

// Codex's feature switches against the two lists kept beside this file: the ones
// codex-requirements.toml pins off, and the ones codex-switch-allow-list.toml leaves to Codex,
// each with a reason. The smoke test reads the names from the pinned binary
// (codex-app-server.smoke.test.ts); the unit test checks the lists themselves.

/** The reported names on neither list, and the pinned or allowed names Codex does not report. */
export function compareSwitches(
  reported: string[],
  pinned: string[],
  allowed: string[],
): { unlisted: string[]; unreported: string[] } {
  const listed = [...pinned, ...allowed];
  return {
    unlisted: reported.filter((name) => !listed.includes(name)),
    unreported: listed.filter((name) => !reported.includes(name)),
  };
}

/** The names the requirements file's features table sets false. */
export function readPinnedSwitches(requirements = readBeside('codex-requirements.toml')): string[] {
  const { features } = Bun.TOML.parse(requirements) as { features: Record<string, unknown> };
  return Object.keys(features).filter((name) => features[name] === false);
}

/** Each allowed switch with its reason. TOML refuses a name written twice. */
export function readAllowedSwitches(allowList = readBeside('codex-switch-allow-list.toml')): Record<string, unknown> {
  return Bun.TOML.parse(allowList) as Record<string, unknown>;
}

function readBeside(file: string): string {
  return fs.readFileSync(new URL(`./${file}`, import.meta.url), 'utf-8');
}

// Codex 0.169.0 answers in one page of 215; a page asked for with a limit comes back with
// the next page's cursor, and null on the last.
const PAGE_CAP = 20;

/**
 * Every switch name experimentalFeature/list reports, page by page. It fails rather than
 * read a short list: on a key in the answer other than `data` and `nextCursor`, on a cursor
 * it was given before, and past PAGE_CAP pages.
 */
export async function readReportedSwitches(
  listPage: (cursor: string | null) => Promise<Record<string, unknown>>,
): Promise<string[]> {
  const names: string[] = [];
  const cursors = new Set<unknown>();
  let cursor: string | null = null;
  for (let page = 0; page < PAGE_CAP; page++) {
    const { data, nextCursor, ...unknown } = await listPage(cursor);
    if (Object.keys(unknown).length > 0) {
      throw new Error(`experimentalFeature/list answered with unknown keys: ${Object.keys(unknown).join(', ')}`);
    }
    names.push(...(data as { name: string }[]).map((feature) => feature.name));
    if (nextCursor === null) return names;
    if (cursors.has(nextCursor))
      throw new Error(`experimentalFeature/list repeated cursor ${JSON.stringify(nextCursor)}`);
    cursors.add(nextCursor);
    cursor = nextCursor as string;
  }
  throw new Error(`experimentalFeature/list ran past ${PAGE_CAP} pages`);
}

/** The switch names `codex features list` prints, one a line: name, stage, true or false. */
export function parseFeaturesList(printed: string): string[] {
  return printed
    .trim()
    .split('\n')
    .map((line) => {
      const match = /^(\S+)\s+\S.*\s(?:true|false)$/.exec(line);
      if (!match) throw new Error(`codex features list printed a line that is not a switch: ${JSON.stringify(line)}`);
      return match[1];
    });
}
