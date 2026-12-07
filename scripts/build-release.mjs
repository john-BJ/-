import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const server = path.join(root, 'build/server/dist')
const web = path.join(root, 'apps/web/dist')
const dependencies = path.join(root, 'build/release-dependencies')
for (const file of [path.join(server, 'index.js'), path.join(web, 'index.html')]) {
  if (!fs.existsSync(file)) throw new Error(`缺少构建产物：${path.relative(root, file)}`)
}
// 根 build 已完成前后端编译；这里仅组装发布包，不改写业务源码。
fs.rmSync(dependencies, { recursive: true, force: true })
execFileSync('pnpm', ['--filter', '@cuoti/server', 'deploy', '--prod', dependencies], {
  cwd: root,
  stdio: 'inherit',
})
fs.rmSync(path.join(server, 'node_modules'), { recursive: true, force: true })
fs.cpSync(path.join(dependencies, 'node_modules'), path.join(server, 'node_modules'), {
  recursive: true,
  verbatimSymlinks: true,
})
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'apps/server/package.json'), 'utf8'))
fs.writeFileSync(path.join(server, 'package.json'), JSON.stringify({
  name: pkg.name,
  version: pkg.version,
  private: true,
  type: 'module',
  dependencies: pkg.dependencies,
}, null, 2) + '\n')
fs.mkdirSync(path.join(server, 'rdfz-runtime'), { recursive: true })
fs.copyFileSync(path.join(root, 'rdfz-runtime/server.cjs'), path.join(server, 'rdfz-runtime/server.cjs'))
fs.cpSync(path.join(root, 'apps/server/public/samples'), path.join(web, 'samples'), { recursive: true })
fs.rmSync(dependencies, { recursive: true, force: true })
