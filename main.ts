import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join, posix } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { MachineConnection, WorkspaceActive, WorkspaceRow, WorkspaceStatus } from '@lengmoxxl/sdk';
import type { MainContext } from '@lengmoxxl/sdk/channel';
import { registerFilePaths } from './file-links/paths';
import { registerImages } from './images';
import { terminalMachineOf } from './shared';
import type { AgentStatus, CodexSettings, Machine, MachineState, ReportedStatus, Session, Workspace } from './shared';

export const keys = { '<leader>a': { global: true, insert: true, desc: '切到工作区终端', event: 'core:show-view', data: { plugin: 'terminal-agent' } } };

// Which fields this plugin takes from init.ts, and the default each one falls back to.
export const config = {
  font: {
    family: { type: 'string', default: 'Menlo, monospace' },
    size: { type: 'number', default: 13 },
    lineHeight: { type: 'number', default: 1 },
  },
  gpuAcceleration: { type: 'boolean', default: true },
  machines: { type: 'array', default: [] },
  images: { maxCount: { type: 'number', default: 100 } },
  codex: {
    enabled: { type: 'boolean', default: false },
    command: { type: 'string', default: 'codex' },
    // The codex app-server command, run on the workspace's machine (local or remote); the key name is kept for existing configs.
    remoteCommand: { type: 'string', default: 'codex' },
    args: { type: 'array', default: [] },
  },
};

const localMachine: Machine = { id: 'local', name: '本机' };

// The environment a machine asks for: strings only, so a mistyped value drops out instead of reaching a node.
function machineEnvironment(input: unknown): Record<string, string> | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(input)) {
    if (typeof value === 'string') env[name] = value;
  }
  return Object.keys(env).length ? env : undefined;
}

/** The machines init.ts names, local first: a host is both the id and the ssh target, and 'local' is reserved. */
function machineList(given: unknown[], warn: (message: string) => void): Machine[] {
  const machines = [localMachine];
  for (const entry of given) {
    const { name, host, env } = (entry ?? {}) as { name?: unknown; host?: unknown; env?: unknown };
    if (host === 'local') {
      const label = typeof name === 'string' ? name.trim() : '';
      machines[0] = { ...localMachine, name: label || localMachine.name, env: machineEnvironment(env) };
      continue;
    }
    if (typeof name !== 'string' || !name.trim() || typeof host !== 'string' || host.startsWith('-') || !/^[\w.@:+-]+$/.test(host)) {
      warn(`Unusable machine in init.ts, expected { name, host }: ${JSON.stringify(entry)}`);
      continue;
    }
    if (machines.some((machine) => machine.id === host)) continue;
    machines.push({ id: host, name: name.trim(), host, env: machineEnvironment(env) });
  }
  return machines;
}

/** What a provider reports in the `git` of a `workspace-git` payload, as the `@lengmoxxl/sdk` README describes it. */
type WorkspaceGit = { branch: string; ahead: number; behind: number; dirty: boolean };

/** What `git status --porcelain=v2 --branch` printed: the workspace state and whether any untracked entry appeared. */
function parseGitStatus(stdout: Uint8Array) {
  const lines = Buffer.from(stdout).toString().split('\n');
  const head = lines.find((line) => line.startsWith('# branch.head '));
  const counts = lines.find((line) => line.startsWith('# branch.ab '))?.split(/\s+/).slice(2) ?? [];
  return {
    git: {
      branch: head?.slice('# branch.head '.length).trim() ?? '',
      ahead: Number(counts[0]?.slice(1)) || 0,
      behind: Number(counts[1]?.slice(1)) || 0,
      dirty: lines.some((line) => line !== '' && !line.startsWith('#')),
    } satisfies WorkspaceGit,
    untracked: lines.some((line) => line.startsWith('? ')),
  };
}

export async function activate(context: MainContext) {
  const path = join(context.host.dataDirectory, 'config.json');
  const settings: { machines: unknown[]; images: { maxCount: number }; codex: CodexSettings } = context.host.config;
  const machines = machineList(settings.machines, (message) => context.notify.warn(message));
  let workspaces: Workspace[] = [];
  let active: string | undefined;
  const lifetime = new AbortController();
  const connections = new Map<string, {
    ready: Promise<MachineConnection>;
    node?: MachineConnection;
    unsubscribe?: () => void;
  }>();
  const states = new Map<string, MachineState>();
  const failures = new Map<string, string>();
  const handlers: (() => void)[] = [];
  // What each workspace's agent last reported. A workspace with no entry has said nothing yet.
  const agentStates = new Map<string, AgentStatus>();
  // Workspaces whose agent reports through OSC 7501; output sensing is only a fallback behind them.
  const protocolDriven = new Set<string>();
  // What the sidebar was told about each workspace, by topic: a value goes out only when it changes, and a value that
  // cannot be worked out is not sent at all — the row keeps what it last said until it is told again.
  const reported = new Map<string, string>();
  function report(topic: string, id: string, payload: Record<string, unknown>) {
    const key = `${topic} ${id}`;
    const shape = JSON.stringify(payload);
    if (reported.get(key) === shape) return;
    reported.set(key, shape);
    void context.global.publish(topic, { id, ...payload })
      .catch((error: Error) => {
        // Roll back the cached shape so the next pass can retry this update.
        if (reported.get(key) === shape) reported.delete(key);
        context.log.warn(`Report ${topic}: ${error.message}`);
      });
  }
  function forget(topic: string, id: string) {
    reported.delete(`${topic} ${id}`);
  }
  // Completions the person has already looked at, by workspace.
  const acknowledged = new Set<string>();
  function drawnStatus(id: string) {
    const status = agentStates.get(id) ?? 'idle';
    if (status !== 'finished') return status;
    // The front is being watched, so its completion has been looked at.
    if (id === active) acknowledged.add(id);
    return acknowledged.has(id) ? 'idle' : status;
  }
  function reportStatus(id: string) {
    report('workspace-status', id, { status: drawnStatus(id) });
  }
  function setStatus(id: string, status: AgentStatus) {
    // Anything but a finish drops the remembered look, so the next finish can raise its check again.
    if (status !== 'finished') acknowledged.delete(id);
    agentStates.set(id, status);
    reportStatus(id);
  }
  // Two seconds without a report is a terminal that stopped: agent TUIs repaint while they work.
  const quietDelay = 2000;
  // One second: reports further apart than that start a new burst, and only a burst that lasts that long is work.
  const sustainedDelay = 1000;
  const bursts = new Map<string, { start: number; last: number }>();
  const quietTimers = new Map<string, ReturnType<typeof setTimeout>>();
  function clearFallback(id: string) {
    clearTimeout(quietTimers.get(id));
    quietTimers.delete(id);
    bursts.delete(id);
  }
  function sawOutput(sessionId: string) {
    const workspace = workspaces.find((workspace) => workspace.sessionId === sessionId);
    if (!workspace || protocolDriven.has(workspace.id)) return;
    const now = Date.now();
    const burst = bursts.get(workspace.id);
    const continued = burst !== undefined && now - burst.last <= sustainedDelay;
    const start = continued ? burst.start : now;
    bursts.set(workspace.id, { start, last: now });
    if (now - start >= sustainedDelay) setStatus(workspace.id, 'working');
    clearTimeout(quietTimers.get(workspace.id));
    quietTimers.set(workspace.id, setTimeout(() => {
      quietTimers.delete(workspace.id);
      if (agentStates.get(workspace.id) === 'working') setStatus(workspace.id, 'finished');
    }, quietDelay));
  }

  // The local node's terminal session and socket for each machine's Codex forward.
  type CodexForward = { forwardId: string; localSocket: string; remoteSocket?: string };
  const codexStored: Record<string, CodexForward> = Object.create(null);
  if (existsSync(path)) {
    const stored = JSON.parse(readFileSync(path, 'utf8')) as { workspaces: Workspace[]; codexServers?: Record<string, CodexForward> };
    const kept: Workspace[] = [];
    // A workspace on a machine init.ts no longer names has nowhere to run, so it is dropped.
    for (const workspace of stored.workspaces) {
      if (typeof workspace?.id !== 'string' || !machines.some((machine) => machine.id === workspace.machineId) || kept.some((item) => item.id === workspace.id)) continue;
      kept.push(workspace);
    }
    workspaces = kept;
    for (const [id, server] of Object.entries(stored.codexServers ?? {})) {
      if (typeof server?.forwardId === 'string' && typeof server?.localSocket === 'string') codexStored[id] = server;
    }
  }

  function save(force = false) {
    if (lifetime.signal.aborted && !force) return;
    writeFileSync(`${path}.tmp`, JSON.stringify({ workspaces, ...(Object.keys(codexStored).length ? { codexServers: codexStored } : {}) }, null, 2));
    renameSync(`${path}.tmp`, path);
  }

  const nodeFor = (id: string) => connections.get(id)?.node;

  async function open(id: string): Promise<MachineConnection> {
    lifetime.signal.throwIfAborted();
    const existing = connections.get(id);
    if (existing) return existing.ready;
    const machine = machines.find((machine) => machine.id === id);
    if (!machine) throw new Error('Unknown machine');
    const state: MachineState = { machineId: id, status: 'connecting', sessions: states.get(id)?.sessions ?? [], generation: 0 };
    // Register the pending connection before connect can fail synchronously or publish state.
    const ready = Promise.resolve().then(async () => {
      try {
        lifetime.signal.throwIfAborted();
        const node = await context.connect(machine, lifetime.signal);
        if (lifetime.signal.aborted) {
          node.disconnect();
          lifetime.signal.throwIfAborted();
        }
        const connection = connections.get(id)!;
        connection.node = node;
        connection.unsubscribe = node.onState((value) => {
          const previous = states.get(id);
          const state = { ...value, machineId: id };
          states.set(id, state);
          context.ui.publish('state', state);
          if (id === 'local' && value.status === 'connected' && value.generation !== previous?.generation) {
            for (const machineId of Object.keys(codexStored)) void releaseCodex(machineId).catch(() => {
              // A stale forward is released again on the next reconnect; one failed release must not block the rest.
            });
          }
          void announce().catch((error: Error) => context.log.warn(`Announce: ${error.message}`));
        });
        return node;
      } catch (error) {
        connections.delete(id);
        if (!lifetime.signal.aborted) {
          const failed: MachineState = { ...state, status: 'disconnected', error: error instanceof Error ? error.message : String(error) };
          states.set(id, failed);
          context.ui.publish('state', failed);
        }
        throw error;
      }
    });
    connections.set(id, { ready });
    states.set(id, state);
    context.ui.publish('state', state);
    return ready;
  }

  /** What the sidebar calls a workspace: the name it was given, or where it sits in the list. */
  function nameOf(workspace: Workspace) {
    return workspace.name ?? `工作区 ${workspaces.indexOf(workspace) + 1}`;
  }

  // Codex mode: the TUI runs locally, a local or remote `codex app-server` does the work.
  type CodexServer = { localSocket: string; forwardId?: string; remoteSocket?: string };
  const codexLive = new Map<string, CodexServer>();
  const codexStarting = new Map<string, Promise<CodexServer>>();
  const quote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

  function forwardListening(socket: string): Promise<boolean> {
    return new Promise((resolve) => {
      const probe = createConnection(socket);
      probe.once('connect', () => { probe.destroy(); resolve(true); });
      probe.once('error', () => resolve(false));
      probe.setTimeout(2000, () => { probe.destroy(); resolve(false); });
    });
  }

  function closeCodexForward(local: MachineConnection, sessions: Session[], id: string) {
    if (sessions.some((session) => session.id === id)) return local.pty.close(id);
    // Stored IDs from older versions can still refer to a connection-owned subprocess.
    return local.subprocess.close(id).catch(() => {
      // The compatibility ID may already be gone on the node; closing is best-effort.
    });
  }

  /** Run SSH as a node-held terminal, which stays alive when the desktop disconnects. */
  function codexServer(machine: Machine, local: MachineConnection, sessions: Session[]): Promise<CodexServer> {
    const starting = codexStarting.get(machine.id);
    if (starting) return starting;
    const result = (async () => {
      // The default managed daemon is durable and shared; starting it is idempotent and reports its control socket.
      // The host injects the machine's environment with its variables expanded; passing it raw here would override that.
      const started = await nodeFor(machine.id)!.subprocess.exec(settings.codex.remoteCommand, ['app-server', 'daemon', 'start'], { cwd: '/' });
      const socketPath = started.code === 0 ? (JSON.parse(started.stdout.toString()) as { socketPath?: string }).socketPath : undefined;
      if (!socketPath) throw new Error(started.stderr.toString().trim() || 'codex daemon 未返回 socket');
      if (!machine.host) {
        // The local daemon's control socket is already here; the TUI connects to it without a forward.
        const live = codexLive.get(machine.id);
        if (live?.localSocket === socketPath) return live;
        const server: CodexServer = { localSocket: socketPath };
        codexLive.set(machine.id, server);
        return server;
      }
      const stored = codexStored[machine.id];
      const existing = stored ?? codexLive.get(machine.id);
      if (existing?.remoteSocket === socketPath && existing.forwardId
        && sessions.some((session) => session.id === existing.forwardId && session.exit_code === null)
        && await forwardListening(existing.localSocket)) {
        codexLive.set(machine.id, existing);
        return existing;
      }
      if (stored) await closeCodexForward(local, sessions, stored.forwardId);
      // Keep the endpoint the TUI was launched with. A colon in a host name would split ssh's -L argument.
      const localSocket = stored?.localSocket ?? join(context.host.dataDirectory, `codex-${machine.id.replace(/:/g, '_')}.sock`);
      if (existsSync(localSocket)) unlinkSync(localSocket);
      lifetime.signal.throwIfAborted();
      const forward = await local.pty.create(undefined, { cwd: '/', label: `${machine.name} - codex ssh` });
      const server = { localSocket, forwardId: forward.id, remoteSocket: socketPath };
      codexStored[machine.id] = server;
      try {
        lifetime.signal.throwIfAborted();
        // Save the terminal's ID before startup waits, so the next window can find it even if this one quits.
        save();
        const pty = await local.pty.attach(forward.id);
        let output = '';
        pty.onData(({ data }) => { output = (output + Buffer.from(data).toString()).slice(-2000); });
        // The desktop's connection to the remote node can own an SSH control master.
        const args = [
          '-N', '-S', 'none', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15',
          '-L', `${localSocket}:${socketPath}`, machine.host,
        ];
        await pty.write(`exec ssh ${args.map(quote).join(' ')}\n`);
        const deadline = Date.now() + 30_000;
        while (!(await forwardListening(localSocket))) {
          lifetime.signal.throwIfAborted();
          if (Date.now() > deadline || local.state.sessions.some((session) => session.id === forward.id && session.exit_code !== null)) {
            throw new Error(output.trim() || 'codex app-server 未就绪');
          }
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        await pty.detach();
      } catch (error) {
        await local.pty.close(forward.id).catch(() => {
          // The failed forward may already be gone; the original error below is what the caller needs.
        });
        if (codexStored[machine.id] === server) {
          delete codexStored[machine.id];
          save(true);
        }
        throw error;
      }
      codexLive.set(machine.id, server);
      return server;
    })();
    codexStarting.set(machine.id, result);
    const clear = () => { if (codexStarting.get(machine.id) === result) codexStarting.delete(machine.id); };
    void result.then(clear, clear);
    return result;
  }

  function hasCodexWorkspace(machineId: string) {
    return workspaces.some((workspace) => workspace.type === 'codex' && workspace.machineId === machineId);
  }

  /** The last codex workspace on a machine takes its forward down with it; the shared daemon stays. */
  async function releaseCodex(machineId: string) {
    if (hasCodexWorkspace(machineId)) return;
    const starting = codexStarting.get(machineId);
    if (starting) {
      await starting.catch(() => {
        // The failed start already reported to its caller; release still clears whatever it stored.
      });
      if (hasCodexWorkspace(machineId)) return;
    }
    const stored = codexStored[machineId];
    if (!stored) {
      codexLive.delete(machineId);
      return;
    }
    const local = nodeFor('local');
    if (!local) return;
    const sessions = await local.pty.list();
    if (hasCodexWorkspace(machineId) || codexStored[machineId] !== stored) return;
    codexLive.delete(machineId);
    await closeCodexForward(local, sessions, stored.forwardId);
    if (codexStored[machineId] !== stored) return;
    delete codexStored[machineId];
    save();
  }

  async function ensureCodex(workspace: Workspace) {
    if (!workspace.cwd) return;
    const machine = machines.find((item) => item.id === workspace.machineId)!;
    // A shutdown while joining the workspace connection must still prevent opening the local TUI.
    await open(machine.id);
    const node = await open('local');
    const sessions = await node.pty.list();
    if (!workspaces.includes(workspace)) return;
    const session = sessions.find((item) => item.id === workspace.sessionId);
    const server = await codexServer(machine, node, sessions);
    // The TUI is daemon-held: if it survived, rejoin it; the forward is re-established at the same socket, so it reconnects.
    if (!workspaces.includes(workspace) || session?.exit_code === null) return;
    if (workspace.sessionId !== undefined) await node.pty.close(workspace.sessionId).catch(() => {
      // The old TUI may already have exited; a fresh session is started below either way.
    });
    const sessionId = await startTerminal(workspace, node);
    if (!sessionId) return;
    const args = settings.codex.args.filter((arg): arg is string => typeof arg === 'string');
    const pty = await node.pty.attach(sessionId);
    // exec replaces the shell, so the session exits when codex does.
    await pty.write(`exec ${quote(settings.codex.command)} --remote ${quote(`unix://${server.localSocket}`)} --cd ${quote(workspace.cwd)}${args.map((arg) => ` ${quote(arg)}`).join(' ')}\n`);
    await pty.detach();
  }

  async function resolveCodexDirectory(machineId: string, input: string) {
    const trimmed = input.trim();
    if (!trimmed) throw new Error('请输入工作目录');
    const node = nodeFor(machineId)!;
    const path = await machinePath(machineId, node, trimmed);
    if (!(await node.fs.stat(path))?.isDirectory) throw new Error(`目录不存在: ${path}`);
    return path;
  }

  /** Answers a codex workspace's directory: validate it on the machine, name the row, start the terminal. The caller opens the machine and saves. */
  async function openCodex(workspace: Workspace, given: string) {
    const path = await resolveCodexDirectory(workspace.machineId, given);
    const previous = { cwd: workspace.cwd, name: workspace.name, sessionId: workspace.sessionId };
    workspace.cwd = path;
    if (!workspace.manual) workspace.name = posix.basename(workspace.cwd) || '/';
    try {
      await ensure(workspace);
    } catch (error) {
      workspace.cwd = previous.cwd;
      workspace.name = previous.name;
      if (workspace.sessionId !== previous.sessionId) {
        if (workspace.sessionId !== undefined) await nodeFor('local')?.pty.close(workspace.sessionId).catch(() => {
          // The rollback still restores the recorded session even if the new one already exited.
        });
        workspace.sessionId = previous.sessionId;
      }
      save(true);
      throw error;
    }
  }

  const startingTerminals = new Map<string, Promise<void>>();
  const canStart = (workspace: Workspace) => !lifetime.signal.aborted && workspaces.includes(workspace);

  function ensure(workspace: Workspace) {
    if (!canStart(workspace)) return;
    const starting = startingTerminals.get(workspace.id);
    if (starting) return starting;
    const result = workspace.type === 'codex' ? ensureCodex(workspace) : ensureShell(workspace);
    startingTerminals.set(workspace.id, result);
    const clear = () => { if (startingTerminals.get(workspace.id) === result) startingTerminals.delete(workspace.id); };
    void result.then(clear, clear);
    return result;
  }

  /** Keep a running shell, or replace it in the last directory the workspace recorded. */
  async function ensureShell(workspace: Workspace) {
    const node = nodeFor(workspace.machineId)!;
    const session = workspace.sessionId === undefined ? undefined : (await node.pty.list()).find((item) => item.id === workspace.sessionId);
    if (session?.exit_code === null) return;
    if (workspace.sessionId !== undefined) await node.pty.close(workspace.sessionId).catch(() => {
      // The recorded shell may already have exited; a replacement is created below either way.
    });
    // A cwd that is not a directory fails the create outright.
    const cwd = workspace.cwd && (await node.fs.stat(workspace.cwd))?.isDirectory ? workspace.cwd : undefined;
    await startTerminal(workspace, node, cwd);
  }

  async function startTerminal(workspace: Workspace, node: MachineConnection, cwd?: string) {
    if (!canStart(workspace)) return;
    const kind = workspace.type === 'codex' ? 'codex' : 'agent';
    const created = await node.pty.create({ rows: 24, cols: 80 }, { cwd, label: `${nameOf(workspace)} - ${kind}` });
    if (!canStart(workspace)) {
      await node.pty.close(created.id).catch(() => {
        // The workspace vanished while starting; its new shell is best-effort cleanup.
      });
      return;
    }
    workspace.sessionId = created.id;
    protocolDriven.delete(workspace.id);
    clearFallback(workspace.id);
    if (agentStates.has(workspace.id)) setStatus(workspace.id, 'idle');
    return created.id;
  }

  function sessionFor(workspace: Workspace) {
    return states.get(terminalMachineOf(workspace))?.sessions.find((item) => item.id === workspace.sessionId);
  }

  function rows(): WorkspaceRow[] {
    return workspaces.map((workspace) => {
      const session = sessionFor(workspace);
      return {
        id: workspace.id,
        label: nameOf(workspace),
        machine: machines.find((machine) => machine.id === workspace.machineId)!.name,
        running: session?.exit_code === null,
        status: drawnStatus(workspace.id) as WorkspaceStatus,
      };
    });
  }

  // A workspace list and a terminal's report are two kinds of change: the rows themselves, and what one row's
  // terminal last showed. Only the first is worth every listener pulling the list again, so the second goes out
  // on a topic of its own. Status is left out of this comparison for the same reason.
  const shapeOf = (list: WorkspaceRow[]) => JSON.stringify(list.map(({ status, ...rest }) => rest));
  let announced = '';
  // A live directory read between polls can mark the announced cwd unknown until the next refresh.
  let announcedFront: { shape: string; workspaceId?: string; cwd?: string | null } | undefined;
  // The window draws the list from this, and the tab views follow whichever workspace is in front.
  async function announce(forceFront = false) {
    if (lifetime.signal.aborted) return;
    context.ui.publish('config', { workspaces, active });
    // The front decides what each row draws, so every row is worked out again here.
    for (const workspace of workspaces) reportStatus(workspace.id);
    const list = rows();
    const shape = shapeOf(list);
    if (shape !== announced) {
      const previous = announced;
      announced = shape;
      try { await context.global.publish('workspaces', list); }
      catch (error) {
        // Roll back so the next pass publishes this list again instead of skipping it as already announced.
        if (announced === shape) announced = previous;
        throw error;
      }
    }
    if (lifetime.signal.aborted) return;
    const workspace = workspaces.find((item) => item.id === active);
    const machine = workspace && machines.find((machine) => machine.id === workspace.machineId);
    const session = workspace && sessionFor(workspace);
    const front: WorkspaceActive | null = machine && workspace && session?.exit_code === null
      ? { machine, sessionId: session.id, workspaceId: workspace.id, name: nameOf(workspace) }
      : null;
    const previous = announcedFront;
    const next = { shape: JSON.stringify(front), workspaceId: front?.workspaceId, cwd: front ? workspace?.cwd : undefined };
    announcedFront = next;
    try {
      if (forceFront || next.shape !== previous?.shape) {
        await context.global.publish('workspace:active', front);
      } else if (front && next.cwd !== previous?.cwd) {
        await context.global.publish('workspace:cwd', front.workspaceId);
      }
    } catch (error) {
      // Roll back so the next pass publishes this front again instead of skipping it as already announced.
      if (announcedFront === next) announcedFront = previous;
      throw error;
    }
  }

  function hostOf(sessionId: string) {
    const workspace = workspaces.find((workspace) => workspace.sessionId === sessionId);
    const machine = machines.find((machine) => machine.id === workspace?.machineId);
    const node = machine && nodeFor(machine.id);
    if (!machine || !node) return undefined;
    return { machine, node };
  }

  // The directory a session's paths resolve against, read from the workspace's own location rather than the pty here.
  async function cwdOf(sessionId: string) {
    const workspace = workspaces.find((workspace) => workspace.sessionId === sessionId);
    if (!workspace) return undefined;
    const at = await located(workspace);
    if (at && locationIsCurrent(workspace, at)) return at.cwd;
  }

  const homes = new Map<string, Promise<string>>();
  function homeOf(machineId: string, node: MachineConnection) {
    let value = homes.get(machineId);
    if (!value) {
      // `$0` only names the script to the shell, and `/` is a directory every machine has, so nothing here
      // depends on where the node itself was started.
      value = node.subprocess.exec('/bin/sh', ['-c', 'printf %s "$HOME"', 'wangcai-terminal-agent'], { cwd: '/' })
        .then((result) => {
          if (result.code === 0) return Buffer.from(result.stdout).toString().trim();
          // Without the node's HOME the location falls back to `/`; a later call retries the lookup.
          context.log.warn(`Home directory on ${machineId}: exit ${result.code} ${Buffer.from(result.stderr).toString().trim()}`);
          return '';
        })
        .catch((error: Error) => {
          // Without the node's HOME the location falls back to `/`; a later call retries the lookup.
          context.log.warn(`Home directory on ${machineId}: ${error.message}`);
          return '';
        })
        .then((home) => {
          // An empty answer is not cached so a transient failure does not stick for this machine.
          if (!home) homes.delete(machineId);
          return home;
        });
      homes.set(machineId, value);
    }
    return value;
  }

  /** Interpret a typed directory on the machine: expand ~ and resolve against its home, so opening and completion read it the same way. */
  async function machinePath(machineId: string, node: MachineConnection, input: string) {
    const home = await homeOf(machineId, node);
    const expanded = input === '~' && home ? home : input.startsWith('~/') && home ? posix.join(home, input.slice(2)) : input;
    return posix.resolve(home || '/', expanded);
  }

  // Where a workspace's work sits now, and the connection that reaches it: a codex workspace keeps the directory it
  // was opened with on its machine, a shell workspace is wherever its shell is. Undefined when unreadable.
  type Location = { node: MachineConnection; cwd: string; sessionId?: string; generation?: number };
  async function located(workspace: Workspace): Promise<Location | undefined> {
    const node = nodeFor(workspace.machineId);
    if (!node) return undefined;
    const sessionId = workspace.sessionId;
    if (workspace.type === 'codex') return workspace.cwd ? { node, cwd: workspace.cwd, sessionId } : undefined;
    if (!sessionId) return undefined;
    const generation = node.state.generation;
    // A stale or disconnected session has no readable directory, so the workspace is not located this pass.
    const cwd = await node.pty.cwd(sessionId).catch(() => undefined);
    return cwd === undefined ? undefined : { node, cwd, sessionId, generation };
  }

  function locationIsCurrent(workspace: Workspace, at: Location) {
    const { status, generation } = at.node.state;
    return workspace.sessionId === at.sessionId && nodeFor(workspace.machineId) === at.node && workspaces.includes(workspace)
      && (at.generation === undefined || (status === 'connected' && generation === at.generation));
  }

  // Walks the workspaces whose terminal is up, each with the directory its shell is in now.
  async function* terminals() {
    for (const workspace of workspaces) {
      const at = await located(workspace);
      if (at) yield { workspace, at };
    }
  }

  // A pass that takes a while is not run on top of the one still going; a call made during one runs after it.
  function alone(pass: () => Promise<void>) {
    let running = false;
    let pending = false;
    return async () => {
      if (running) {
        pending = true;
        return;
      }
      running = true;
      try {
        do {
          pending = false;
          await pass();
        } while (pending);
      } finally {
        running = false;
      }
    };
  }

  // A row is named after the directory its shell is in, and a directory read is cheap enough to keep that a second behind at
  // most.
  const followRefresh = 1000;
  // One 5-second poll checks tracked changes; every 6th poll also checks untracked files.
  const gitRefresh = 5000;
  const untrackedEvery = 6;
  const untrackedDirtyAt = new Map<string, string>();
  let gitPasses = 0;
  const follow = alone(async () => {
    let changed = false;
    for await (const { workspace, at } of terminals()) {
      if (workspace.type === 'codex' || !locationIsCurrent(workspace, at)) continue;
      const { node, cwd } = at;
      // A replacement terminal opens where this shell is.
      if (cwd !== workspace.cwd) {
        workspace.cwd = cwd;
        changed = true;
      }
      // A name given by hand stays what it is, wherever the shell goes.
      if (workspace.manual) continue;
      const home = await homeOf(workspace.machineId, node);
      if (workspace.manual || !locationIsCurrent(workspace, at)) continue;
      const name = cwd === home ? '~' : posix.basename(cwd) || '/';
      if (name !== workspace.name) {
        workspace.name = name;
        changed = true;
      }
    }
    if (changed) save();
    if (changed || announcedFront?.cwd === null) await announce();
  });
  const readGit = alone(async () => {
    const checkUntracked = ++gitPasses % untrackedEvery === 0;
    for await (const { workspace, at } of terminals()) {
      if (!locationIsCurrent(workspace, at)) continue;
      const { node, cwd } = at;
      const env = { GIT_OPTIONAL_LOCKS: '0' };
      const run = (...args: string[]) => node.subprocess.exec('git', args, { cwd, env });
      let status;
      try {
        status = await run('-c', 'core.fsmonitor=false', 'status', '--porcelain=v2', '--branch',
          `--untracked-files=${checkUntracked ? 'normal' : 'no'}`);
      } catch {
        // The machine or the directory is gone; nothing to say this pass.
        continue;
      }
      if (status.code === 0) {
        const { git, untracked } = parseGitStatus(status.stdout);
        if (checkUntracked) {
          if (untracked) untrackedDirtyAt.set(workspace.id, cwd);
          else untrackedDirtyAt.delete(workspace.id);
        }
        if (untrackedDirtyAt.get(workspace.id) === cwd) git.dirty = true;
        report('workspace-git', workspace.id, { git });
        continue;
      }
      // When `status` fails, only a directory git cannot work in is no repository; the exit code decides, because the
      // message git prints is translated.
      let inside;
      try {
        inside = await run('rev-parse', '--is-inside-work-tree');
      } catch {
        // The machine or the directory is gone; nothing to say this pass.
        continue;
      }
      if (inside.code !== 0) {
        untrackedDirtyAt.delete(workspace.id);
        report('workspace-git', workspace.id, { git: null });
      }
    }
  });
  const followTimer = setInterval(() => void follow().catch((error: Error) => context.log.warn(`Follow: ${error.message}`)), followRefresh);
  const gitTimer = setInterval(() => void readGit().catch((error: Error) => context.log.warn(`Git: ${error.message}`)), gitRefresh);

  handlers.push(...registerFilePaths(context, hostOf, cwdOf));
  handlers.push(registerImages(context, hostOf, settings.images.maxCount));
  handlers.push(context.ui.handle('config', () => ({ workspaces, active })));
  handlers.push(context.ui.handle('workspaces', rows));
  handlers.push(context.ui.handle('states', () => [...states.values()]));
  handlers.push(context.ui.handle('activity', ({ sessionId }: { sessionId: string }) => sawOutput(sessionId)));
  handlers.push(context.ui.handle('report', ({ sessionId, status }: { sessionId: string; status: ReportedStatus }) => {
    const workspace = workspaces.find((item) => item.sessionId === sessionId);
    if (!workspace) return;
    if (status === 'clear') {
      protocolDriven.delete(workspace.id);
      clearFallback(workspace.id);
      setStatus(workspace.id, 'idle');
      return;
    }
    if (status !== 'idle' && status !== 'working' && status !== 'blocked' && status !== 'error' && status !== 'finished') return;
    protocolDriven.add(workspace.id);
    clearFallback(workspace.id);
    // OpenCode follows its done report with idle; keep the finish until new work, clear, or viewing the row.
    if (status === 'idle' && agentStates.get(workspace.id) === 'finished') return;
    setStatus(workspace.id, status);
  }));
  handlers.push(context.ui.handle('cwd', async ({ workspaceId }: { workspaceId: string }) => {
    const workspace = workspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw new Error('Unknown workspace');
    const at = await located(workspace);
    if (at && locationIsCurrent(workspace, at)) {
      if (workspace.id === announcedFront?.workspaceId && at.cwd !== workspace.cwd) announcedFront.cwd = null;
      return at.cwd;
    }
    if (!workspace.cwd) throw new Error('Workspace has no directory yet');
    return workspace.cwd;
  }));
  const menuEntry = (machine: Machine, codex = false) => ({
    key: `${codex ? 'codex:' : ''}${machine.id}`,
    label: codex ? `codex + ${machine.name}` : machine.name,
    hint: machine.host,
    error: failures.get(machine.id),
  });
  handlers.push(context.ui.handle('workspace-menu', () => [
    ...machines.map((machine) => menuEntry(machine)),
    ...(settings.codex.enabled ? machines.map((machine) => menuEntry(machine, true)) : []),
  ]));
  handlers.push(context.ui.handle('workspace-create', async ({ key, cwd, type, after }: { key: string; cwd?: string; type?: string; after?: string }) => {
    // Menu entries carry the type in the key; a programmatic caller passes it beside a plain machine key.
    const codex = type === 'codex' || key.startsWith('codex:');
    const machineId = key.startsWith('codex:') ? key.slice('codex:'.length) : key;
    const machine = machines.find((item) => item.id === machineId);
    if (!machine) throw new Error('Unknown machine');
    // Without a directory, Codex waits for the pane's prompt before connecting.
    if (!codex || cwd) {
      try {
        await open(machine.id);
        failures.delete(machine.id);
      } catch (error) {
        failures.set(machine.id, error instanceof Error ? error.message : String(error));
        throw error;
      }
    }
    const path = codex && cwd ? await resolveCodexDirectory(machine.id, cwd) : undefined;
    const workspace: Workspace = codex
      ? { id: randomUUID(), machineId: machine.id, type: 'codex', name: `codex + ${machine.name}`, ...(path ? { cwd: path } : {}) }
      : { id: randomUUID(), machineId: machine.id, cwd };
    const previousActive = active;
    const afterIndex = typeof after === 'string' ? workspaces.findIndex((item) => item.id === after) : -1;
    if (afterIndex < 0) workspaces.push(workspace);
    else workspaces.splice(afterIndex + 1, 0, workspace);
    active = workspace.id;
    try {
      if (!codex) await ensure(workspace);
      else if (cwd) await openCodex(workspace, cwd);
    } catch (error) {
      workspaces = workspaces.filter((item) => item !== workspace);
      active = previousActive;
      if (workspace.sessionId !== undefined) {
        await nodeFor(terminalMachineOf(workspace))?.pty.close(workspace.sessionId).catch(() => {
          // The failed start may already have closed or lost its shell; rollback still continues.
        });
      }
      if (codex) await releaseCodex(workspace.machineId).catch(() => {
        // The workspace is already being removed; a failed forward release is retried on the next local connect.
      });
      save(true);
      await announce().catch((announceError: Error) => {
        // The original failure below is what the caller needs; only log a failed retry announcement.
        context.log.warn(`Announce: ${announceError.message}`);
      });
      throw error;
    }
    save();
    await announce();
    return { id: workspace.id };
  }));
  handlers.push(context.ui.handle('codex-open', async ({ id, cwd }: { id: string; cwd: string }) => {
    const workspace = workspaces.find((item) => item.id === id);
    if (!workspace || workspace.type !== 'codex') throw new Error('Unknown workspace');
    try {
      await open(workspace.machineId);
      failures.delete(workspace.machineId);
      await openCodex(workspace, cwd);
      save();
      await announce();
    } catch (error) {
      failures.set(workspace.machineId, error instanceof Error ? error.message : String(error));
      await announce().catch((announceError: Error) => {
        // The original failure below is what the caller needs; only log a failed retry announcement.
        context.log.warn(`Announce: ${announceError.message}`);
      });
      throw error;
    }
  }));
  handlers.push(context.ui.handle('codex-directories', async ({ id, path }: { id: string; path: string }) => {
    const workspace = workspaces.find((item) => item.id === id);
    if (!workspace || workspace.type !== 'codex') return [];
    await open(workspace.machineId);
    // The plugin can release its reference before the connection promise resumes.
    const node = nodeFor(workspace.machineId);
    if (!node) return [];
    const entries = await node.fs.readDirectory(await machinePath(workspace.machineId, node, path)).catch((error: Error) => {
      // A directory that cannot be listed offers no suggestions; typing still opens the path as typed.
      context.log.warn(`Codex directories ${path}: ${error.message}`);
      return [];
    });
    return entries.filter((entry) => entry.isDirectory).map((entry) => entry.name);
  }));
  handlers.push(context.ui.handle('workspace-select', async ({ id }: { id: string }) => {
    const workspace = workspaces.find((item) => item.id === id);
    if (!workspace) throw new Error('Unknown workspace');
    active = id;
    try {
      await open(workspace.machineId);
      failures.delete(workspace.machineId);
      await ensure(workspace);
      save();
    } catch (error) {
      failures.set(workspace.machineId, error instanceof Error ? error.message : String(error));
      await announce().catch((announceError: Error) => {
        // The original failure below is what the caller needs; only log a failed retry announcement.
        context.log.warn(`Announce: ${announceError.message}`);
      });
      throw error;
    }
    await announce();
  }));
  handlers.push(context.ui.handle('workspace-close', async ({ id }: { id: string }) => {
    const workspace = workspaces.find((item) => item.id === id);
    if (!workspace) return;
    if (workspace.type === 'codex' && (workspace.sessionId !== undefined || codexStored[workspace.machineId])) {
      await open('local').catch((error: Error) => {
        // Without the local node the stored forward cannot be released now; closing the workspace still proceeds.
        context.log.warn(`Open local for close: ${error.message}`);
      });
      if (!workspaces.includes(workspace)) return;
    }
    workspaces = workspaces.filter((item) => item.id !== id);
    if (workspace.sessionId !== undefined) {
      await nodeFor(terminalMachineOf(workspace))?.pty.close(workspace.sessionId).catch(() => {
        // The shell or its connection may already be gone; the workspace itself still closes.
      });
    }
    agentStates.delete(id);
    protocolDriven.delete(id);
    forget('workspace-status', id);
    forget('workspace-git', id);
    untrackedDirtyAt.delete(id);
    acknowledged.delete(id);
    clearFallback(id);
    if (active === id) active = undefined;
    save();
    const releasing = workspace.type === 'codex' ? releaseCodex(workspace.machineId).catch((error: Error) => {
      // The workspace is already closed; a failed forward release leaves stored state for the next local connect.
      context.log.warn(`Release codex ${workspace.machineId}: ${error.message}`);
    }) : undefined;
    await announce();
    await releasing;
  }));

  handlers.push(context.ui.handle('workspace-rename', async ({ id, name }: { id: string; name: string }) => {
    const workspace = workspaces.find((item) => item.id === id);
    if (!workspace) return;
    workspace.name = name.trim() || undefined;
    workspace.manual = workspace.name !== undefined;
    // Recompute at once, or the row falls back to its numbered name until the next tick.
    if (!workspace.manual) void follow().catch((error: Error) => context.log.warn(`Follow: ${error.message}`));
    save();
    await announce();
  }));
  handlers.push(context.ui.handle('workspace-move', async ({ id, before }: { id: string; before?: string }) => {
    if (id === before) return;
    const index = workspaces.findIndex((workspace) => workspace.id === id);
    if (index < 0) return;
    const [workspace] = workspaces.splice(index, 1);
    const target = workspaces.findIndex((item) => item.id === before);
    workspaces.splice(target < 0 ? workspaces.length : target, 0, workspace);
    save();
    await announce();
  }));
  handlers.push(context.global.subscribe('workspace:query', () => {
    // A tab that opens later asks for what it missed: this answer goes out even when nothing moved since.
    void announce(true).catch((error: Error) => context.log.warn(`Announce: ${error.message}`));
  }));
  handlers.push(context.ui.handle('address', ({ machineId }: { machineId: string }) => {
    const node = nodeFor(machineId);
    if (!node) throw new Error('Machine is not connected');
    return `ws://localhost:${node.port}`;
  }));
  if (Object.keys(codexStored).some((id) => !hasCodexWorkspace(id))) void open('local').catch((error: Error) => {
    // Stored forwards are retried the next time the plugin opens; a failed local connect needs no notice here.
    context.log.warn(`Open local: ${error.message}`);
  });
  return async () => {
    clearInterval(followTimer);
    clearInterval(gitTimer);
    untrackedDirtyAt.clear();
    for (const timer of quietTimers.values()) clearTimeout(timer);
    quietTimers.clear();
    protocolDriven.clear();
    for (const remove of handlers) remove();
    lifetime.abort();
    for (const { unsubscribe } of connections.values()) unsubscribe?.();
    if (startingTerminals.size) await Promise.allSettled(startingTerminals.values());
    for (const { node } of connections.values()) node?.disconnect();
    connections.clear();
  };
}
