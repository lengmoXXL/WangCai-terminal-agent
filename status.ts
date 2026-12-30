import type { AgentStatus, ReportedStatus } from './shared';

// What each OSC 7501 state says about the workspace.
const states = new Map<string, ReportedStatus>([
  ['idle', 'idle'],
  ['working', 'working'],
  ['blocked', 'blocked'],
  ['done', 'finished'],
  ['error', 'error'],
  ['clear', 'clear'],
]);

/** The reply to the feature-detection probe, written back into the terminal as input. */
export const programStatusReply = '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\';

/** Reads the payload after OSC 7501;. Returns 'probe' for the query, undefined for a report it cannot use. */
export function parseProgramStatus(data: string): ReportedStatus | 'probe' | undefined {
  if (data === '?') return 'probe';
  let state: string | undefined;
  for (const pair of data.split(':')) {
    const at = pair.indexOf('=');
    if (at < 0) continue;
    const key = pair.slice(0, at);
    // Child records carry an id and describe one tab, not the program's root status.
    if (key === 'id') return undefined;
    if (key === 'state') state = pair.slice(at + 1);
  }
  return state === undefined ? undefined : states.get(state);
}

/** Reads the payload after OSC 133; into a workspace status. Unknown markers and parameters are ignored. */
export function parseShellStatus(data: string): AgentStatus | undefined {
  const [mark, ...parameters] = data.split(';');
  if (mark === 'C') return 'working';
  if (mark === 'A' || mark === 'B' || mark === 'I' || mark === 'N' || mark === 'P') return 'idle';
  if (mark !== 'D') return undefined;
  const exit = parameters.find((parameter) => /^\d+$/.test(parameter));
  const failed = (exit !== undefined && exit !== '0') || parameters.some((parameter) => /^err=.+/.test(parameter));
  return failed ? 'error' : 'finished';
}
