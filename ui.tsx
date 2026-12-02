import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { Terminal } from '@xterm/xterm';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import type { Theme } from '@lengmoxxl/sdk';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import { trackCommand } from './command';
import { registerFileLinks } from './file-links/links';
import { resetTerminal } from './reset';
import { maxImageBytes, terminalMachineOf } from './shared';
import type { Config, MachineState, Session, Settings, WangcaiAPI, Workspace } from './shared';
import '@xterm/xterm/css/xterm.css';
import './style.css';

let api: WangcaiAPI;
// The session in front, kept as the config arrives: a key that shows this page can come before React has drawn it.
let frontSessionId: string | undefined;
// Kept out of the pane's props: a theme in them would build the terminal again on a switch, and a terminal built again
// loses the scrollback and the program's own drawing.
let theme: Theme;
const xtermTheme = (given: Theme) => ({ ...given, overviewRulerBorder: given.background, selectionBackground: given.selection });

const OUTPUT_REPORT = 250;

const concat = (chunks: Uint8Array[]) => {
  const joined = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) { joined.set(chunk, at); at += chunk.length; }
  return joined;
};

// An error is a notification, not a permanent state: it clears itself a few seconds after it appears.
function useError() {
  const [error, setError] = useState('');
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => setError(''), 5000);
    return () => clearTimeout(timer);
  }, [error]);
  return [error, setError] as const;
}

function TerminalPane({ context, session, active, connected, generation, profile, machineId }: {
  context: UiContext; session: Session; active: boolean; connected: boolean; generation: number; profile: Settings; machineId: string;
}) {
  const element = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal>(null);
  const fit = useRef<() => void>(null);
  const [error, setError] = useError();

  useEffect(() => {
    const surface = element.current!;
    const term = new Terminal({
      fontSize: profile.font.size, lineHeight: profile.font.lineHeight,
      fontFamily: profile.font.family,
      // xterm takes its scrollbar width from the overview ruler, which also paints the ruler outline.
      overviewRuler: { width: 10 },
      scrollback: 10_000, cols: session.cols, rows: session.rows,
      theme: xtermTheme(theme),
    });
    const addon = new FitAddon();
    term.loadAddon(addon);
    // What a program in the terminal copies goes to the system clipboard: OSC 52.
    term.loadAddon(new ClipboardAddon());
    const openAddress = (uri: string) => { void context.host.open(uri).catch((error: Error) => setError(error.message)); };
    // What the terminal prints as a web address is a link the app opens in a browser, on the click that holds
    // Command: on its own the click stays a click in the terminal.
    term.loadAddon(new WebLinksAddon((event, uri) => { if (event.metaKey) openAddress(uri); }));
    term.open(surface);
    const links = registerFileLinks(term, {
      resolve: (paths) => api.resolve(session.id, paths),
      activate: (path, line, column) => { void api.click(session.id, { path, line, column }).catch((error: Error) => setError(error.message)); },
      openAddress,
    });
    // Command is what shows a link, and what the click on it opens with.
    const command = trackCommand(term.element!, links.setCommand);
    terminal.current = term;
    let alive = true;
    let replaying = false;
    const fitGrid = () => {
      if (!replaying && surface.offsetWidth && surface.offsetHeight) addon.fit();
    };
    fit.current = fitGrid;
    let ready = false;
    let pending: string[] = [];
    let socket: WebSocket | undefined;
    let attempt = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let lastReport = 0;
    let visible = surface.offsetWidth > 0;
    let frame = 0;
    let chunks: Uint8Array[] = [];
    const flush = () => {
      frame = 0;
      if (!alive) { chunks = []; return; }
      const joined = chunks.length === 1 ? chunks[0] : concat(chunks);
      chunks = [];
      term.write(joined);
    };
    // One write a frame, as the terminal VS Code draws: the agent hands over more frames than the screen needs.
    const feed = (data: Uint8Array) => {
      chunks.push(data);
      if (!frame) frame = requestAnimationFrame(flush);
    };
    setError('');
    const send = (op: string, params: Record<string, unknown> = {}) => {
      socket!.send(JSON.stringify({ op, session_id: session.id, ...params }));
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
    const sendSize = () => {
      if (!ready || replaying) return;
      send('resize', { rows: term.rows, cols: term.cols });
    };
    if (connected) {
      const reconnect = (error: Error) => {
        if (!alive || retry !== undefined) return;
        ready = false;
        setError(`${error.message}，正在重连…`);
        retry = setTimeout(() => void connect(), Math.min(1000 * 2 ** attempt++, 5000));
      };
      // The app hands out another port when it reconnects, so every attempt asks for the address again.
      const connect = async () => {
        retry = undefined;
        if (!alive) return;
        let url: string;
        try { url = await api.address(machineId); }
        catch (error) { reconnect(error as Error); return; }
        if (!alive) return;
        socket = new WebSocket(url);
        // Chromium hands binary frames over as blobs unless it is told otherwise.
        socket.binaryType = 'arraybuffer';
        socket.onopen = () => { attempt = 0; send('attach'); };
        const decoder = new TextDecoder();
        socket.onmessage = ({ data }) => {
          if (!alive) return;
          if (typeof data === 'string') {
            const reply = JSON.parse(data);
            if (reply.error) setError(reply.error);
            return;
          }
          // What the agent is doing is told by its output, so a hidden pane keeps reporting it too.
          const now = Date.now();
          if (now - lastReport >= OUTPUT_REPORT) {
            lastReport = now;
            void api.activity(session.id).catch(() => {});
          }
          const bytes = new Uint8Array(data);
          const length = new DataView(data).getUint32(0);
          const event = JSON.parse(decoder.decode(bytes.subarray(4, 4 + length))) as { event: string; rows: number; cols: number };
          const payload = bytes.subarray(4 + length);
          if (event.event === 'snapshot') {
            setError('');
            ready = true;
            replaying = true;
            chunks = [];
            resetTerminal(term);
            term.resize(event.cols, event.rows);
            term.write(payload, () => {
              if (!alive) return;
              replaying = false;
              if (visible) {
                fitGrid();
                sendSize();
              }
              const queued = pending;
              pending = [];
              for (const data of queued) sendInput(data);
            });
            return;
          }
          feed(payload);
        };
        socket.onclose = () => { if (alive) reconnect(new Error('终端连接已断开')); };
      };
      void connect();
    }
    const input = term.onData((data) => {
      // A pane is focused before its snapshot arrives; dropping the keys typed in between loses what a person types
      // right after opening or switching a workspace.
      if (!ready || replaying) { pending.push(data); return; }
      sendInput(data);
    });
    const resize = term.onResize(sendSize);
    let pasting = Promise.resolve();
    const paste = (event: ClipboardEvent) => {
      const image = [...(event.clipboardData?.items ?? [])].find((item) => item.kind === 'file' && item.type.startsWith('image/'))?.getAsFile();
      if (!image) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      pasting = pasting.then(async () => {
        if (!alive || !ready || replaying || socket?.readyState !== WebSocket.OPEN) return;
        if (image.size > maxImageBytes) throw new Error('Image exceeds 16 MiB');
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(image);
        });
        if (!alive) return;
        const path = await api.image(session.id, dataUrl);
        if (!alive || !ready || replaying || socket?.readyState !== WebSocket.OPEN) return;
        term.paste(/^[\w/.-]+$/.test(path) ? path : `'${path.replace(/'/g, "'\\''")}'`);
      }).catch((error: Error) => { if (alive) setError(error.message); });
    };
    term.attachCustomKeyEventHandler((event) => !(event.key.toLowerCase() === 'v' && (event.metaKey || event.ctrlKey) && !event.altKey));
    // Capture image pastes before xterm consumes the clipboard as plain text.
    surface.addEventListener('paste', paste, true);
    const observer = new ResizeObserver(fitGrid);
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
      visible = entries.at(-1)!.isIntersecting;
      if (!tryWebgl || webgl) return;
      cancelIdleCallback(webglTask);
      if (visible) webglTask = requestIdleCallback(loadWebgl);
    });
    shown.observe(surface);
    const offTheme = context.global.subscribe<Theme>('theme', (next) => { term.options.theme = xtermTheme(next); });
    return () => {
      alive = false;
      clearTimeout(retry);
      cancelAnimationFrame(frame);
      cancelIdleCallback(webglTask);
      surface.removeEventListener('paste', paste, true);
      input.dispose(); resize.dispose(); observer.disconnect(); shown.disconnect(); offTheme();
      command.dispose(); links.dispose(); socket?.close();
      disposeWithWebgl(() => term.dispose());
      terminal.current = null;
      fit.current = null;
    };
  }, [session.id, connected, generation, profile]);

  useEffect(() => {
    if (!active) return;
    // The keys are this pane's as soon as it is in front: a frame later they would fall into the pane that just left.
    terminal.current?.focus();
    requestAnimationFrame(() => fit.current?.());
  }, [active, connected, generation]);

  // A key that shows this workspace leaves the keys on the page, and the pane in front is what takes them. A press that
  // only leaves a field shows no page, so the keys stay where that press left them.
  useEffect(() => {
    const page = element.current?.closest<HTMLElement>('[data-plugin]');
    if (!page) return;
    const focus = () => { if (frontSessionId === session.id) terminal.current?.focus(); };
    page.addEventListener('wangcai:shown', focus);
    // A page a key showed is focused before the pane in it exists, so it is taken here as well.
    if (page === document.activeElement) focus();
    return () => page.removeEventListener('wangcai:shown', focus);
  }, []);

  return <div className={`terminal-pane ${active ? 'active' : ''}`}>
    <div className="terminal-surface" ref={element} />
    {error && <div className="terminal-message error">{error}</div>}
  </div>;
}

// A codex workspace before its directory is answered: ask for the directory, completing from the machine's fs.
function CodexPrompt({ workspace }: { workspace: Workspace }) {
  const [value, setValue] = useState('~/');
  const [names, setNames] = useState<string[]>([]);
  const [error, setError] = useError();
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  const cut = value.lastIndexOf('/');
  const parent = value.slice(0, cut + 1);
  const prefix = value.slice(cut + 1);
  useEffect(() => {
    if (!parent) { setNames([]); return; }
    let alive = true;
    const timer = setTimeout(() => {
      api.codexDirectories(workspace.id, parent)
        .then((list) => { if (alive) setNames(list.filter((name) => name.startsWith(prefix))); })
        .catch(() => { if (alive) setNames([]); });
    }, 150);
    return () => { alive = false; clearTimeout(timer); };
  }, [parent, prefix]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy || !value.trim()) return;
    setBusy(true);
    setError('');
    api.codexOpen(workspace.id, value).catch((error: Error) => { setError(error.message); setBusy(false); });
  };
  const complete = () => {
    if (names.length === 0) return;
    if (names.length === 1) { setValue(`${parent}${names[0]}/`); return; }
    const common = names.reduce((left, right) => { let index = 0; while (index < left.length && index < right.length && left[index] === right[index]) index++; return left.slice(0, index); });
    if (common.length > prefix.length) setValue(`${parent}${common}`);
  };
  return <div className="codex-prompt">
    <form onSubmit={submit}>
      <div className="codex-prompt-title">{workspace.name}</div>
      <input ref={input} value={value} placeholder="工作目录，如 ~/project" spellCheck={false}
        onChange={(event) => setValue(event.target.value)} onKeyDown={(event) => { if (event.key === 'Tab') { event.preventDefault(); complete(); } }} disabled={busy} />
      {names.length > 0 && !busy && <ul className="codex-prompt-list">
        {names.map((name) => <li key={name}>
          <button type="button" onClick={() => { setValue(`${parent}${name}/`); input.current?.focus(); }}>{name}/</button>
        </li>)}
      </ul>}
      {error && <div className="codex-prompt-error">{error}</div>}
      <div className="codex-prompt-hint">{busy ? '正在连接…' : 'Enter 打开 · Tab 补全'}</div>
    </form>
  </div>;
}

function App({ context, profile }: { context: UiContext; profile: Settings }) {
  const [config, setConfig] = useState<Config>();
  const [states, setStates] = useState<Record<string, MachineState>>({});
  const [error, setError] = useError();
  const reopening = useRef(false);

  useEffect(() => {
    const off = api.onState((state) => setStates((states) => ({ ...states, [state.machineId]: state })));
    const apply = (next: Config) => {
      frontSessionId = next.workspaces.find((workspace) => workspace.id === next.active)?.sessionId;
      setConfig(next);
    };
    const offConfig = api.onConfig(apply);
    // The window may mount after a machine is already connected: ask for what happened before it listened.
    void api.states().then((list) => setStates((states) => ({ ...Object.fromEntries(list.map((state) => [state.machineId, state])), ...states }))).catch((error: Error) => setError(error.message));
    void api.config().then(apply).catch((error: Error) => setError(error.message));
    return () => { off(); offConfig(); };
  }, []);
  // The window says which workspace is in front; what runs in it is this plugin's business.
  const front = config?.workspaces.find((workspace) => workspace.id === config.active);
  const machineError = front ? states[terminalMachineOf(front)]?.error : undefined;
  // The machine error is copied into the transient error so it clears itself after a few seconds like the rest.
  useEffect(() => { if (machineError) setError(machineError); }, [machineError]);
  if (!config) return <div className="loading">{error || '正在打开 旺财…'}</div>;
  const sessionFor = (workspace: Workspace) => (states[terminalMachineOf(workspace)]?.sessions ?? []).find((session) => session.id === workspace.sessionId);
  const frontSession = front ? sessionFor(front) : undefined;
  const exited = Boolean(front && frontSession && frontSession.exit_code !== null);
  const reopen = () => {
    if (!front || reopening.current) return;
    reopening.current = true;
    void api.selectWorkspace(front.id).catch((error: Error) => setError(error.message)).finally(() => { reopening.current = false; });
  };
  // The exited pane keeps the keys, so Enter is taken here before the terminal sees it; a focused button takes its own Enter.
  return <div className="terminal-area" onKeyDownCapture={(event) => {
    if (!exited || event.key !== 'Enter' || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
    if ((event.target as HTMLElement).closest('button')) return;
    event.preventDefault();
    event.stopPropagation();
    reopen();
  }}>
    {error && <div className="error-banner"><span>{error}</span><button onClick={() => setError('')}>×</button></div>}
    {config.workspaces.map((workspace) => {
      if (workspace.type === 'codex' && !workspace.cwd) {
        return workspace.id === config.active ? <CodexPrompt key={workspace.id} workspace={workspace} /> : null;
      }
      const terminalMachine = terminalMachineOf(workspace);
      const session = sessionFor(workspace);
      return session ? <TerminalPane
        key={`${workspace.id}:${session.id}`}
        context={context}
        session={session}
        active={workspace.id === config.active}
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
    activity: (sessionId) => context.ui.request('activity', { sessionId }),
    selectWorkspace: (id) => context.ui.request('workspace-select', { id }),
    address: (machineId) => context.ui.request('address', { machineId }),
    codexOpen: (id, cwd) => context.ui.request('codex-open', { id, cwd }),
    codexDirectories: (id, path) => context.ui.request('codex-directories', { id, path }),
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
