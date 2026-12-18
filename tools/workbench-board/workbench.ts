/**
 * Reads the item files, `projects/<project>/items/*.md`, under the workbench.
 * Seats write the workbench, so every folder below the root is opened through
 * an anchored descriptor that never follows a symlink, and only real
 * directories and regular files are read. An entry that cannot be read comes
 * back with a fault, for the strip, so one bad entry never hides the rest.
 * The server never writes here.
 */
import { AnchoredDir } from '../../src/anchored-dir.js';

import type { ItemFile } from './board.js';

function unreadable(name: string, err: unknown): ItemFile {
  return { name, text: '', fault: `could not be read: ${err instanceof Error ? err.message : String(err)}` };
}

function readProject(projects: AnchoredDir, project: string): ItemFile[] {
  if (!projects.lstat(project).isDirectory()) return [];
  const projectDir = projects.openDir(project)!;
  let items: AnchoredDir | null;
  try {
    items = projectDir.openDir('items');
  } catch (err) {
    return [unreadable(`${project}/items`, err)];
  } finally {
    projectDir.close();
  }
  if (!items) return [];
  try {
    return items
      .entries()
      .filter((name) => name.endsWith('.md'))
      .flatMap((name) => {
        try {
          return items.lstat(name).isFile() ? [{ name, text: items.readFile(name).toString('utf8') }] : [];
        } catch (err) {
          return [unreadable(name, err)];
        }
      });
  } finally {
    items.close();
  }
}

export function readItemFiles(workbench: string): ItemFile[] {
  const projects = AnchoredDir.open(workbench, ['projects']);
  if (!projects) throw new Error(`no projects folder in the workbench at ${workbench}`);
  try {
    return projects.entries().flatMap((project) => {
      try {
        return readProject(projects, project);
      } catch (err) {
        // The slash keeps a folder's entry from matching an item a parent field names.
        return [unreadable(`${project}/`, err)];
      }
    });
  } finally {
    projects.close();
  }
}
