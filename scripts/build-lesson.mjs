import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const output = path.join(root, 'lesson-build')
const server = path.join(output, 'server')
const publicDir = path.join(output, 'public')
const rootRequire = createRequire(path.join(root, 'package.json'))
// esbuild 已由现有 tsx 依赖提供，不新增项目依赖。
const tsxRequire = createRequire(rootRequire.resolve('tsx/package.json'))
const { build } = tsxRequire('esbuild')

async function run(args, extraEnv = {}) {
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, ...extraEnv },
    })
    child.once('error', reject)
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`build_failed:${code}`)))
  })
}

function packageRoot(name, from) {
  const requireFrom = createRequire(path.join(from, 'package.json'))
  try {
    return path.dirname(requireFrom.resolve(`${name}/package.json`))
  } catch {
    let current = path.dirname(requireFrom.resolve(name))
    for (;;) {
      try {
        const manifest = rootRequire(path.join(current, 'package.json'))
        if (manifest.name === name) return current
      } catch {}
      const parent = path.dirname(current)
      if (parent === current) throw new Error(`package_root_missing:${name}`)
      current = parent
    }
  }
}

// 复制真实运行时依赖闭包，保留原生扩展；不依赖发布包以外的 node_modules。
async function copyDependency(name, from, parent, ancestors = new Map(), optional = false) {
  let source
  try {
    source = await fs.realpath(packageRoot(name, from))
  } catch (error) {
    if (optional) return
    throw error
  }
  if (ancestors.get(name) === source) return
  const destination = path.join(parent, 'node_modules', ...name.split('/'))
  await fs.mkdir(path.dirname(destination), { recursive: true })
  await fs.cp(source, destination, {
    recursive: true,
    dereference: true,
    filter: (item) => item === source || path.basename(item) !== 'node_modules',
  })
  const manifest = JSON.parse(await fs.readFile(path.join(source, 'package.json'), 'utf8'))
  const next = new Map(ancestors)
  next.set(name, source)
  const dependencies = { ...manifest.dependencies, ...manifest.optionalDependencies }
  for (const dependency of Object.keys(dependencies)) {
    await copyDependency(dependency, source, destination, next, Object.hasOwn(manifest.optionalDependencies ?? {}, dependency))
  }
}

const base = process.env.NEXT_PUBLIC_BASE_PATH
if (!base || !base.startsWith('/') || base.startsWith('//') || /[?#]/.test(base)) {
  throw new Error('NEXT_PUBLIC_BASE_PATH_required')
}
await fs.rm(output, { recursive: true, force: true })
await fs.mkdir(server, { recursive: true })
const tsc = rootRequire.resolve('typescript/bin/tsc')
await run([tsc, '--noEmit', '-p', 'apps/server/tsconfig.json'])
await run([tsc, '--noEmit', '-p', 'apps/web/tsconfig.json'])
const webRequire = createRequire(path.join(root, 'apps/web/package.json'))
const viteRoot = packageRoot('vite', path.join(root, 'apps/web'))
await run([path.join(viteRoot, 'bin/vite.js'), 'build', 'apps/web'], {
  NEXT_PUBLIC_BASE_PATH: base,
  VITE_RDFZ_PLATFORM: 'true',
})
await fs.cp(path.join(root, 'apps/web/dist'), publicDir, { recursive: true })
await fs.cp(path.join(root, 'apps/server/public/samples'), path.join(publicDir, 'samples'), { recursive: true })
const banner = "import { createRequire as __rdfzCreateRequire } from 'node:module'; const require = __rdfzCreateRequire(import.meta.url);"
await build({
  absWorkingDir: root,
  entryPoints: ['apps/server/src/platform/index.mjs'],
  outfile: path.join(server, 'index.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  banner: { js: banner },
})
await build({
  absWorkingDir: root,
  entryPoints: ['apps/server/src/platform/scope-worker.mjs'],
  outfile: path.join(server, 'scope.mjs'),
  bundle: true,
  packages: 'external',
  platform: 'node',
  format: 'esm',
  target: 'node20',
  banner: { js: banner },
})
const manifest = JSON.parse(await fs.readFile(path.join(root, 'apps/server/package.json'), 'utf8'))
for (const name of Object.keys(manifest.dependencies)) {
  await copyDependency(name, path.join(root, 'apps/server'), server)
}
// 保证以 Node 包边界解析被复制依赖，入口与作用域工作线程均为真正的 Node 产物。
await fs.writeFile(path.join(server, 'package.json'), JSON.stringify({ private: true, type: 'module' }) + '\n')
void webRequire
