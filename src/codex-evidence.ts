import { posix } from 'node:path'

// B06 read evidence: which lines of the reviewed files the commands of a review are known to
// have shown, each line whole.
//
// Output text alone cannot tell this. The same text can be a line of another file, a directory
// listing, a row that only looks numbered, or the start of a longer line cut off. So a command
// counts only if Bridge understands it: it names files of the private copy, and what its tools
// print from them can be worked out here, line by line, from the staged bytes. The output must
// then be exactly that. A file line counts as shown when its own output line matched in full,
// ended by a newline or by the end of the output. Anything Bridge cannot work out (a tool or
// option it does not model, shell expansion, a redirect, a change of directory) shows nothing.
//
// Understood: `cat [-n]`, `nl [-ba|-bt]`, `sed -n 'A,Bp'`, `head`/`tail` by lines, `echo`; pipes
// of these up to MAX_STAGES, sequences with `;`, `&&` or newlines; program names bare or under a
// system bin directory; and one `sh|bash|zsh|dash|ksh -c` wrapper level, as Codex reports
// commands (`/bin/zsh -lc '...'`). `grep -n`/`rg -n` on one file, and an operand that is not a
// file of the copy (an error line), count only in a command of that one program, with no pipe
// and no sequence: in a sequence, where one part ends and which ran cannot be told.
// A single command that exited 0 must print exactly that; one that failed (or has no exit code)
// keeps the whole lines it printed before its output departs from that. A sequence counts only
// with exit 0 and exactly that output.
// Lines are worked out on demand from the staged ones, never copied per operand or per stage.
// This catches answers without reading, not a client that forges output.

// A reviewed file as staged: its text and its lines (a final newline does not open a line).
export interface Source {
  readonly text: string
  readonly lines: readonly string[]
}

// One output line that a command prints: the text, other forms that common implementations
// print instead, whether a newline ends it, and the file line it shows, if any.
interface Line {
  readonly text: string
  readonly alts?: readonly string[]
  readonly newline: boolean
  readonly from?: readonly [string, number]
}
// An error line of a program about an operand that is not a file of the copy.
interface Failure {
  readonly kind: 'error'
  readonly prefixes: readonly string[]
  readonly operand: string
}
// `grep -n` lines of one file, `N:text`: which lines it selects is not worked out, but every
// line it prints is checked against the file.
interface Matches {
  readonly kind: 'matches'
  readonly path: string
}
// Output lines worked out on demand.
interface Lines {
  readonly kind: 'lines'
  readonly length: number
  at(i: number): Line
}
type Expected = Lines | Failure | Matches

export function sourceOf(content: string | readonly string[]): Source {
  if (typeof content !== 'string') return { text: content.map(line => line + '\n').join(''), lines: content }
  return { text: content, lines: linesOf(content) }
}

// Lines an editor would show: a trailing newline does not open a new line.
export function linesOf(text: string): readonly string[] {
  const lines = text.split('\n')
  // What follows the last newline is a line only if there is something.
  if (lines.at(-1) === '') lines.pop()
  return lines
}

export class Evidence {
  readonly #shown = new Map<string, Set<number>>()

  // roots: absolute paths of the private copy, under which absolute operands are resolved.
  constructor(commands: readonly { readonly command: string, readonly output: string, readonly exitCode: number | null }[],
    files: ReadonlyMap<string, Source>, roots: readonly string[] = []) {
    for (const { command, output, exitCode } of commands) {
      const expected = expect(command, files, roots, output.length)
      if (!expected || (!expected.single && exitCode !== 0)) continue
      for (const [path, i] of shownBy(output, expected.items, files, exitCode !== 0)) {
        let set = this.#shown.get(path)
        if (!set) this.#shown.set(path, set = new Set())
        set.add(i)
      }
    }
  }

  // Whether line i (from 0) of the file at path was shown whole.
  has(path: string, i: number): boolean {
    return this.#shown.get(path)?.has(i) ?? false
  }
}

// ---------- What a command prints ----------

type Token = { readonly word: string } | { readonly op: '|' | ';' }

// Splits a POSIX shell command line into words and the operators `|` and `;` (also for `&&`
// and newline). Undefined for anything that would expand, redirect, group, run in the
// background or branch on failure: then the words alone do not say what ran.
export function tokenize(script: string): Token[] | undefined {
  const tokens: Token[] = []
  let word = ''
  let started = false
  const end = () => {
    if (started) tokens.push({ word })
    word = ''
    started = false
  }
  // `$` starts an expansion unless nothing that could name one follows.
  const expands = (next: string | undefined) => next !== undefined && /[A-Za-z0-9_{(@*#?$!-]/.test(next)
  for (let i = 0; i < script.length; i++) {
    const c = script[i]!
    if (c === "'") {
      const close = script.indexOf("'", i + 1)
      if (close < 0) return undefined
      word += script.slice(i + 1, close)
      started = true
      i = close
    } else if (c === '"') {
      started = true
      for (i++; ; i++) {
        if (i >= script.length) return undefined
        const d = script[i]!
        if (d === '"') break
        if (d === '`' || (d === '$' && expands(script[i + 1]))) return undefined
        if (d === '\\' && i + 1 < script.length && '$`"\\\n'.includes(script[i + 1]!)) {
          i++
          if (script[i] !== '\n') word += script[i]
        } else word += d
      }
    } else if (c === '\\') {
      if (i + 1 >= script.length) return undefined
      i++
      if (script[i] !== '\n') {
        word += script[i]
        started = true
      }
    } else if (c === ' ' || c === '\t') end()
    else if (c === '\n' || c === ';') {
      if (script[i + 1] === ';') return undefined
      end()
      tokens.push({ op: ';' })
    } else if (c === '&') {
      if (script[i + 1] !== '&') return undefined
      i++
      end()
      tokens.push({ op: ';' })
    } else if (c === '|') {
      if (script[i + 1] === '|' || script[i + 1] === '&') return undefined
      end()
      tokens.push({ op: '|' })
    } else if (c === '$') {
      if (expands(script[i + 1])) return undefined
      word += c
      started = true
    } else if ('<>()`*?[]{}^'.includes(c)) return undefined
    else if (!started && '#~=!%'.includes(c)) return undefined
    else {
      word += c
      started = true
    }
  }
  end()
  return tokens
}

// A program by name, bare or in a system bin directory. Not a path into the copy or elsewhere.
function program(word: string | undefined): string | undefined {
  return word === undefined ? undefined : /^(?:\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?bin\/)?([a-z]+)$/.exec(word)?.[1]
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])

// The parts of a command run one after another, each a pipeline of argument lists.
function parts(command: string, depth = 0): string[][][] | undefined {
  const tokens = tokenize(command)
  if (!tokens) return undefined
  const first = tokens[0]
  if (first && 'word' in first && SHELLS.has(program(first.word) ?? '')) {
    // `zsh -lc SCRIPT`: options, one of them with c, then the script as the last word.
    if (depth > 0 || !tokens.every(token => 'word' in token) || tokens.length < 3) return undefined
    const words = tokens.map(token => (token as { word: string }).word)
    const flags = words.slice(1, -1)
    if (!flags.every(flag => flag === '--login' || /^-[lc]+$/.test(flag)) || flags.join('').split('c').length !== 2) return undefined
    return parts(words.at(-1)!, depth + 1)
  }
  const result: string[][][] = []
  let pipeline: string[][] = []
  let args: string[] = []
  for (const token of [...tokens, { op: ';' } as const]) {
    if ('word' in token) {
      args.push(token.word)
      continue
    }
    if (token.op === '|') {
      if (!args.length) return undefined
      pipeline.push(args)
      args = []
      continue
    }
    if (args.length) pipeline.push(args)
    else if (pipeline.length) return undefined
    if (pipeline.length) result.push(pipeline)
    pipeline = []
    args = []
  }
  return result.length ? result : undefined
}

// Pipes longer than this are not worked out.
const MAX_STAGES = 8

// `nl -bt` numbers are counted line by line; past this many lines the command is not worked out.
const MAX_COUNTED = 2_000_000

// What the command prints, or undefined if Bridge cannot tell; single when it is one pipeline.
// budget is the length of the output: a line built longer than that cannot be in it.
function expect(command: string, files: ReadonlyMap<string, Source>, roots: readonly string[], budget: number): { items: Expected[], single: boolean } | undefined {
  const all = parts(command)
  if (!all) return undefined
  const items: Expected[] = []
  for (const pipeline of all) {
    const part = evaluate(pipeline, files, roots, budget)
    if (!part) return undefined
    // grep lines and error lines have no length known in advance: in a sequence they could be
    // credited with what another part printed, or stand for a part that never ran.
    if (all.length > 1 && part.some(item => item.kind !== 'lines')) return undefined
    for (const item of part) items.push(item)
  }
  return { items, single: all.length === 1 }
}

// A tool of the table, not a property every object has.
function toolOf(name: string | undefined) {
  return name !== undefined && Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined
}

const EMPTY: Lines = { kind: 'lines', length: 0, at: () => { throw new RangeError('no line') } }

const one = (line: Line): Lines => ({ kind: 'lines', length: 1, at: () => line })

// Lines from..to (end excluded) of others, by reference.
function slice(lines: Lines, from: number, to: number): Lines {
  from = Math.max(0, from)
  to = Math.min(lines.length, to)
  if (from >= to) return EMPTY
  if (from === 0 && to === lines.length) return lines
  return { kind: 'lines', length: to - from, at: i => lines.at(from + i) }
}

// Several sequences of lines, one after another.
function join(pieces: readonly Lines[]): Lines {
  const used = pieces.filter(piece => piece.length)
  if (used.length <= 1) return used[0] ?? EMPTY
  const starts: number[] = []
  let length = 0
  for (const piece of used) {
    starts.push(length)
    length += piece.length
  }
  return {
    kind: 'lines', length,
    at(i) {
      let lo = 0
      let hi = used.length - 1
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if (starts[mid]! <= i) lo = mid
        else hi = mid - 1
      }
      return used[lo]!.at(i - starts[lo]!)
    },
  }
}

// A file of the copy named by an operand, relative to the copy or absolute inside it.
function resolveOperand(word: string, files: ReadonlyMap<string, Source>, roots: readonly string[]): string | undefined {
  let relative = word
  if (word.startsWith('/')) {
    const root = roots.find(root => word.startsWith(root + '/'))
    if (!root) return undefined
    relative = word.slice(root.length + 1)
  }
  const path = posix.normalize(relative)
  if (path === '..' || path.startsWith('../') || path.startsWith('/')) return undefined
  return files.has(path) ? path : undefined
}

// The lines of a file as a tool reads them.
function read(path: string, source: Source): Lines {
  const last = source.lines.length - 1
  const ends = source.text.endsWith('\n')
  return { kind: 'lines', length: source.lines.length, at: i => ({ text: source.lines[i]!, newline: i < last || ends, from: [path, i] }) }
}

// Files read one after another, as cat prints them: a last line without a newline runs into
// the next file's first line, and that line shows neither. Undefined once such a line would
// be longer than budget: it could not be in the output, and is not built.
function concat(streams: readonly Lines[], budget: number): Lines | undefined {
  if (streams.length === 1) return streams[0]!
  const pieces: Lines[] = []
  let carry: Line | undefined
  for (const stream of streams) {
    if (!stream.length) continue
    let start = 0
    if (carry) {
      const first = stream.at(0)
      if (carry.text.length + first.text.length > budget) return undefined
      const merged: Line = { text: carry.text + first.text, newline: first.newline }
      carry = undefined
      start = 1
      if (stream.length === 1 && !merged.newline) {
        carry = merged
        continue
      }
      pieces.push(one(merged))
      if (stream.length === 1) continue
    }
    const last = stream.at(stream.length - 1)
    if (last.newline) pieces.push(slice(stream, start, stream.length))
    else {
      pieces.push(slice(stream, start, stream.length - 1))
      carry = last
    }
  }
  if (carry) pieces.push(one(carry))
  return join(pieces)
}

// How a tool changes the lines it reads, and how many file operands it takes.
interface Tool {
  readonly transform: (lines: Lines) => Lines | undefined
  readonly operands: readonly string[]
  readonly most: number
}

function evaluate(pipeline: readonly string[][], files: ReadonlyMap<string, Source>, roots: readonly string[], budget: number): Expected[] | undefined {
  const [first, ...rest] = pipeline
  const name = program(first![0])
  const args = first!.slice(1)
  if (name === 'echo') {
    if (rest.length || args.some(arg => arg.startsWith('-'))) return undefined
    return [one({ text: args.join(' '), newline: true })]
  }
  if (name === 'grep' || name === 'egrep' || name === 'fgrep' || name === 'rg') {
    return rest.length ? undefined : grep(name, first![0]!, args, files, roots)
  }
  if (pipeline.length > MAX_STAGES) return undefined
  const tool = toolOf(name)?.(args)
  if (!tool || !tool.operands.length || tool.operands.length > tool.most) return undefined
  // Each operand is a file of the copy, or an error line about it (missing, a directory, outside).
  const read_ = tool.operands.map((operand): Lines | Failure => {
    const path = resolveOperand(operand, files, roots)
    return path === undefined ? { kind: 'error', prefixes: [name + ': ', first![0] + ': '], operand } : read(path, files.get(path)!)
  })
  if (read_.some(item => item.kind === 'error')) {
    // An error goes to stderr, apart from what flows down a pipe: only a plain cat writes both
    // in the order of its operands.
    if (rest.length || (tool.operands.length > 1 && name !== 'cat')) return undefined
    return read_
  }
  const joined = concat(read_ as Lines[], budget)
  let lines = joined && tool.transform(joined)
  for (const stage of rest) {
    const next = toolOf(program(stage[0]))?.(stage.slice(1))
    if (!lines || !next || next.operands.length) return undefined
    lines = next.transform(lines)
  }
  return lines && [lines]
}

// Options and operands, with `--` ending the options. A lone `-` (standard input) is refused.
function split(args: readonly string[], option: (arg: string, next: () => string | undefined) => boolean): string[] | undefined {
  const operands: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--') {
      for (const rest of args.slice(i + 1)) operands.push(rest)
      break
    }
    if (arg === '-') return undefined
    if (arg.startsWith('-')) {
      if (!option(arg, () => args[++i])) return undefined
      continue
    }
    operands.push(arg)
  }
  return operands.includes('-') ? undefined : operands
}

const count = (text: string | undefined) => text !== undefined && /^\d+$/.test(text) ? Number(text) : undefined

// `nl` and `cat -n` print a line number right-aligned in six columns and a tab. `nl -bt`
// leaves blank lines unnumbered: six spaces and a tab (BSD) or seven spaces (GNU).
function numbered(all: boolean) {
  return (lines: Lines): Lines | undefined => {
    // With -bt a number counts the lines with text up to it, worked out and kept only as far as
    // asked, and not at all past MAX_COUNTED lines.
    if (!all && lines.length > MAX_COUNTED) return undefined
    const numbers: number[] = []
    const number = (i: number) => {
      if (all) return i + 1
      for (let at = numbers.length; at <= i; at++) numbers.push((at ? numbers[at - 1]! : 0) + (lines.at(at).text === '' ? 0 : 1))
      return numbers[i]!
    }
    return {
      kind: 'lines', length: lines.length,
      at(i) {
        const line = lines.at(i)
        if (!all && line.text === '') return { ...line, text: ' '.repeat(6) + '\t', alts: [' '.repeat(7)] }
        const { alts: _, ...rest } = line
        return { ...rest, text: String(number(i)).padStart(6) + '\t' + line.text }
      },
    }
  }
}

const TOOLS: Record<string, (args: readonly string[]) => Tool | undefined> = {
  cat(args) {
    let number = false
    const operands = split(args, arg => {
      if (arg !== '-n') return false
      number = true
      return true
    })
    if (!operands) return undefined
    // Implementations differ in numbering several files: one file only then.
    return { transform: number ? numbered(true) : lines => lines, operands, most: number ? 1 : Infinity }
  },
  nl(args) {
    let all = false
    const operands = split(args, (arg, next) => {
      const style = arg === '-b' ? next() : arg.startsWith('-b') ? arg.slice(2) : undefined
      if (style !== 'a' && style !== 't') return false
      all = style === 'a'
      return true
    })
    return operands && { transform: numbered(all), operands, most: 1 }
  },
  sed(args) {
    if (args[0] !== '-n' || args[1] === undefined) return undefined
    const match = /^(\d+|\$)(?:,(\d+|\$))?p$/.exec(args[1])
    const operands = split(args.slice(2), () => false)
    if (!match || !operands) return undefined
    const [, a, b] = match
    if (a === '0' || b === '0') return undefined
    return {
      operands, most: 1,
      transform(lines) {
        const at = (address: string) => address === '$' ? lines.length : Number(address)
        const from = at(a!)
        const to = b === undefined ? from : Math.max(from, at(b))
        return from < 1 ? EMPTY : slice(lines, from - 1, to)
      },
    }
  },
  head(args) {
    let n = 10
    const operands = split(args, (arg, next) => {
      const value = arg === '-n' ? count(next()) : arg.startsWith('-n') ? count(arg.slice(2)) : count(arg.slice(1))
      if (value === undefined) return false
      n = value
      return true
    })
    return operands && { transform: lines => slice(lines, 0, n), operands, most: 1 }
  },
  tail(args) {
    let keep = (lines: Lines) => slice(lines, lines.length - 10, lines.length)
    const operands = split(args, (arg, next) => {
      const text = arg === '-n' ? next() : arg.startsWith('-n') ? arg.slice(2) : arg.slice(1)
      const from = text?.startsWith('+') ? count(text.slice(1)) : undefined
      const last = count(text)
      if (from !== undefined) keep = lines => slice(lines, from - 1, lines.length)
      else if (last !== undefined) keep = lines => slice(lines, lines.length - last, lines.length)
      else return false
      return true
    })
    return operands && { transform: lines => keep(lines), operands, most: 1 }
  },
}

// `grep -n` and `rg -n` on one file, with options that change only which lines are printed.
function grep(name: string, word: string, args: readonly string[], files: ReadonlyMap<string, Source>, roots: readonly string[]): Expected[] | undefined {
  const flags = name === 'rg' ? /^-[nFiwxvsS]+$/ : /^-[nFEGiwxv]+$/
  const long = new Set(['--fixed-strings', '--ignore-case', '--word-regexp', '--line-regexp', '--invert-match'])
  let lineNumbers = false
  let pattern = false
  const operands = split(args, (arg, next) => {
    if (arg === '-e') {
      pattern = next() !== undefined
      return pattern
    }
    if (arg === '--line-number') return lineNumbers = true
    if (long.has(arg)) return true
    if (!flags.test(arg)) return false
    if (arg.includes('n')) lineNumbers = true
    return true
  })
  if (!operands) return undefined
  if (!pattern) operands.shift()
  if (!lineNumbers || operands.length !== 1) return undefined
  const path = resolveOperand(operands[0]!, files, roots)
  if (path === undefined) return [{ kind: 'error', prefixes: [name + ': ', word + ': '], operand: operands[0]! }]
  return [{ kind: 'matches', path }]
}

// ---------- Matching the output ----------

// File lines shown whole by an output that should be the expected one. With exact, the whole
// output must be that or nothing counts; otherwise what matched up to the first departure does.
function shownBy(output: string, expected: readonly Expected[], files: ReadonlyMap<string, Source>, partial: boolean): Array<readonly [string, number]> {
  const shown: Array<readonly [string, number]> = []
  let pos = 0
  let matched = true
  const lineAt = (at: number) => {
    const end = output.indexOf('\n', at)
    return { text: output.slice(at, end < 0 ? output.length : end), next: end < 0 ? output.length : end + 1 }
  }
  outer: for (const item of expected) {
    if (item.kind === 'error') {
      const { text, next } = lineAt(pos)
      if (pos >= output.length || !item.prefixes.some(prefix => text.startsWith(prefix)) || !text.includes(item.operand)) {
        matched = false
        break
      }
      pos = next
    } else if (item.kind === 'matches') {
      // grep lines stand alone (see expect), from the start of the output.
      if (pos !== 0) {
        matched = false
        break
      }
      const lines = files.get(item.path)!.lines
      let last = 0
      while (pos < output.length) {
        const { text, next } = lineAt(pos)
        const match = /^([1-9]\d*):/.exec(text)
        const n = match ? Number(match[1]) : 0
        if (!match || n <= last || n > lines.length || text.slice(match[0].length) !== lines[n - 1]) {
          matched = false
          break outer
        }
        shown.push([item.path, n - 1])
        last = n
        pos = next
      }
    } else {
      for (let i = 0; i < item.length; i++) {
        // Every line prints something: past the end of the output, the output departs.
        if (pos >= output.length) {
          matched = false
          break outer
        }
        const line = item.at(i)
        // A line ends with its newline. The last line of a file may have none: the tool may add
        // one, or end there, or run into what it prints next.
        const text = [line.text, ...(line.alts ?? [])].find(text =>
          output.startsWith(text, pos) && (!line.newline || output[pos + text.length] === '\n'))
        if (text === undefined) {
          matched = false
          break outer
        }
        const after = pos + text.length
        // Shown as a line of its own: from the start of an output line to its end.
        const whole = (pos === 0 || output[pos - 1] === '\n') && (output[after] === '\n' || after === output.length)
        pos = output[after] === '\n' ? after + 1 : after
        if (whole && line.from) shown.push(line.from)
      }
    }
  }
  if (matched && pos >= output.length) return shown
  return partial ? shown : []
}
