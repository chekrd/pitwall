export const tildeIn = (text: string, home: string) =>
  home ? text.replace(new RegExp(`(?<![\\w./-])${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])`, 'g'), '~') : text;

// A task with no repository runs in a folder of its own, <home>/pitwall/<name>; the folder is the user's, so Clear task
// leaves it.
export const standaloneRoot = (home: string) => `${home}/pitwall`;

export function standaloneFolderOf(path: string, home: string) {
  const root = standaloneRoot(home);
  const name = path.startsWith(`${root}/`) ? path.slice(root.length + 1).split('/')[0] : '';
  return name ? `${root}/${name}` : null;
}

export const isStandalone = (s: { repoId: number | null; worktree: string }, home: string) =>
  s.repoId === null && !!home && standaloneFolderOf(s.worktree, home) === s.worktree;
