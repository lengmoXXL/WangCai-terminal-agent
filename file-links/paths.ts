import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DirectoryEntry, FileClick, Machine, MachineConnection } from '@lengmoxxl/sdk';
import type { MainContext } from '@lengmoxxl/sdk/channel';
import type { MachinePath } from '../shared';

/** How long a path stays answered. */
const resolvedTtl = 10_000;

/** The machine a session runs on, and the live connection to it. */
interface Host {
  machine: Machine;
  node: MachineConnection;
  workspaceId: string;
}

const schemeUri = /^([a-z][a-z0-9+.-]*):\/\//i;

// A filesystem path is normalized to a `file://` URI; its scheme is the event type like any other link.
function fileUri(path: string, line?: number, column?: number) {
  const href = pathToFileURL(path).href;
  if (line === undefined) return href;
  const query = new URLSearchParams({ line: String(line) });
  if (column !== undefined) query.set('column', String(column));
  return `${href}?${query}`;
}

// A link is handed over with its scheme as the type; what the scheme means belongs to the plugins that listen.
function publishUri(context: MainContext, uri: string, host: Host, cwd: string) {
  const type = schemeUri.exec(uri)?.[1].toLowerCase();
  if (!type) return;
  return context.window.publish('onclick', {
    type,
    uri,
    machine: host.machine,
    workspaceId: host.workspaceId,
    cwd,
  });
}

/** A request names its session, which the plugin's main realm turns into the machine behind it. */
export function registerFilePaths(context: MainContext, hostOf: (sessionId: string) => Host | undefined, cwdOf: (sessionId: string) => Promise<string | undefined>) {
  const resolved = new Map<string, MachinePath | undefined>();
  let resolvedUntil = 0;
  return [
    context.ui.handle('resolve', async ({ sessionId, paths }: { sessionId: string; paths: string[] }) => {
      const host = hostOf(sessionId);
      if (!host) return {};
      const cwd = await cwdOf(sessionId);
      if (cwd === undefined) return {};
      if (Date.now() > resolvedUntil) {
        resolved.clear();
        resolvedUntil = Date.now() + resolvedTtl;
      }
      const wanted = paths.map((text) => ({
        text,
        key: `${host.machine.id}\0${cwd}\0${text}`,
        path: posix.resolve(cwd, text),
      }));
      const listings = new Map<string, Promise<DirectoryEntry[]>>();
      // One look per path, all of them at once: a remote machine answers a batch in one round trip
      // rather than one per path.
      await Promise.all(wanted.map(async (item) => {
        if (resolved.has(item.key)) return;
        const stat = await host.node.fs.stat(item.path);
        if (stat) {
          resolved.set(item.key, { path: item.path, exists: true });
          return;
        }
        // Nothing holds the path itself, so it may still be the start of one: a name a row of output cut
        // in the middle is answered by the directory it sits in.
        const parent = posix.dirname(item.path);
        let entries = listings.get(parent);
        if (!entries) {
          entries = host.node.fs.readDirectory(parent).catch(() => {
            // An unreadable parent offers no prefix match; this negative answer expires with the other cached results.
            return [];
          });
          listings.set(parent, entries);
        }
        const base = posix.basename(item.path);
        resolved.set(item.key, (await entries).some(entry => entry.name.startsWith(base))
          ? { path: item.path, exists: false }
          : undefined);
      }));
      const found: Record<string, MachinePath> = {};
      for (const item of wanted) {
        const answer = resolved.get(item.key);
        if (answer) found[item.text] = answer;
      }
      return found;
    }),
    context.ui.handle('click', async ({ sessionId, location }: { sessionId: string; location: Pick<FileClick, 'path' | 'line' | 'column'> }) => {
      const host = hostOf(sessionId);
      if (!host) throw new Error('Machine is not connected');
      const cwd = await cwdOf(sessionId);
      if (cwd === undefined) throw new Error('Workspace has no directory yet');
      if (schemeUri.test(location.path)) {
        await publishUri(context, location.path, host, cwd);
        return;
      }
      const path = posix.resolve(cwd, location.path);
      if (!await host.node.fs.stat(path)) return;
      await publishUri(context, fileUri(path, location.line, location.column), host, cwd);
    }),
  ];
}
