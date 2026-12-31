import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Terminal } from '@xterm/xterm';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import type { Theme, WorkspaceActive } from '@lengmoxxl/sdk';
import type { PluginBridge } from '@lengmoxxl/sdk/bridge';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import { trackCommand } from './command';
import { registerFileLinks } from './file-links/links';
import { terminalOutput } from './output';
import { drawScrollbar } from './scrollbar';
import { aggregateStatuses, parseProgramStatus, parseShellStatus, programStatusReply, statusOfOscState } from './status';
import { imageTooLarge, maxImageBytes, terminalMachineOf } from './shared';
import type { AgentStatus, Config, MachineState, ProgramStatusRecord, ReportSource, ReportedStatus, Session, Settings, WangcaiAPI, Workspace } from './shared';
import '@xterm/xterm/css/xterm.css';
import './style.css';

let api: WangcaiAPI;
// The session in front, kept as the config arrives: a key that shows this page can come before React has drawn it.
let frontSessionId: string | undefined;
// Kept out of the pane's props: a theme in them would build the terminal again on a switch, and a terminal built again
// loses the scrollback and the program's own drawing.
let theme: Theme;
// xterm names the selection by its own word, and takes the rest of the tokens as they are. Unfocused, its block cursor
// takes the editor's dim block instead of an outline: the cursor colour mixed with the background at 40%, with the
// character kept in the foreground colour rather than hidden behind the accent.
const inactiveCursor = (given: Theme) => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  context.fillStyle = given.background;
  context.fillRect(0, 0, 1, 1);
  context.globalAlpha = 0.4;
  context.fillStyle = given.cursor;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
  return `rgb(${r}, ${g}, ${b})`;
};
const xtermTheme = (given: Theme, focused: boolean) => ({
  ...given,
  selectionBackground: given.selection,
  ...(!focused && { cursor: inactiveCursor(given), cursorAccent: given.foreground }),
});

declare global { interface Window { wangcai: PluginBridge } }

// A window torn off for one workspace draws only that workspace, whatever the shared provider reports in front.
const pinned = new URLSearchParams(location.search).get('detached') || undefined;

// Electron's WebSocketStream stops pulling from the network when xterm needs to catch up.
declare class WebSocketStream {
  constructor(url: string);
  opened: Promise<{ readable: ReadableStream<ArrayBuffer | string>; writable: WritableStream<string> }>;
  closed: Promise<unknown>;
  close(): void;
}

type TerminalConnection = {
  socket: WebSocketStream;
  writer?: WritableStreamDefaultWriter<string>;
  ready: boolean;
};

type TerminalEvent =
  | { event: 'output' }
  | { event: 'snapshot'; rows: number; cols: number; program_status?: ProgramStatusRecord[] | null };

function TerminalPane({ context, session, active, connected, generation, profile, machineId }: {
  context: UiContext; session: Session; active: boolean; connected: boolean; generation: number; profile: Settings; machineId: string;
}) {
  const element = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal>(null);
  const report = useRef<() => void>(null);
  // The pane's own cue while its socket is down: it stays past the corner card, until a snapshot arrives.
  const [reconnecting, setReconnecting] = useState(false);

  useEffect(() => {
    // A new connection draws no cue from the one before it; a machine that is down keeps the reconnecting cue.
    setReconnecting(!connected);
    const surface = element.current!;
    const term = new Terminal({
      fontSize: profile.font.size, lineHeight: profile.font.lineHeight,
      fontFamily: profile.font.family,
      // The scrollbar is drawn over the grid by drawScrollbar: xterm's own would take a strip of the width for itself,
      // and its fit would hold that strip back.
      scrollbar: { showScrollbar: false },
      scrollback: 10_000, cols: session.cols, rows: session.rows,
      // The file-link wavy line is drawn with registerDecoration, a proposed API.
      allowProposedApi: true,
      cursorInactiveStyle: 'block',
      theme: xtermTheme(theme, false),
    });
    const addon = new FitAddon();
    term.loadAddon(addon);
    // What a program in the terminal copies goes to the system clipboard: OSC 52.
    term.loadAddon(new ClipboardAddon());
    const openAddress = (uri: string) => { void context.host.open(uri).catch((error: Error) => context.notify.error(error.message)); };
    // What the terminal prints as a web address is a link the app opens in a browser, on the click that holds
    // Command: on its own the click stays a click in the terminal.
    term.loadAddon(new WebLinksAddon((event, uri) => { if (event.metaKey) openAddress(uri); }));
    const lastStatus: Partial<Record<ReportSource, ReportedStatus>> = {};
    const reportStatus = (source: ReportSource, status: ReportedStatus) => {
      if (lastStatus[source] === status) return;
      lastStatus[source] = status;
      if (source === 'osc7501' && status === 'clear') {
        // Clearing is not cached, and shell reports after it must reach main again.
        lastStatus.osc7501 = undefined;
        lastStatus.osc133 = undefined;
      }
      void api.report(session.id, status, source).catch(() => {
        // A lost one-way report leaves the last state until a repeated or newer report replaces it.
        if (lastStatus[source] === status) lastStatus[source] = undefined;
      });
    };
    const records = new Map<string, AgentStatus>();
    const applyProgramStatus = (data: string): 'probe' | 'report' | undefined => {
      const report = parseProgramStatus(data);
      if (report === 'probe') return 'probe';
      if (!report) return undefined;
      if (report.status === 'clear') {
        if (report.id === undefined) {
          records.clear();
        } else {
          for (const key of [...records.keys()]) {
            if (key === report.id || key.startsWith(`${report.id}/`)) records.delete(key);
          }
        }
      } else {
        records.set(report.id ?? '', report.status);
      }
      return 'report';
    };
    const reportProgramStatus = () => reportStatus('osc7501', records.size ? aggregateStatuses(records.values()) : 'clear');
    const programStatus = term.parser.registerOscHandler(7501, (data) => {
      const result = applyProgramStatus(data);
      if (result === 'probe') {
        // A program asks before reporting: answer on its input, the way the terminal answers device attributes.
        term.input(programStatusReply, false);
        return true;
      }
      if (result === 'report') reportProgramStatus();
      return true;
    });
    const shellStatus = term.parser.registerOscHandler(133, (data) => {
      const status = parseShellStatus(data);
      if (status) reportStatus('osc133', status);
      return true;
    });
    term.open(surface);
    let focused = false;
    let currentTheme = theme;
    const applyTheme = () => { term.options.theme = xtermTheme(currentTheme, focused); };
    const textarea = term.textarea!;
    const onFocus = () => { focused = true; applyTheme(); };
    const onBlur = () => { focused = false; applyTheme(); };
    textarea.addEventListener('focus', onFocus);
    textarea.addEventListener('blur', onBlur);
    const links = registerFileLinks(term, {
      resolve: (paths) => api.resolve(session.id, paths),
      activate: (path, line, column) => { void api.click(session.id, { path, line, column }).catch((error: Error) => context.notify.error(error.message)); },
      openAddress,
    });
    // Command is what shows a link, and what the click on it opens with.
    const command = trackCommand(term.element!, links.setCommand);
    terminal.current = term;
    let alive = true;
    let replaying = false;
    const scrollbar = drawScrollbar(term, () => replaying);
    const output = terminalOutput(term);
    const pending: string[] = [];
    let connection: TerminalConnection | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const disconnect = () => {
      if (!connection) return;
      // Closing the socket directly with writes in flight can crash Electron during snapshot replay.
      if (connection.writer) void connection.writer.close().catch(() => {
        // The socket is being dropped either way; a failed close only loses its graceful shutdown.
      });
      else connection.socket.close();
      connection = undefined;
    };
    const send = (op: string, params: Record<string, unknown> = {}) => {
      // Failed writes also end the read loop, which owns reconnection.
      void connection?.writer?.write(JSON.stringify({ op, session_id: session.id, ...params })).catch(() => {});
    };
    // The node refuses an input chunk over 64 KiB, so a large paste goes out in pieces that fit, split on code points
    // so a multi-byte character is never cut in half.
    const sendInput = (data: string) => {
      let parts: string[] = [];
      let bytes = 0;
      for (const ch of data) {
        const code = ch.codePointAt(0)!;
        const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
        if (bytes + size > 65_536) { send('input', { data: parts.join('') }); parts = []; bytes = 0; }
        parts.push(ch);
        bytes += size;
      }
      if (parts.length) send('input', { data: parts.join('') });
    };
    const fitGrid = (forceReport = false) => {
      if (replaying || !surface.offsetWidth || !surface.offsetHeight) return;
      const { rows, cols } = term;
      addon.fit();
      // Another window may have resized the PTY while this pane was hidden.
      if (connection?.ready && (forceReport || rows !== term.rows || cols !== term.cols)) {
        send('resize', { rows: term.rows, cols: term.cols });
      }
    };
    report.current = () => fitGrid(true);
    if (connected) {
      let attempt = 0;
      // The app hands out another port when it reconnects, so every attempt asks for the address again.
      const connect = async () => {
        let reason = '终端连接已断开';
        try {
          const url = await api.address(machineId);
          if (!alive) return;
          const current: TerminalConnection = { socket: new WebSocketStream(url), ready: false };
          connection = current;
          // Queue keystrokes immediately on disconnect, even if the read loop is waiting on xterm.
          const onClose = () => { if (connection === current) connection = undefined; };
          void current.socket.closed.then(onClose, onClose);
          const { readable, writable } = await current.socket.opened;
          if (!alive) return;
          current.writer = writable.getWriter();
          send('attach');
          const reader = readable.getReader();
          const decoder = new TextDecoder();
          while (connection) {
            const { value: data, done } = await reader.read();
            if (done || !connection) break;
            if (typeof data === 'string') {
              const reply = JSON.parse(data);
              if (reply.error) context.notify.error(reply.error);
              continue;
            }
            const bytes = new Uint8Array(data);
            const length = new DataView(data).getUint32(0);
            const event = JSON.parse(decoder.decode(bytes.subarray(4, 4 + length))) as TerminalEvent;
            const payload = bytes.subarray(4 + length);
            if (event.event === 'output') {
              const pause = output.feed(payload);
              if (pause) await pause;
              continue;
            }
            if (Array.isArray(event.program_status)) {
              records.clear();
              for (const record of event.program_status) {
                const status = statusOfOscState(record.state);
                if (status && status !== 'clear') records.set(record.id ?? '', status);
              }
              reportProgramStatus();
            }
            // The snapshot confirms attachment. Ctrl+C must work while history is still replaying.
            if (!current.ready) {
              current.ready = true;
              attempt = 0;
              setReconnecting(false);
              for (const data of pending) sendInput(data);
              pending.length = 0;
            }
            replaying = true;
            await output.replay(payload, event.cols, event.rows);
            if (!alive) return;
            replaying = false;
            fitGrid(true);
          }
        } catch (error) {
          if (error instanceof Error && error.name !== 'WebSocketError') reason = error.message;
        }
        if (!alive) return;
        disconnect();
        replaying = false;
        output.clear();
        // One card per outage. The pane keeps its cue through subsequent retries.
        if (attempt === 0) {
          setReconnecting(true);
          context.notify.error(`${reason}，正在重连…`);
        }
        retry = setTimeout(() => void connect(), Math.min(1000 * 2 ** attempt++, 5000));
      };
      void connect();
    }
    const input = term.onData((data) => {
      // A pane may take focus before its socket has attached.
      if (connection?.ready) sendInput(data);
      else pending.push(data);
    });
    let pasting = Promise.resolve();
    const paste = (event: ClipboardEvent) => {
      const image = [...(event.clipboardData?.items ?? [])].find((item) => item.kind === 'file' && item.type.startsWith('image/'))?.getAsFile();
      if (!image) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      pasting = pasting.then(async () => {
        if (!connection?.ready || replaying) return;
        if (image.size > maxImageBytes) throw new Error(imageTooLarge);
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(image);
        });
        if (!alive) return;
        const path = await api.image(session.id, dataUrl);
        if (!connection?.ready || replaying) return;
        term.paste(/^[\w/.-]+$/.test(path) ? path : `'${path.replace(/'/g, "'\\''")}'`);
      }).catch((error: Error) => { if (alive) context.notify.error(error.message); });
    };
    term.attachCustomKeyEventHandler((event) => !(event.key.toLowerCase() === 'v' && (event.metaKey || event.ctrlKey) && !event.altKey));
    // Capture image pastes before xterm consumes the clipboard as plain text.
    surface.addEventListener('paste', paste, true);
    const observer = new ResizeObserver(() => fitGrid());
    observer.observe(surface);
    let tryWebgl = profile.gpuAcceleration;
    let webgl: WebglAddon | undefined;
    const disposeWithWebgl = (dispose: () => void) => {
      // Detached canvases can still hold GPU contexts, and failed setup can leave canvases attached.
      const canvases = webgl ? surface.querySelectorAll<HTMLCanvasElement>('.xterm-screen > canvas') : [];
      dispose();
      webgl = undefined;
      for (const canvas of canvases) {
        const gl = canvas.getContext('webgl2');
        if (gl && !gl.isContextLost()) gl.getExtension('WEBGL_lose_context')?.loseContext();
        canvas.remove();
      }
    };
    const fallbackWebgl = () => {
      tryWebgl = false;
      disposeWithWebgl(() => webgl?.dispose());
      fitGrid();
    };
    const loadWebgl = () => {
      // A pane can be hidden before the observer delivers the entry that cancels this task.
      if (!surface.offsetWidth || !surface.offsetHeight) return;
      try {
        webgl = new WebglAddon();
        webgl.onContextLoss(fallbackWebgl);
        term.loadAddon(webgl);
      } catch {
        fallbackWebgl();
        return;
      }
      fitGrid();
    };
    let webglTask = 0;
    const shown = new IntersectionObserver((entries) => {
      if (!alive) return;
      if (!tryWebgl || webgl) return;
      cancelIdleCallback(webglTask);
      if (entries.at(-1)!.isIntersecting) webglTask = requestIdleCallback(loadWebgl);
    });
    shown.observe(surface);
    const offTheme = context.global.subscribe<Theme>('theme', (next) => { currentTheme = next; applyTheme(); });
    return () => {
      alive = false;
      clearTimeout(retry);
      disconnect();
      output.dispose();
      cancelIdleCallback(webglTask);
      surface.removeEventListener('paste', paste, true);
      textarea.removeEventListener('focus', onFocus);
      textarea.removeEventListener('blur', onBlur);
      input.dispose(); observer.disconnect(); shown.disconnect(); offTheme();
      scrollbar.dispose(); command.dispose(); links.dispose(); programStatus.dispose(); shellStatus.dispose();
      disposeWithWebgl(() => term.dispose());
      terminal.current = null;
      report.current = null;
    };
  }, [session.id, connected, generation, profile]);

  useEffect(() => {
    if (!active) return;
    // The keys are this pane's as soon as it is in front: a frame later they would fall into the pane that just left.
    terminal.current?.focus();
    requestAnimationFrame(() => report.current?.());
  }, [active, connected, generation]);

  return <div className={`terminal-pane ${active ? 'active' : ''}`} data-session={session.id}>
    <div className="terminal-surface" ref={element} />
    {reconnecting && <div className="terminal-reconnecting">正在重连…</div>}
  </div>;
}

// A codex workspace before its directory is answered: ask for the directory, completing from the machine's fs. The
// directories of the one being typed are rows the arrow keys move through. Enter takes the row they are on into the
// input, and opens what the input says when no row is.
function CodexPrompt({ context, workspace }: { context: UiContext; workspace: Workspace }) {
  const [value, setValue] = useState('~/');
  // What the machine holds in the directory being typed, once it answers.
  const [held, setHeld] = useState<{ parent: string; names: string[] }>();
  // The row the keys or the pointer are on, or -1: what the input says is what Enter opens.
  const [index, setIndex] = useState(-1);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  // The field takes the keys whenever it can: when it mounts, and when a failed open has left it usable again, as the
  // window may have handed the keys to the page while the field was disabled.
  useEffect(() => { if (!busy) input.current?.focus(); }, [busy]);
  const cut = value.lastIndexOf('/');
  const parent = value.slice(0, cut + 1);
  const prefix = value.slice(cut + 1);
  useEffect(() => {
    if (!parent) { setHeld(undefined); return; }
    let alive = true;
    const timer = setTimeout(() => {
      api.codexDirectories(workspace.id, parent)
        .then((names) => { if (alive) setHeld({ parent, names }); })
        .catch(() => {
          // A failed directory listing clears suggestions for this prefix; typing on asks again.
          if (alive) setHeld(undefined);
        });
    }, 150);
    return () => { alive = false; clearTimeout(timer); };
  }, [parent, workspace.id]);
  // A row names a directory of the one being typed, so an answer for another directory is not shown while the machine
  // is asked about this one.
  const names = held?.parent === parent ? held.names.filter((name) => name.startsWith(prefix)) : [];
  const current = Math.min(index, names.length - 1);
  // The list is as tall as it may be, so the row the keys are on is brought into view.
  useEffect(() => { list.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' }); }, [current]);
  const open = (path: string) => {
    if (busy || !path.trim()) return;
    setBusy(true);
    api.codexOpen(workspace.id, path).catch((error: Error) => { context.notify.error(error.message); setBusy(false); });
  };
  // A directory taken from the list goes into the input as the directory to go on from, and no row is on.
  const fill = (name: string) => { setValue(`${parent}${name}/`); setIndex(-1); };
  const complete = () => {
    if (names.length === 0) return;
    if (names.length === 1) { fill(names[0]); return; }
    const common = names.reduce((left, right) => { let at = 0; while (at < left.length && at < right.length && left[at] === right[at]) at++; return left.slice(0, at); });
    if (common.length > prefix.length) { setValue(`${parent}${common}`); setIndex(-1); }
  };
  return <div className="codex-prompt">
    <div className="codex-prompt-card">
      <input ref={input} value={value} placeholder="工作目录，如 ~/project" spellCheck={false} disabled={busy}
        onChange={(event) => { setValue(event.target.value); setIndex(-1); }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setIndex(Math.max(0, Math.min(names.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1))));
          } else if (event.key === 'Enter') {
            event.preventDefault();
            if (current >= 0) fill(names[current]); else open(value);
          } else if (event.key === 'Tab') {
            event.preventDefault();
            complete();
          }
        }} />
      {names.length > 0 && !busy && <ul className="codex-prompt-list" ref={list}>
        {names.map((name, at) => <li key={name}>
          <button type="button" aria-current={at === current}
            // A pointer at rest can be reported as moving when the row under it changes; such a move reports no
            // movement of its own.
            onMouseMove={(event) => { if (event.movementX || event.movementY) setIndex(at); }}
            onClick={() => { fill(name); input.current?.focus(); }}>{name}/</button>
        </li>)}
      </ul>}
    </div>
  </div>;
}

function App({ context, profile }: { context: UiContext; profile: Settings }) {
  const [config, setConfig] = useState<Config>();
  const [configFailed, setConfigFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [states, setStates] = useState<Record<string, MachineState>>({});
  const [active, setActive] = useState<string | undefined>(pinned);
  const activeId = useRef<string | undefined>(pinned);
  const detached = useRef<string[]>([]);
  const [detachedIds, setDetachedIds] = useState<string[]>([]);
  const [detachedReady, setDetachedReady] = useState(pinned !== undefined);
  const clearedByDetach = useRef(false);
  const reopening = useRef(false);
  const area = useRef<HTMLDivElement>(null);
  const areaReady = Boolean(config) && (pinned !== undefined || detachedReady);

  useEffect(() => {
    const off = api.onState((state) => setStates((states) => ({ ...states, [state.machineId]: state })));
    const isDetached = (id: string | undefined) => id !== undefined && detached.current.includes(id);
    const setFront = (workspaceId: string | undefined, sessionId: string | undefined) => {
      activeId.current = workspaceId;
      frontSessionId = sessionId;
      setActive(workspaceId);
    };
    const apply = (next: Config) => {
      let nextActive: string | undefined;
      if (pinned) nextActive = pinned;
      else if (next.active && !isDetached(next.active)) {
        clearedByDetach.current = false;
        nextActive = next.active;
      } else {
        const current = activeId.current;
        nextActive = clearedByDetach.current || isDetached(current) ? undefined : current;
      }
      setFront(nextActive, next.workspaces.find((workspace) => workspace.id === nextActive)?.sessionId);
      setConfig(next);
      setConfigFailed(false);
    };
    const offConfig = api.onConfig(apply);
    const offActive = context.global.subscribe<WorkspaceActive | null>('workspace:active', (value) => {
      if (pinned || !value || isDetached(value.workspaceId)) return;
      clearedByDetach.current = false;
      setFront(value.workspaceId, value.sessionId);
    });
    let heardDetached = false;
    const applyDetached = (ids: string[]) => {
      const next = Array.isArray(ids) ? ids : [];
      const changed = next.length !== detached.current.length || next.some((id, index) => id !== detached.current[index]);
      detached.current = next;
      if (pinned) return;
      if (changed) setDetachedIds(next);
      setDetachedReady(true);
      const current = activeId.current;
      if (!current || !next.includes(current)) return;
      clearedByDetach.current = true;
      setFront(undefined, undefined);
    };
    const offDetached = context.global.subscribe<string[]>('core:detached', (ids) => {
      heardDetached = true;
      applyDetached(ids);
    });
    let alive = true;
    // The window may mount after a machine is already connected: ask for what happened before it listened.
    void api.states().then((list) => setStates((states) => ({ ...Object.fromEntries(list.map((state) => [state.machineId, state])), ...states }))).catch((error: Error) => context.notify.error(error.message));
    void api.detached().then((ids) => { if (alive && !heardDetached) applyDetached(ids); }).catch((error: Error) => {
      if (!alive || heardDetached) return;
      context.notify.error(error.message);
      setDetachedReady(true);
    });
    void api.config().then(apply).catch((error: Error) => { setConfigFailed(true); context.notify.error(error.message); });
    return () => { alive = false; off(); offConfig(); offActive(); offDetached(); };
  }, [reload]);
  // The window says which workspace is in front; what runs in it is this plugin's business.
  const front = config?.workspaces.find((workspace) => workspace.id === active);
  const machine = front ? states[terminalMachineOf(front)] : undefined;
  const machineError = machine?.error;
  const machineConnected = machine?.status === 'connected';
  // The machine error is told as a card that clears itself after a few seconds, and kept in the plugin's log.
  // It is told on the way down only: a reconnect cycle that clears and sets the same text tells nothing new,
  // and the same text earns a card again only after the machine has connected in between.
  const toldError = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (machineConnected) { toldError.current = undefined; return; }
    if (!machineError || machineError === toldError.current) return;
    toldError.current = machineError;
    context.notify.error(machineError);
  }, [machineError, machineConnected]);
  // A key that shows this workspace leaves the keys on the page, and whichever field is in front takes them.
  useEffect(() => {
    const container = area.current;
    const page = container?.closest<HTMLElement>('[data-plugin]');
    if (!container || !page) return;
    const focus = () => {
      const prompt = container.querySelector<HTMLElement>('.codex-prompt input');
      if (prompt) { prompt.focus(); return; }
      const pane = [...container.querySelectorAll<HTMLElement>('.terminal-pane')]
        .find((item) => item.dataset.session === frontSessionId);
      pane?.querySelector<HTMLElement>('.xterm-helper-textarea')?.focus({ preventScroll: true });
    };
    page.addEventListener('wangcai:shown', focus);
    // A page a key showed is focused before the pane in it exists, so it is taken here as well.
    if (page === document.activeElement) focus();
    return () => page.removeEventListener('wangcai:shown', focus);
  }, [areaReady]);
  if (!config) return <div className="loading">{configFailed
    ? <button type="button" onClick={() => setReload((value) => value + 1)}>配置加载失败，点击重试</button>
    : '正在打开 旺财…'}</div>;
  if (!pinned && !detachedReady) return <div className="terminal-area" />;
  const sessionFor = (workspace: Workspace) => (states[terminalMachineOf(workspace)]?.sessions ?? []).find((session) => session.id === workspace.sessionId);
  const frontSession = front ? sessionFor(front) : undefined;
  const exited = Boolean(front && frontSession && frontSession.exit_code !== null);
  const reopen = () => {
    if (!front || reopening.current) return;
    reopening.current = true;
    void api.selectWorkspace(front.id).catch((error: Error) => context.notify.error(error.message)).finally(() => { reopening.current = false; });
  };
  // A detached workspace is drawn in its own window; the main window keeps no terminal mounted or connected for it.
  const listed = pinned
    ? config.workspaces.filter((workspace) => workspace.id === pinned)
    : config.workspaces.filter((workspace) => !detachedIds.includes(workspace.id));
  // The exited pane keeps the keys, so Enter is taken here before the terminal sees it; a focused button takes its own Enter.
  return <div className="terminal-area" ref={area} onKeyDownCapture={(event) => {
    if (!exited || event.key !== 'Enter' || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
    if ((event.target as HTMLElement).closest('button')) return;
    event.preventDefault();
    event.stopPropagation();
    reopen();
  }}>
    {listed.map((workspace) => {
      if (workspace.type === 'codex' && !workspace.cwd) {
        return workspace.id === active ? <CodexPrompt key={workspace.id} context={context} workspace={workspace} /> : null;
      }
      const terminalMachine = terminalMachineOf(workspace);
      const session = sessionFor(workspace);
      return session ? <TerminalPane
        key={`${workspace.id}:${session.id}`}
        context={context}
        session={session}
        active={workspace.id === active}
        connected={states[terminalMachine]?.status === 'connected'}
        generation={states[terminalMachine]?.generation ?? 0}
        profile={profile}
        machineId={terminalMachine}
      /> : null;
    })}
    {exited && <div className="terminal-exit">
      <span className="terminal-exit-label">终端已退出</span>
      <button onClick={reopen}>重新打开</button>
    </div>}
  </div>;
}

export function mount(container: HTMLElement, context: UiContext) {
  container.classList.add('wangcai-terminal-agent');
  api = {
    click: (sessionId, location) => context.ui.request('click', { sessionId, location }),
    config: () => context.ui.request('config'),
    states: () => context.ui.request('states'),
    report: (sessionId, status, source) => context.ui.request('report', { sessionId, status, source }),
    selectWorkspace: (id) => context.ui.request('workspace-select', { id }),
    address: (machineId) => context.ui.request('address', { machineId }),
    codexOpen: (id, cwd) => context.ui.request('codex-open', { id, cwd }),
    codexDirectories: (id, path) => context.ui.request('codex-directories', { id, path }),
    detached: () => window.wangcai.call('detached') as Promise<string[]>,
    resolve: (sessionId, paths) => context.ui.request('resolve', { sessionId, paths }),
    image: (sessionId, dataUrl) => context.ui.request('image', { sessionId, dataUrl }),
    onConfig: (callback) => context.ui.subscribe('config', callback),
    onState: (callback) => context.ui.subscribe('state', callback),
  };
  const profile: Settings = context.host.config;
  theme = profile.theme;
  const offTheme = context.global.subscribe<Theme>('theme', (next) => { theme = next; });
  container.style.fontFamily = profile.font.family;
  const root = createRoot(container);
  root.render(<App context={context} profile={profile} />);
  return () => { offTheme(); root.unmount(); };
}
