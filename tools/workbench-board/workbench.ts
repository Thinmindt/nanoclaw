/**
 * Reads the item files, `projects/<project>/items/*.md`, under the workbench.
 * Seats write the workbench, so every folder below the root is opened through
 * an anchored descriptor that never follows a symlink, and only real
 * directories and regular files are read. The server never writes here.
 */
import { AnchoredDir } from '../../src/anchored-dir.js';

import type { ItemFile } from './board.js';

function withDir<T>(dir: AnchoredDir, use: (dir: AnchoredDir) => T): T {
  try {
    return use(dir);
  } finally {
    dir.close();
  }
}

export function readItemFiles(workbench: string): ItemFile[] {
  const projects = AnchoredDir.open(workbench, ['projects']);
  if (!projects) throw new Error(`no projects folder in the workbench at ${workbench}`);
  return withDir(projects, (projects) =>
    projects
      .entries()
      .filter((project) => projects.lstat(project).isDirectory())
      .flatMap((project) =>
        withDir(projects.openDir(project)!, (projectDir) => {
          const items = projectDir.openDir('items');
          if (!items) return [];
          return withDir(items, (items) =>
            items
              .entries()
              .filter((name) => name.endsWith('.md') && items.lstat(name).isFile())
              .map((name) => ({ name, text: items.readFile(name).toString('utf8') })),
          );
        }),
      ),
  );
}
