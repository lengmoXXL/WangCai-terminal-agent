import type { IBufferCellPosition, IBufferRange, IDecoration, ILink, IMarker, Terminal } from '@xterm/xterm';
import type { FileClick } from '@lengmoxxl/sdk';
import type { MachinePath } from '../shared';

type FileLocation = Pick<FileClick, 'path' | 'line' | 'column'>;
type Reading = FileLocation & { covered: number };

// The line suffix is one standard form: `:34`, or a range `:334-234` whose end is consumed but not
// kept — only the start line is recorded.
const fileTail = /:(?<line>\d+)(?:-\d+)?$/u;
// A scheme names a link of its own, unless a drive letter or a line of a file follows its colon.
const address = /^(?![A-Za-z]:[\\/])[a-z][\w+.-]*:(?!\d)/i;
// The punctuation a sentence, a list or a bracket prints after a path, in the alphabets output is printed in.
const trailingPunctuation = /[.,;:!?'")\]}>、。，；：！？）】」』》]+$/u;

// Any link with a scheme is content; the terminal does not know what a scheme means, it only hands the URI on.
const uriScheme = /^[a-z][a-z0-9+.-]*:\/\//i;

// What a printed text names, and the line of it a suffix points at.
function readTail(text: string): FileLocation {
  const tail = fileTail.exec(text);
  return { path: tail ? text.slice(0, -tail[0].length) : text, line: tail ? Number(tail.groups!.line) : undefined };
}

// A URI needs a scheme and something after `://`.
function validUri(text: string): boolean {
  return uriScheme.test(text) && text.slice(text.indexOf('://') + 3).length > 0;
}

/** The whole text when it is a scheme URI, as an OSC 8 target is. */
export function contentUri(text: string): string | undefined {
  return validUri(text) ? text : undefined;
}

/**
 * What the text points at, or nothing when it names no path. `covered` is how much of the text, counted from its
 * start, the path spans: the line suffix and the punctuation printed after it are not part of it. A `file://`
 * address is read as a path of its own, which leaves nothing to tell apart, so it is covered whole.
 */
export function fileLocation(text: string): Reading | undefined {
  if (address.test(text)) return;
  // `foo.ts,` names `foo.ts`: what a run of punctuation alone would leave is kept, so `..` stays a path.
  const { path, line } = readTail(text.replace(trailingPunctuation, '') || text);
  const unquoted = path.replace(/^["']|["']$/g, '');
  if (!unquoted) return;
  return { path: unquoted, line, covered: (/^["']/.test(path) ? 1 : 0) + unquoted.length };
}

/** How long a look stays answered, as VS Code keeps the links of a line as well. */
const cacheTtl = 10_000;
/** The longest path worth resolving. */
const maxPathLength = 1024;

interface LinkTargets {
  /** What each path is on the machine. */
  resolve(paths: string[]): Promise<Record<string, MachinePath>>;
  /** Open what was clicked: a path with its line suffix, or a scheme URI as it was written. */
  activate(path: string, line?: number, column?: number): void;
}

// The wavy line a provider link draws instead of xterm's solid underline: one small wave repeated across the cell.
const wave = (color = '#ffffff') =>
  `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='6' height='3'><path d='M0 2 Q1.5 0.5 3 2 T6 2' fill='none' stroke='${color}' stroke-width='1'/></svg>`)}")`;

// One decoration per run of visible characters a link's path spans, so the blank cells and the text printed
// around a path stay unmarked. Decorations anchor to buffer lines and follow scroll and resize on their own,
// whichever renderer draws the terminal.
function wavyUnderline(term: Terminal) {
  let marked: { marker: IMarker; decoration: IDecoration }[] = [];
  const clear = () => {
    for (const { marker, decoration } of marked) { decoration.dispose(); marker.dispose(); }
    marked = [];
  };
  let shown: string | undefined;
  const show = (parts: IBufferRange[] | undefined) => {
    // Hover re-fires on every link refresh; rebuilding the same ranges would dispose the decorations
    // before a frame renders them, so an unchanged answer is left alone.
    const key = parts ? JSON.stringify(parts) : undefined;
    if (key === shown) return;
    shown = key;
    clear();
    if (!parts || !term.element) return;
    const buffer = term.buffer.active;
    const cursorLine = buffer.baseY + buffer.cursorY;
    for (const part of parts) {
      const line = buffer.getLine(part.start.y - 1);
      if (!line) continue;
      const start = part.start.x - 1;
      const width = part.end.x - part.start.x + 1;
      const text = line.translateToString(false, start, start + width);
      const marker = term.registerMarker(part.start.y - 1 - cursorLine);
      const decoration = term.registerDecoration({ marker, x: start, width, height: 1 });
      if (decoration) {
        decoration.onRender(element => {
          // xterm hides every decoration while the alternate screen is up, where the Codex TUI and other full-screen programs draw.
          // The row is read from the buffer active as it renders, which is the one xterm places the element by.
          const row = marker.line - term.buffer.active.viewportY;
          if (row >= 0 && row < term.rows) element.style.display = 'block';
          element.classList.add('file-link-wavy');
          element.dataset.text = text;
          element.dataset.x = String(start);
          element.style.pointerEvents = 'none';
          element.style.backgroundImage = wave(term.options.theme?.foreground);
          element.style.backgroundRepeat = 'repeat-x';
          element.style.backgroundPosition = 'left bottom';
          element.style.backgroundSize = '6px 3px';
        });
        marked.push({ marker, decoration });
      } else {
        marker.dispose();
      }
    }
  };
  return { show, dispose: clear };
}

export function registerFileLinks(term: Terminal, targets: LinkTargets) {
  // An OSC 8 link hands over its target as text, which is read the same way a printed one is. It draws its own
  // pointer and underline on hover, which a provider's link only shows while Command is held.
  term.options.linkHandler = {
    allowNonHttpProtocols: true,
    // A link opens on the click that holds Command: without it the click stays a click in the shell.
    activate: (event, text) => {
      if (!event.metaKey) return;
      const content = contentUri(text);
      if (content) targets.activate(content);
      else {
        const location = fileLocation(text);
        if (location) targets.activate(location.path, location.line, location.column);
      }
    },
  };

  let command = false;
  let hovered: { link: ILink; parts: IBufferRange[] } | undefined;
  const wavy = wavyUnderline(term);
  const refresh = () => {
    if (hovered?.link.decorations) hovered.link.decorations.pointerCursor = command;
    wavy.show(command ? hovered?.parts : undefined);
  };
  const setCommand = (held: boolean) => {
    command = held;
    refresh();
  };

  // What the machine answered about a path, and what a hovered row was answered with, kept for as long as a
  // look may be trusted.
  const probed = new Map<string, MachinePath | undefined>();
  const probing = new Map<string, Promise<void>>();
  const answered = new Map<number, { rows: string[]; candidates: Candidate[] }>();
  let answeredUntil = 0;

  const expire = () => {
    if (Date.now() <= answeredUntil) return;
    probed.clear();
    answered.clear();
    answeredUntil = Date.now() + cacheTtl;
  };

  const probe = async (paths: string[]) => {
    expire();
    const wanted = [...new Set(paths)];
    const missing = wanted.filter(path => !probed.has(path) && !probing.has(path));
    if (missing.length) {
      const batch = targets.resolve(missing)
        .then(found => { for (const path of missing) probed.set(path, found[path]); })
        .catch(() => {
          // A machine that cannot answer leaves these paths unresolved until the cache expires.
          for (const path of missing) probed.set(path, undefined);
        })
        .finally(() => { for (const path of missing) probing.delete(path); });
      for (const path of missing) probing.set(path, batch);
    }
    await Promise.all(wanted.map(path => probing.get(path)));
    return Object.fromEntries(wanted.map(path => [path, probed.get(path)]));
  };

  // A hover reads its own row and the rows below it. A row below may carry the rest of what a printer cut in two: a run
  // is joined onto the text so far, as it is printed, for as long as some file or directory starts with the path that
  // text names once the punctuation and the line number are taken off. The deepest chain that ends in a path the machine
  // holds is the link, and a chain only ever starts on the hovered row, so a link shows where it starts and nowhere
  // else.
  const search = async (y: number, row: Row) => {
    const rows = new Map<number, Row | undefined>([[y - 1, row]]);
    const rowAt = (at: number) => {
      if (!rows.has(at)) rows.set(at, readRow(term, at));
      return rows.get(at);
    };

    const readFragments = (fragments: Row['fragments'], prefix = '') => fragments.flatMap(fragment => {
      const read = fileLocation(prefix + fragment.text);
      return read !== undefined && read.path.length <= maxPathLength ? [{ fragment, location: read }] : [];
    });

    const deepen = async (parts: Part[], at: number, location: Reading, found: MachinePath): Promise<Chain | undefined> => {
      // What the rows read so far say together, as they are printed.
      const text = parts.map(part => part.text).join('');
      const best = found.exists ? { parts, found, text, location } : undefined;
      const next = rowAt(at + 1);
      if (!next) return best;
      const kids = readFragments(next.fragments, text);
      if (!kids.length) return best;
      const answers = await probe(kids.map(kid => kid.location.path));
      let deepest = best;
      for (const kid of kids) {
        const kidFound = answers[kid.location.path];
        if (!kidFound) continue;
        const deeper = await deepen([...parts, { row: at + 1, start: kid.fragment.start, text: kid.fragment.text }], at + 1, kid.location, kidFound);
        if (deeper && (!deepest || deeper.parts.length > deepest.parts.length)) deepest = deeper;
      }
      return deepest;
    };

    const roots = readFragments(row.fragments);
    const answers = await probe(roots.map(root => root.location.path));
    const candidates: Candidate[] = [];
    for (const root of roots) {
      const found = answers[root.location.path];
      if (!found) continue;
      const chain = await deepen([{ row: y - 1, start: root.fragment.start, text: root.fragment.text }], y - 1, root.location, found);
      if (!chain) continue;
      candidates.push({ parts: chain.parts, text: chain.text, abs: chain.found.path, location: chain.location });
    }
    const texts = [...rows.keys()].sort((a, b) => a - b).filter(at => rows.get(at)).map(at => rows.get(at)!.text);
    return { rows: texts, candidates };
  };

  const sameRows = (texts: string[], y: number) =>
    texts.every((text, at) => readRow(term, y - 1 + at)?.text === text);

  const emit = (candidates: Candidate[], callback: (links: ILink[]) => void) => {
    callback(candidates.map(candidate => {
      // The link covers the whole text, so a pointer anywhere on it opens the path; the wavy line stops where the
      // path does, before the line number and the punctuation printed after it.
      const location = candidate.location;
      let offset = 0;
      const parts = candidate.parts.map(part => {
        const position = cellWalker(term, part.row);
        const start = position(part.start);
        // The path spans the first `covered` characters of the text, of which the row's part holds its own share.
        const here = Math.min(location.covered - offset, part.text.length);
        offset += part.text.length;
        return {
          mark: here > 0 ? { start, end: position(part.start + here - 1, true) } : undefined,
          range: { start, end: position(part.start + part.text.length - 1, true) },
        };
      });
      const link: ILink = {
        range: { start: parts[0].range.start, end: parts[parts.length - 1].range.end },
        text: candidate.text,
        decorations: { underline: Boolean(candidate.uri), pointerCursor: command },
        hover: () => { hovered = { link, parts: parts.flatMap(part => part.mark ? [part.mark] : []) }; refresh(); },
        leave: () => { if (hovered?.link === link) { hovered = undefined; refresh(); } },
        // A content URI is handed over whole; a path carries the line the suffix printed after it names.
        activate: (event: MouseEvent) => {
          if (!event.metaKey) return;
          if (candidate.uri) targets.activate(candidate.uri);
          else targets.activate(candidate.abs, location.line, location.column);
        },
      };
      return link;
    }));
  };

  const provider = term.registerLinkProvider({
    provideLinks(y, callback) {
      expire();
      const row = readRow(term, y - 1);
      if (!row?.fragments.length) { callback([]); return; }
      const schemes = schemeCandidates(term, y - 1);
      const remembered = answered.get(y);
      // A cached answer is handed back synchronously: an async gap on every mousemove makes xterm
      // drop and re-hover the link, which flickers the wavy line away before it renders.
      if (remembered && sameRows(remembered.rows, y)) { emit([...schemes, ...remembered.candidates], callback); return; }
      void search(y, row).then(({ rows, candidates }) => {
        answered.set(y, { rows, candidates });
        // Read the rows again in case xterm reflowed them while the look was out.
        const now = schemeCandidates(term, y - 1);
        if (sameRows(rows, y)) emit([...now, ...candidates], callback);
        else callback([]);
      }).catch((error: unknown) => {
        // A failed lookup leaves this row without links; the next hover asks again.
        console.warn('File link search:', error);
        callback([]);
      });
    },
  });
  return {
    setCommand,
    dispose: () => { provider.dispose(); wavy.dispose(); },
  };
}

type Row = { text: string; fragments: { text: string; start: number }[] };
type Part = { row: number; start: number; text: string };
type Chain = { parts: Part[]; found: MachinePath; text: string; location: Reading };
type Candidate = { parts: Part[]; text: string; abs: string; location: Reading; uri?: string };

// Scheme links printed as text. Any scheme is recognised; what it means is decided by the plugins that listen for
// the click. A link soft-wrapped by the terminal is read across its rows.
function schemeCandidates(term: Terminal, rowIndex: number): Candidate[] {
  const group = wrappedGroup(term, rowIndex);
  const text = group.rows.map((item) => item.text).join('');
  if (!text.includes('://')) return [];
  const found: { start: number; end: number; raw: string; uri: string; covered: number }[] = [];
  const plain = /[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/gi;
  for (const match of text.matchAll(plain)) {
    const start = match.index!;
    const raw = match[0];
    const trimmed = raw.replace(trailingPunctuation, '') || raw;
    if (!contentUri(trimmed)) continue;
    found.push({ start, end: start + raw.length, raw, uri: trimmed, covered: trimmed.length });
  }
  return found.sort((a, b) => a.start - b.start).flatMap((item) => {
    const parts: Part[] = [];
    for (const row of group.rows) {
      const start = Math.max(item.start, row.offset);
      const end = Math.min(item.end, row.offset + row.text.length);
      if (end <= start) continue;
      parts.push({ row: row.index, start: start - row.offset, text: row.text.slice(start - row.offset, end - row.offset) });
    }
    if (!parts.length || !parts.some((part) => part.row === rowIndex)) return [];
    return [{
      parts,
      text: item.raw,
      abs: item.uri,
      location: { path: item.uri, covered: item.covered },
      uri: item.uri,
    }];
  });
}

// The buffer rows a terminal soft wrap joined into one printed line, with each row's offset in the joined text.
function wrappedGroup(term: Terminal, rowIndex: number) {
  const buffer = term.buffer.active;
  let first = rowIndex;
  while (first > 0 && buffer.getLine(first)?.isWrapped) first -= 1;
  let last = rowIndex;
  while (buffer.getLine(last + 1)?.isWrapped) last += 1;
  const rows: { index: number; text: string; offset: number }[] = [];
  let offset = 0;
  for (let at = first; at <= last; at += 1) {
    const text = buffer.getLine(at)?.translateToString(true) ?? '';
    rows.push({ index: at, text, offset });
    offset += text.length;
  }
  return { rows };
}

// One row of output, cut into the runs of visible characters it holds, as the text of each run and where it
// starts in the row.
function readRow(term: Terminal, at: number): Row | undefined {
  const line = term.buffer.active.getLine(at);
  if (!line) return undefined;
  const text = line.translateToString(true);
  const fragments = [...text.matchAll(/\S+/gu)].map(match => ({ text: match[0], start: match.index! }));
  return { text, fragments };
}

// Turns a string offset of one row into a buffer position. The cells are walked once, forwards, as the
// offsets handed to one walker only ever grow.
function cellWalker(term: Terminal, row: number) {
  const buffer = term.buffer.active;
  const cell = buffer.getNullCell();
  const line = buffer.getLine(row)!;
  let x = 0;
  let read = 0;
  return (offset: number, end = false): IBufferCellPosition => {
    for (; x < line.length; x++) {
      line.getCell(x, cell);
      const width = Math.max(1, cell.getWidth());
      // Cursor positioning can leave empty cells, which xterm reads as spaces.
      const chars = cell.getChars().length || 1;
      if (read + chars > offset) return { x: x + (end ? width : 1), y: row + 1 };
      read += chars;
      x += width - 1;
    }
    return { x: line.length, y: row + 1 };
  };
}
