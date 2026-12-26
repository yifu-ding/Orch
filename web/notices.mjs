// Collect the actual distribution licenses, including nested versions and dual licenses.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const target = '../THIRD_PARTY_NOTICES.md'
const prefix = readFileSync(target, 'utf8').split('## Package licenses')[0]
const {packages} = JSON.parse(readFileSync('package-lock.json', 'utf8'))
const seen = new Set()
const sections = []
for (const [path, pkg] of Object.entries(packages)) {
  if (!path) continue
  const name = path.split('node_modules/').at(-1)
  const title = name + '@' + pkg.version
  if (seen.has(title)) continue
  let files
  try { files = readdirSync(path,{withFileTypes:true}) }
  catch (err) { if (pkg.optional && err.code === 'ENOENT') continue; throw err }
  seen.add(title)
  const texts = files.filter(f => f.isFile() && /^(licen[sc]e|copying|notice)([. -]|$)/i.test(f.name))
    .map(f => readFileSync(join(path,f.name),'utf8').trim())
  if (!texts.length) {
    const readme = files.find(f=>/^readme\.md$/i.test(f.name))
    const license = readme && readFileSync(join(path,readme.name),'utf8').match(/^#+ licen[sc]e\b[\s\S]*/im)
    if (!pkg.dev && !license) throw Error('Missing license for ' + title)
    texts.push(license?.[0] ?? pkg.license ?? 'See upstream repository')
  }
  sections.push('### ' + title + '\n\n' + texts.map(t => '~~~~\n'+t+'\n~~~~').join('\n\n'))
}
writeFileSync(target, prefix + '## Package licenses\n\n' + sections.sort().join('\n\n') + '\n')
