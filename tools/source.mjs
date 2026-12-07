// Source text read without a compiler: what in it is code, and which bracket closes which. It reads the TypeScript the
// suites are written in. JSX is not read, and a `/` is taken for the start of a regular expression by what stands
// before it, which is a guess a compiler would not need.

const QUOTE = new Set(["'", '"'])
const OPENS = new Set(['(', '[', '{'])
const CLOSES = new Set([')', ']', '}'])
// What a regular expression can follow: nothing, an operator or an opening bracket, or one of these words
const BEFORE_REGEX =
  /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\b(?:return|typeof|case|in|of|void|delete|throw|new|else|do|yield|await))$/

/** Where the quoted string that opens at `at` ends: past its closing quote, or at the end of a line it is open on. */
function quotedEnd(text, at) {
  let i = at + 1
  while (i < text.length && text[i] !== text[at] && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1
  return Math.min(text[i] === text[at] ? i + 1 : i, text.length)
}

/** Where the `${` expression whose brace is at `at` ends, past its closing brace. */
function expressionEnd(text, at) {
  let depth = 0
  let i = at
  while (i < text.length) {
    const end = quietEnd(text, i)
    if (end !== undefined) {
      i = end
      continue
    }
    if (text[i] === '{') depth += 1
    else if (text[i] === '}' && --depth === 0) return i + 1
    i += 1
  }
  return text.length
}

/** Where the template that opens at `at` ends, past its closing backtick, whatever its expressions hold. */
function templateEnd(text, at) {
  let i = at + 1
  while (i < text.length) {
    if (text[i] === '\\') i += 2
    else if (text[i] === '`') return i + 1
    else if (text[i] === '$' && text[i + 1] === '{') i = expressionEnd(text, i + 1)
    else i += 1
  }
  return text.length
}

/** Where the string, template or comment that starts at `at` ends, or undefined where none starts. */
function quietEnd(text, at) {
  if (QUOTE.has(text[at])) return quotedEnd(text, at)
  if (text[at] === '`') return templateEnd(text, at)
  if (text.startsWith('//', at)) {
    const end = text.indexOf('\n', at)
    return end === -1 ? text.length : end
  }
  if (text.startsWith('/*', at)) {
    const end = text.indexOf('*/', at + 2)
    return end === -1 ? text.length : end + 2
  }
  return undefined
}

/** Where the regular expression that opens at `at` ends, past its closing slash, or undefined where its line ends. */
function regexEnd(text, at) {
  let inClass = false
  let i = at + 1
  while (i < text.length && text[i] !== '\n') {
    if (text[i] === '\\') i += 1
    else if (text[i] === '[') inClass = true
    else if (text[i] === ']') inClass = false
    else if (text[i] === '/' && !inClass) return i + 1
    i += 1
  }
  return undefined
}

/**
 * `text` with everything that is not code made blank: the inside of each string, template and regular expression, and
 * the whole of each comment. Every character keeps its place and every line its end, so an offset into what is
 * returned is an offset into `text`. With `only: 'comments'`, comments alone are made blank.
 */
export function codeOf(text, { only } = {}) {
  const out = text.split('')
  const blank = (from, to) => {
    for (let i = from; i < to; i += 1) if (out[i] !== '\n') out[i] = ' '
  }
  // The few characters of code that end just before `at`, with the space between left off
  const before = (at) => {
    let last = at - 1
    while (last >= 0 && /\s/.test(out[last])) last -= 1
    return out.slice(Math.max(0, last - 9), last + 1).join('')
  }
  let i = 0
  while (i < text.length) {
    const comment = text.startsWith('//', i) || text.startsWith('/*', i)
    const end = quietEnd(text, i)
    if (end !== undefined) {
      if (comment) blank(i, end)
      else if (only !== 'comments') blank(i + 1, end - 1)
      i = end
      continue
    }
    if (text[i] === '/' && BEFORE_REGEX.test(before(i))) {
      const closed = regexEnd(text, i)
      if (closed !== undefined) {
        if (only !== 'comments') blank(i + 1, closed - 1)
        i = closed
        continue
      }
    }
    i += 1
  }
  return out.join('')
}

/**
 * How many brackets are open at each offset of `code`, which is what `codeOf` gives. A bracket is at the depth of what
 * holds it, so an opening bracket and the one that closes it are at one depth.
 */
export function depthsOf(code) {
  const depths = new Int32Array(code.length)
  let depth = 0
  for (let i = 0; i < code.length; i += 1) {
    if (CLOSES.has(code[i])) depth -= 1
    depths[i] = depth
    if (OPENS.has(code[i])) depth += 1
  }
  return depths
}

/** Where the bracket that opens at `open` is closed, or -1 where it is not. */
export function closeOf(code, depths, open) {
  for (let i = open + 1; i < code.length; i += 1) {
    if (depths[i] === depths[open] && CLOSES.has(code[i])) return i
    if (depths[i] < depths[open]) return -1
  }
  return -1
}

/** The first offset at or after `from` that is not space. */
export function afterSpace(code, from) {
  let i = from
  while (i < code.length && /\s/.test(code[i])) i += 1
  return i
}
