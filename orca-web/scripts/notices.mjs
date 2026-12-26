import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const target = resolve('../THIRD_PARTY_NOTICES.md')
const current = readFileSync(target, 'utf8')
const prefix = current.split('## Package licenses')[0]

const seen = new Set()
const sections = []

function collectFromDir(baseDir) {
  const lockPath = join(baseDir, 'package-lock.json')
  if (!existsSync(lockPath)) return
  const { packages } = JSON.parse(readFileSync(lockPath, 'utf8'))
  for (const [pkgPath, pkg] of Object.entries(packages)) {
    if (!pkgPath) continue
    const name = pkgPath.split('node_modules/').at(-1)
    const title = name + '@' + pkg.version
    if (seen.has(title)) continue
    const absPath = join(baseDir, pkgPath)
    let files
    try {
      files = readdirSync(absPath, { withFileTypes: true })
    } catch (err) {
      if (pkg.optional && err.code === 'ENOENT') continue
      continue
    }
    seen.add(title)
    const texts = files
      .filter((f) => f.isFile() && /^(licen[sc]e|copying|notice)([. -]|$)/i.test(f.name))
      .map((f) => readFileSync(join(absPath, f.name), 'utf8').trim())
    if (!texts.length) {
      const readme = files.find((f) => /^readme\.md$/i.test(f.name))
      const license =
        readme &&
        readFileSync(join(absPath, readme.name), 'utf8').match(/^#+ licen[sc]e\b[\s\S]*/im)
      texts.push(license?.[0] ?? pkg.license ?? 'See upstream repository')
    }
    sections.push('### ' + title + '\n\n' + texts.map((t) => '~~~~\n' + t + '\n~~~~').join('\n\n'))
  }
}

collectFromDir(resolve('.'))
collectFromDir(resolve('../web'))

writeFileSync(target, prefix + '## Package licenses\n\n' + sections.sort().join('\n\n') + '\n')
