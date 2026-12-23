/**
 * The package names the host accepts. They end up in the RUN lines of a group's Dockerfile, so none may hold a
 * character a shell reads. The container's install_packages tool keeps its own copy
 * (container/agent-runner/src/mcp-tools/self-mod.ts).
 */
const PATTERNS = {
  apt: /^[a-z0-9][a-z0-9._+-]*$/,
  npm: /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/,
};

/** The first name its pattern refuses, apt names first. */
export function invalidPackage(apt: string[], npm: string[]): { kind: 'apt' | 'npm'; name: string } | undefined {
  const packages = [
    ...apt.map((name) => ({ kind: 'apt', name }) as const),
    ...npm.map((name) => ({ kind: 'npm', name }) as const),
  ];
  return packages.find(({ kind, name }) => !PATTERNS[kind].test(name));
}
