import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const patchDir = resolve('config/patches')
if (!existsSync(patchDir)) {
  process.exit(0)
}

for (const file of readdirSync(patchDir).sort()) {
  if (!file.endsWith('.patch')) continue
  const base = file.slice(0, -'.patch'.length)
  const atIdx = base.lastIndexOf('@')
  if (atIdx <= 0) continue
  const rawName = base.slice(0, atIdx)
  const expectedVer = base.slice(atIdx + 1)
  const pkgName = rawName.replace('__', '/')
  const pkgDir = resolve('node_modules', ...pkgName.split('/'))
  const pkgJsonPath = join(pkgDir, 'package.json')
  if (!existsSync(pkgJsonPath)) continue
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
  if (pkgJson.version !== expectedVer) {
    continue
  }
  const stamp = join(pkgDir, '.orca-patched')
  if (existsSync(stamp)) continue
  const patchPath = join(patchDir, file)
  try {
    execFileSync('patch', ['-p1', '--forward', '--silent', '-i', patchPath], {
      cwd: pkgDir,
      stdio: 'pipe'
    })
    writeFileSync(stamp, `${file}\n`, 'utf8')
  } catch (err) {
    console.warn(`[apply-patches] skipped or partial patch for ${pkgName}@${expectedVer}`)
  }
}
