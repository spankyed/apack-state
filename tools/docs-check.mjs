// The documents held to two things a merge and an edit both break: a relative link names a file that is there, and
// no line of prose is longer than 120 columns. A table's row, a link's definition and the paper, which is kept as it
// was written, are not measured.
import * as fs from 'node:fs'
import * as path from 'node:path'

const WIDTH = 120
const LINK = /\]\(([^)\s]+)\)/g
const UNMEASURED = ['docs/paper/']

/** Every Markdown file under `root`, relative and slash-separated, leaving out what is installed. */
export function markdownFiles(root) {
  const files = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.git') && entry.name !== '.github') continue
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.md')) files.push(path.relative(root, full).split(path.sep).join('/'))
    }
  }
  walk(root)
  return files.sort()
}

export function docsProblems(root) {
  const problems = []
  const files = markdownFiles(root)
  if (files.length === 0) problems.push(`No Markdown file under ${root}`)
  for (const file of files) {
    const measured = !UNMEASURED.some((prefix) => file.startsWith(prefix))
    fs.readFileSync(path.join(root, file), 'utf8')
      .split('\n')
      .forEach((line, index) => {
        const at = `${file}:${index + 1}`
        if (measured && line.length > WIDTH && !line.startsWith('|') && !/^\[[^\]]+\]:/.test(line)) {
          problems.push(`${at}: ${line.length} columns, and a line of prose is at most ${WIDTH}`)
        }
        for (const [, target] of line.matchAll(LINK)) {
          if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) continue
          const linked = path.join(root, path.dirname(file), decodeURIComponent(target.split('#')[0]))
          if (!fs.existsSync(linked)) problems.push(`${at}: links to ${target}, which is not there`)
        }
      })
  }
  return problems
}
