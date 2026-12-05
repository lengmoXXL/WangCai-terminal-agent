import type { IBufferCellPosition, IBufferRange, IDecoration, ILink, IMarker, Terminal } from '@xterm/xterm';
import type { FileClick } from '@lengmoxxl/sdk';

type FileLocation = Pick<FileClick, 'path' | 'line' | 'column'>;

// The line and column shapes an editor, a compiler and a stack trace print, taken from VS Code's
// terminal link parsing (MIT, Copyright (c) Microsoft Corporation), see
// src/vs/workbench/contrib/terminalContrib/links/browser/terminalLinkParsing.ts. A quote stands in
// for a bracket, and every shape may end the line. The clauses number their groups, so the first
// one that matched holds the line and column.
function suffixClause() {
  let row = 0;
  let column = 0;
  let rowEnd = 0;
  let columnEnd = 0;
  const r = () => `(?<row${row++}>\\d+)`;
  const c = () => `(?<column${column++}>\\d+)`;
  const re = () => `(?<rowEnd${rowEnd++}>\\d+)`;
  const ce = () => `(?<columnEnd${columnEnd++}>\\d+)`;
  return [
    // a.ts:12, a.ts:12:3, a.ts:12-14.16, a.ts.12, a.ts#12, a.ts 12, "a.ts",12
    `(?::|#| |['"],|, )${r()}([:.]${c()}(?:-(?:${re()}\\.)?${ce()})?)?`,
    // "a.ts", line 12, column 3 / "a.ts" on line 12 / "a.ts" lines 12-14, characters 3-5
    `['"]?(?:,? |: ?| on )lines? ${r()}(?:-${re()})?(?:,? (?:col(?:umn)?|characters?) ${c()}(?:-${ce()})?)?`,
    // a.ts(12), a.ts(12,3), a.ts(12:3), a.ts: (12)
    `:? ?[[(]${r()}(?:(?:, ?|:)${c()})?[)\\]]`,
  ]
    .join('|')
    // VS Code allows a non-breaking space wherever the clauses above allow a space.
    .replace(/ /g, `[${'\u00A0'} ]`);
}

// A path character: a letter, a mark or a digit of any alphabet, and the punctuation a path
// holds. Nothing else, so a space, a bracket or a separator closes a part of the path, and the
// punctuation printed around one stays outside it. A candidate wider than the path is one the
// filesystem can only reject whole, so a path printed inside a sentence would lose its link.
const character = '[\\p{L}\\p{M}\\p{N}._~+@%$-]';
const separator = String.raw`[\\/]`;
const dotOrSeparator = String.raw`[.\\/]`;
const rest = `(?:${character}|${separator})*`;
const drive = String.raw`(?:file:\/\/\/?|[A-Za-z]:)?`;
const build = String.raw`[A-Z][A-Z\d_-]+|Makefile|Dockerfile|Justfile|Gemfile`;
// A path that a line and column follows: it holds a dot or a separator, or it is quoted.
const named = `(?:["'][^"']+["']|${drive}(?!-)(?:${character}*(?:${dotOrSeparator}${rest})|(?:${build})))`;
// A path on its own: it holds a separator, or it is a quoted name with a dot in it, or a name a
// build tool prints on its own.
const alone = `(?:${drive}(?!-)(?:${character}*${separator}+)+${character}+|${build}|"[^"]*${dotOrSeparator}[^"]*"|'[^']*${dotOrSeparator}[^']*')`;

const source = `(?<![\\w\\-./\\\\~:])(?<link>(?:(?<path>${named})(?:${suffixClause()})|(?<alone>${alone})))`;
// What a line of output is scanned for, and what a single piece of text is read as.
const scan = new RegExp(source, 'u');
const parse = new RegExp(`^${source}`, 'u');
// A name that looks like a file even though nothing around it marks it as one: it holds a dot, as
// `sample.ts` printed on its own does. Whether it exists decides if it becomes a link.
const word = new RegExp(String.raw`(?<![\w.\\/~:-])[\p{L}\p{N}._-]*\.[\p{L}\p{N}._-]+`, 'u');
const fragmentCharacter = `(?:${character}|${separator}|[:#])`;
const leadingFragment = new RegExp(`^${fragmentCharacter}+`, 'u');
const trailingFragment = new RegExp(`(?<!${fragmentCharacter})${fragmentCharacter}+$`, 'u');

/** What the text points at, or nothing when it is not a location. */
export function fileLocation(text: string): FileLocation | undefined {
  if (text.startsWith('file://')) {
    // A URL escapes the spaces a plain path cannot hold, so it is read as a path of its own.
    try {
      const pathname = decodeURIComponent(new URL(text).pathname);
      const suffix = /:(\d+)(?::(\d+))?$/.exec(pathname);
      return {
        path: suffix ? pathname.slice(0, -suffix[0].length) : pathname,
        line: suffix ? Number(suffix[1]) : undefined,
        column: suffix?.[2] ? Number(suffix[2]) : undefined,
      };
    } catch { return; }
  }
  const groups = parse.exec(text)?.groups;
  if (!groups) return;
  return {
    path: (groups.path ?? groups.alone).replace(/^["']|["']$/g, ''),
    line: firstGroup(groups, 'row'),
    column: firstGroup(groups, 'column'),
  };
}

function firstGroup(groups: Record<string, string | undefined>, kind: string) {
  // One clause matches at most, so at most one index of a kind is set; the indices a pattern never
  // declared are missing from the groups object, which is what ends the scan.
  for (let i = 0; `${kind}${i}` in groups; i++) {
    const value = groups[`${kind}${i}`];
    if (value) return Number(value);
  }
  return undefined;
}

/** The most paths one line may hand to the plugin, as VS Code limits them as well. */
const maxPaths = 10;
/** How long a line keeps the answer it was given, as VS Code keeps the links of a line as well. */
const cacheTtl = 10_000;
/** The longest path worth resolving. */
const maxPathLength = 1024;

interface LinkTargets {
  /** Which of these paths exist, and the absolute path each one resolves to. */
  resolve(paths: string[]): Promise<Record<string, string>>;
  /** Open what was clicked. */
  activate(path: string, line?: number, column?: number): void;
  /** Open a web address in a browser, printed as text or handed over as an OSC 8 link. */
  openAddress(uri: string): void;
}

// The wavy line a provider link draws instead of xterm's solid underline: one small wave repeated across the cell.
const wave = (color = '#ffffff') =>
  `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='6' height='3'><path d='M0 2 Q1.5 0.5 3 2 T6 2' fill='none' stroke='${color}' stroke-width='1'/></svg>`)}")`;

// One decoration per run of non-blank cells, so blank cells stay unmarked. Decorations anchor to buffer lines
// and follow scroll and resize on their own, whichever renderer draws the terminal.
function wavyUnderline(term: Terminal) {
  let marked: { marker: IMarker; decoration: IDecoration }[] = [];
  const clear = () => {
    for (const { marker, decoration } of marked) { decoration.dispose(); marker.dispose(); }
    marked = [];
  };
  const show = (range: IBufferRange | undefined) => {
    clear();
    if (!range || !term.element) return;
    const buffer = term.buffer.active;
    const cursorLine = buffer.baseY + buffer.cursorY;
    for (let y = range.start.y; y <= range.end.y; y++) {
      const line = buffer.getLine(y - 1);
      if (!line) continue;
      const from = y === range.start.y ? range.start.x - 1 : 0;
      const to = y === range.end.y ? range.end.x - 1 : term.cols - 1;
      let run = -1;
      for (let x = from; x <= to; x++) {
        const blank = !(line.getCell(x)?.getChars() ?? '').trim();
        if (!blank && run < 0) run = x;
        if (run < 0 || (!blank && x !== to)) continue;
        const start = run;
        const width = (blank ? x : x + 1) - start;
        const text = line.translateToString(false, start, start + width);
        const marker = term.registerMarker(y - 1 - cursorLine);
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
        run = -1;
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
      const location = fileLocation(text);
      if (location) targets.activate(location.path, location.line, location.column);
      else if (/^https?:/i.test(text)) targets.openAddress(text);
    },
  };

  let command = false;
  let hovered: ILink | undefined;
  const wavy = wavyUnderline(term);
  const refresh = () => {
    if (hovered?.decorations) hovered.decorations.pointerCursor = command;
    wavy.show(command ? hovered?.range : undefined);
  };
  const setCommand = (held: boolean) => {
    command = held;
    refresh();
  };

  // Cache each line's path lookups separately from its cell ranges, which can move on resize.
  const known = new Map<string, Record<string, string>>();
  const pending = new Map<string, Promise<Record<string, string>>>();
  let knownUntil = 0;

  const provider = term.registerLinkProvider({
    provideLinks(y, callback) {
      const line = readLine(term, y - 1);
      const found = candidates(term, y, line);
      const paths = [...new Set(found.map(candidate => candidate.path))]
        .filter(path => path.length <= maxPathLength)
        .slice(0, maxPaths);
      if (!paths.length) return callback([]);
      const key = JSON.stringify([line.text, ...paths]);
      if (Date.now() > knownUntil) {
        known.clear();
        knownUntil = Date.now() + cacheTtl;
      }
      const answer = (matches: Candidate[], resolved: Record<string, string>) => {
        const existing = matches.filter(candidate => Object.hasOwn(resolved, candidate.path));
        callback(existing
          .filter((candidate, at) => !existing.some((other, index) => index < at && holds(other.range, candidate.range)))
          .map(candidate => {
            const link: ILink = {
              range: candidate.range,
              text: candidate.text,
              decorations: { underline: false, pointerCursor: command },
              hover: () => { hovered = link; refresh(); },
              leave: () => { if (hovered === link) { hovered = undefined; refresh(); } },
              activate: (event: MouseEvent) => {
                if (event.metaKey) targets.activate(resolved[candidate.path], candidate.line, candidate.column);
              },
            };
            return link;
          }));
      };
      const remembered = known.get(key);
      if (remembered) return answer(found, remembered);
      let lookup = pending.get(key);
      if (!lookup) {
        lookup = targets.resolve(paths)
          .then(resolved => {
            known.set(key, resolved);
            return resolved;
          })
          .catch((): Record<string, string> => ({}))
          .finally(() => pending.delete(key));
        pending.set(key, lookup);
      }
      void lookup.then(resolved => {
        // Read positions again in case xterm reflowed the line during the lookup.
        const current = readLine(term, y - 1);
        answer(current.text === line.text ? candidates(term, y, current) : [], resolved);
      });
    },
  });
  return {
    setCommand,
    dispose: () => { provider.dispose(); wavy.dispose(); },
  };
}

type Candidate = FileLocation & { range: IBufferRange; text: string };
type OutputLine = { first: number; last: number; text: string };

// Read one output line, including any extra rows from xterm's own wrapping.
function readLine(term: Terminal, at: number): OutputLine {
  const buffer = term.buffer.active;
  let first = at;
  let head = buffer.getLine(first);
  while (first > 0 && head?.isWrapped) head = buffer.getLine(--first);
  let last = first;
  let text = head?.translateToString(true) ?? '';
  for (;;) {
    const next = buffer.getLine(last + 1);
    if (!next?.isWrapped) return { first, last, text };
    text += next.translateToString(true);
    last++;
  }
}

function lineFragments(term: Terminal, { first, last, text }: OutputLine) {
  const indent = /^(?:• | {2,})/.exec(text)?.[0] ?? '';
  const content = text.slice(indent.length).trimEnd();
  const leading = leadingFragment.exec(content)?.[0] ?? '';
  const trailing = trailingFragment.exec(content)?.[0] ?? '';
  return {
    first, last, indent, leading, trailing,
    wholeFragment: leading.length === content.length,
    trailingOffset: indent.length + content.length - trailing.length,
    atMargin: Boolean(term.buffer.active.getLine(last)?.translateToString(true, Math.max(0, term.cols - 2)).trim()),
  };
}

function wrappedCandidates(term: Terminal, y: number, line: OutputLine): Candidate[] {
  const current = lineFragments(term, line);
  type LineFragments = typeof current;
  // A hard newline and a hanging indent continue the line above; the first row may be a label with no indent.
  // A token can split at the right margin or after a slash or hyphen earlier in the row.
  const joins = (before: LineFragments, after: LineFragments) => before.trailing && after.leading && after.indent.startsWith('  ') &&
    (before.atMargin || /[/\\-]$/.test(before.trailing));
  const lines = [current];
  for (let after = current, length = current.leading.length; after.first > 0 && length <= maxPathLength;) {
    const before = lineFragments(term, readLine(term, after.first - 1));
    if (!joins(before, after)) break;
    lines.unshift(before);
    if (!before.wholeFragment) break;
    length += before.leading.length;
    after = before;
  }
  for (let before = current, length = current.trailing.length; length <= maxPathLength;) {
    const after = lineFragments(term, readLine(term, before.last + 1));
    if (!joins(before, after)) break;
    lines.push(after);
    if (!after.wholeFragment) break;
    length += after.leading.length;
    before = after;
  }

  const found: Candidate[] = [];
  for (let index = 0; index < lines.length - 1; index++) {
    const start = lines[index];
    if (start.first > current.first) break;
    let text = start.trailing;
    for (let next = index + 1; next < lines.length; next++) {
      const previous = lines[next - 1];
      if (previous !== start && !previous.wholeFragment) break;
      const end = lines[next];
      const prefixLength = text.length;
      text += end.leading;
      if (text.length > maxPathLength) break;
      if (end.last < current.first) continue;
      const path = parse.exec(text)?.[0] ?? '';
      const wordMatch = word.exec(text);
      const name = wordMatch?.index === 0 ? wordMatch[0] : '';
      const useName = name.length > path.length;
      const match = useName ? name : path;
      if (match.length <= prefixLength) continue;
      const range = {
        start: cellWalker(term, start)(start.trailingOffset),
        end: cellWalker(term, end)(end.indent.length + match.length - prefixLength - 1, true),
      };
      if (y < range.start.y || y > range.end.y) continue;
      const location = useName ? { path: name } : fileLocation(path);
      found.push({ range, text: match, ...(location ?? { path: match }) });
    }
  }
  return found.sort((a, b) => b.text.length - a.text.length);
}

// Turns the string offsets of a read line into buffer positions. The cells are walked once, forwards,
// as the offsets handed to one walker only ever grow.
function cellWalker(term: Terminal, { first, last }: Pick<OutputLine, 'first' | 'last'>) {
  const buffer = term.buffer.active;
  const cell = buffer.getNullCell();
  let row = first;
  let line = buffer.getLine(row)!;
  let rowStart = 0;
  let length = line.translateToString(true).length;
  let x = 0;
  let read = 0;
  return (offset: number, end = false): IBufferCellPosition => {
    while (row < last && rowStart + length <= offset) {
      rowStart += length;
      line = buffer.getLine(++row)!;
      length = line.translateToString(true).length;
      x = 0;
      read = 0;
    }
    const within = offset - rowStart;
    for (;;) {
      line.getCell(x, cell);
      const width = Math.max(1, cell.getWidth());
      // Cursor positioning can leave empty cells, which xterm reads as spaces.
      const chars = cell.getChars().length || 1;
      if (read + chars > within) return { x: x + (end ? width : 1), y: row + 1 };
      read += chars;
      x += width;
    }
  };
}

// Every match of a regex in a read line, as the text and the cells it covers. The link is the whole
// match, so its own index is where it sits in the line.
function scanLine(term: Terminal, line: OutputLine, regex: RegExp) {
  const position = cellWalker(term, line);
  const found: Pick<Candidate, 'range' | 'text'>[] = [];
  for (const match of line.text.matchAll(new RegExp(regex.source, `${regex.flags}g`))) {
    const text = match[0];
    const start = match.index!;
    found.push({ text, range: { start: position(start), end: position(start + text.length - 1, true) } });
  }
  return found;
}

// Every path the line holds, and every name in it that looks like a file. The plugin answers which
// of them exist, which is what keeps a word that happens to hold a dot from becoming a link. Two
// readings of one name can share cells and disagree in width — the build-name rule reads `INSTALL`
// inside `INSTALL.md` — so the wider reading is the one the line printed, and a path leads where two
// readings are equally wide. The paths come first, and their order is what breaks that tie.
function candidates(term: Terminal, y: number, line: OutputLine): Candidate[] {
  const found = [
    ...scanLine(term, line, scan).map(({ range, text }) => {
      const location = fileLocation(text);
      return { range, text, path: location?.path ?? text, line: location?.line, column: location?.column };
    }),
    ...scanLine(term, line, word).map(({ range, text }) => ({ range, text, path: text, line: undefined, column: undefined })),
  ];
  return [
    ...wrappedCandidates(term, y, line),
    ...found.filter((candidate, at) => !found.some((other, index) =>
      holds(other.range, candidate.range) && (!holds(candidate.range, other.range) || index < at))),
  ];
}

// Whether a point sits at or before another, so ranges can be compared cell by cell.
function upTo(point: IBufferCellPosition, end: IBufferCellPosition) {
  return point.y < end.y || (point.y === end.y && point.x <= end.x);
}

// Whether one range covers another whole, which is what makes it the wider reading of those cells.
function holds(outer: IBufferRange, inner: IBufferRange) {
  return upTo(outer.start, inner.start) && upTo(inner.end, outer.end);
}
