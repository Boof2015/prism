import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pluginProducts, releasePluginFormats } from './stage-plugins.mjs'

const { name, version, build } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url)))
const { productName } = build
const { platform, arch } = process
const dist = resolve(process.argv[2] ?? 'dist')
const isMac = platform === 'darwin'
const linuxMachine = arch === 'arm64' ? 'aarch64' : 'x86_64'
const debArch = arch === 'arm64' ? 'arm64' : 'amd64'
assert.ok(['arm64', 'x64'].includes(arch), `Unsupported release architecture: ${arch}`)

function artifact(filename) {
  const path = join(dist, filename)
  assert.ok(statSync(path).isFile(), `Missing release file: ${path}`)
  console.log(`Checking ${filename}`)
  return path
}

function output(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', ...options }).trim()
}

function checkBinary(path) {
  if (isMac) {
    assert.equal(output('lipo', ['-archs', path]), arch === 'arm64' ? 'arm64' : 'x86_64', path)
  } else {
    const header = output('readelf', ['-h', path], { env: { ...process.env, LC_ALL: 'C' } })
    assert.match(header, /Class:\s+ELF64\b/, path)
    assert.match(header, arch === 'arm64' ? /Machine:\s+AArch64\b/ : /Machine:\s+Advanced Micro Devices X86-64\b/, path)
  }
}

function checkApp(app, appOnly = false) {
  const electron = isMac ? join(app, 'Contents/MacOS', productName) : join(app, name)
  const resources = join(app, isMac ? 'Contents/Resources' : 'resources')
  const addon = join(resources, 'native/visualizer_dsp.node')
  checkBinary(electron)
  checkBinary(addon)
  const probe = "require('node:assert/strict').equal(typeof require(process.argv[1]).spectrum.process, 'function')"
  output(electron, ['-e', probe, addon], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 30_000 })

  if (appOnly) {
    for (const dir of ['plugins', 'tui']) assert.ok(!existsSync(join(resources, dir)), `Unexpected AppImage resource: ${dir}`)
    return
  }
  const tui = join(resources, 'tui/prism-tui')
  checkBinary(tui)
  assert.equal(output(tui, ['--version'], { timeout: 30_000 }), `prism-tui ${version}`)
  for (const format of releasePluginFormats(platform)) {
    const extension = { VST3: 'vst3', AU: 'component', CLAP: 'clap' }[format]
    for (const [, product] of pluginProducts) {
      const bundle = join(resources, 'plugins', format, `${product}.${extension}`)
      if (isMac) checkBinary(join(bundle, 'Contents/MacOS', product))
      else if (format === 'VST3') checkBinary(join(bundle, 'Contents', `${linuxMachine}-linux`, `${product}.so`))
      else checkBinary(bundle)
    }
  }
}

// Check the downloaded payload of each format. Extract one at a time to bound runner disk use.
function withExtraction(check) {
  const dir = mkdtempSync(join(tmpdir(), 'prism-release-'))
  try {
    check(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (isMac) {
  withExtraction(dir => {
    const zip = artifact(`${productName}-${version}-${arch}-mac.zip`)
    output('ditto', ['-x', '-k', zip, dir])
    checkApp(join(dir, `${productName}.app`))
  })
  withExtraction(dir => {
    const pkg = artifact(`${productName}-${version}-${arch}.pkg`)
    const expanded = join(dir, 'expanded')
    output('pkgutil', ['--expand-full', pkg, expanded])
    checkApp(join(expanded, `${build.appId}.pkg`, 'Payload', `${productName}.app`))
  })
} else if (platform === 'linux') {
  withExtraction(dir => {
    const appImageArch = arch === 'arm64' ? 'arm64' : 'x86_64'
    const image = artifact(`${name}-${version}-${appImageArch}.AppImage`)
    checkBinary(image)
    execFileSync(image, ['--appimage-extract'], { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] })
    checkApp(join(dir, 'squashfs-root'), true)
  })
  withExtraction(dir => {
    const basename = `${name}-${version}-${arch}`
    output('tar', ['-xzf', artifact(`${basename}.tar.gz`), '-C', dir])
    checkApp(join(dir, basename))
  })
  withExtraction(dir => {
    const deb = artifact(`${name}_${version}_${debArch}.deb`)
    assert.equal(output('dpkg-deb', ['-f', deb, 'Architecture']), debArch)
    output('dpkg-deb', ['-x', deb, dir])
    checkApp(join(dir, 'opt', productName))
  })
  withExtraction(dir => {
    const rpm = artifact(`${name}-${version}.${linuxMachine}.rpm`)
    assert.equal(output('rpm', ['-qp', '--queryformat', '%{ARCH}', rpm]), linuxMachine)
    output('bsdtar', ['-xf', rpm, '-C', dir])
    checkApp(join(dir, 'opt', productName))
  })
} else if (platform === 'win32') {
  // The release workflow also installs and exercises the NSIS package.
  artifact(`${productName} Setup ${version}.exe`)
  artifact(`${productName} ${version}.exe`)
} else {
  throw new Error(`Unsupported release platform: ${platform}`)
}
