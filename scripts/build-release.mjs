import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const out = path.join(root, 'build/server')
const staging = path.join(root, 'build/runtime-deps')
const web = path.join(root, 'apps/web/dist')
const inside = (base, target) => target === base || target.startsWith(base + path.sep)
const copy = (from, to) => {
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.cpSync(from, to, { recursive: true, dereference: false, verbatimSymlinks: true })
}
// 不跟随链接遍历；pnpm 的包间依赖可以构成环。
function visitLinks(directory, visit) {
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, item.name)
    if (item.isSymbolicLink()) visit(file)
    else if (item.isDirectory()) visitLinks(file, visit)
  }
}
function normalizeDeploymentLinks(directory) {
  visitLinks(directory, (file) => {
    const target = path.resolve(path.dirname(file), fs.readlinkSync(file))
    if (!inside(directory, target)) throw new Error('部署依赖链接越出独立目录：' + path.relative(directory, file))
    if (!inside(directory, fs.realpathSync(file))) throw new Error('部署依赖最终目标越出独立目录：' + path.relative(directory, file))
    const relative = path.relative(path.dirname(file), target) || '.'
    fs.unlinkSync(file)
    fs.symlinkSync(relative, file)
  })
}
function validateReleaseLinks(directory) {
  visitLinks(directory, (file) => {
    const text = fs.readlinkSync(file)
    if (path.isAbsolute(text)) throw new Error('发布包含绝对符号链接：' + path.relative(directory, file))
    const target = path.resolve(path.dirname(file), text)
    if (!inside(directory, target) || !inside(directory, fs.realpathSync(file))) {
      throw new Error('发布包链接越界：' + path.relative(directory, file))
    }
  })
}
if (!fs.existsSync(path.join(out, 'dist/index.js'))) throw new Error('服务端编译产物缺失')
if (!fs.existsSync(path.join(web, 'index.html'))) throw new Error('前端构建产物缺失')
fs.rmSync(staging, { recursive: true, force: true })
execFileSync('pnpm', ['--offline', '--filter', '@cuoti/server', 'deploy', '--prod', staging], { cwd: root, stdio: 'inherit' })
normalizeDeploymentLinks(staging)
fs.rmSync(path.join(out, 'node_modules'), { recursive: true, force: true })
copy(path.join(staging, 'node_modules'), path.join(out, 'node_modules'))
copy(path.join(root, 'apps/server/package.json'), path.join(out, 'package.json'))
copy(path.join(root, 'rdfz-runtime/server.cjs'), path.join(out, 'runtime.cjs'))
copy(path.join(root, 'assets/bank'), path.join(out, 'assets/bank'))
copy(path.join(root, 'docs/legal'), path.join(out, 'docs/legal'))
copy(path.join(root, 'apps/server/public/samples'), path.join(out, 'public/samples'))
copy(path.join(root, 'apps/server/public/samples'), path.join(web, 'samples'))
fs.writeFileSync(path.join(out, 'entry.mjs'), "import './dist/index.js'\n")
fs.rmSync(staging, { recursive: true, force: true })
validateReleaseLinks(out)
