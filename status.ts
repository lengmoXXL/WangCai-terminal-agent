import type { AgentStatus, ReportedStatus } from './shared';

const utf8 = new TextEncoder();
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

export type ProgramReport = { id?: string; status: ReportedStatus };

/** The workspace status for one raw OSC 7501 state value. */
export function statusOfOscState(state: string): ReportedStatus | undefined {
  return states.get(state);
}

/** Reads the payload after OSC 7501;. Returns 'probe' for the query, undefined for a report it cannot use. */
export function parseProgramStatus(data: string): ProgramReport | 'probe' | undefined {
  if (data === '?') return 'probe';
  if (utf8.encode(data).length > 4096) return undefined;
  let state: string | undefined;
  let id: string | undefined;
  for (const pair of data.split(':')) {
    const at = pair.indexOf('=');
    if (at < 0) continue;
    const key = pair.slice(0, at);
    const value = pair.slice(at + 1);
    if (key === 'id') id = value;
    else if (key === 'state') state = value;
  }
  const status = state === undefined ? undefined : statusOfOscState(state);
  if (!status) return undefined;
  if (id !== undefined && (id.length > 128 || !/^[A-Za-z0-9_.+-]{1,32}(?:\/[A-Za-z0-9_.+-]{1,32}){0,7}$/.test(id))) return undefined;
  return id === undefined ? { status } : { id, status };
}

/** One record working keeps the workspace working; finished records only show once nothing outranks them. */
export function aggregateStatuses(statuses: Iterable<AgentStatus>): AgentStatus {
  const seen = new Set(statuses);
  for (const status of ['blocked', 'working', 'error', 'finished'] as const) {
    if (seen.has(status)) return status;
  }
  return 'idle';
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
