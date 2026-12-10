import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pluginProducts, releasePluginFormats } from './stage-plugins.mjs'

const { name, version, build } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url)))
const { productName } = build
const { platform, arch } = process
const dist = resolve(process.argv[2] ?? 'dist')
const isMac = platform === 'darwin'
const os = { darwin: 'macos', linux: 'linux', win32: 'windows' }[platform]
const basename = `${name}-${version}-${os}-${arch}`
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

function checkApp(app, { appImage = false } = {}) {
  const electron = isMac ? join(app, 'Contents/MacOS', productName) : join(app, appImage ? 'prism-gui' : name)
  const resources = join(app, isMac ? 'Contents/Resources' : 'resources')
  const addon = join(resources, 'native/visualizer_dsp.node')
  checkBinary(electron)
  checkBinary(addon)
  const probe = "require('node:assert/strict').equal(typeof require(process.argv[1]).spectrum.process, 'function')"
  output(electron, ['-e', probe, addon], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 30_000 })

  const tui = join(resources, 'tui/prism-tui')
  checkBinary(tui)
  assert.equal(output(tui, ['--version'], { timeout: 30_000 }), `prism-tui ${version}`)
  if (appImage) {
    assert.ok(!existsSync(join(resources, 'plugins')), 'Unexpected DAW plugins in the AppImage')
    return
  }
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

function checkAppImageLaunch(app, image, dir) {
  const appRun = join(app, 'AppRun')
  // Reproduce the mounted runtime environment when testing without FUSE.
  const env = { ...process.env, APPDIR: app, APPIMAGE: image }
  const guiSmoke = fileURLToPath(new URL('../test-linux-appimage-gui.sh', import.meta.url))
  execFileSync('xvfb-run', ['-a', 'sh', guiSmoke, appRun, dir], {
    env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000,
  })

  // Only the throwaway extraction is modified. A successful launch now proves
  // that the terminal frontend can run without starting Electron.
  renameSync(join(app, 'prism-gui'), join(app, 'prism-gui.disabled'))
  const headless = { env: { ...env, DISPLAY: '', WAYLAND_DISPLAY: '' }, timeout: 30_000 }
  assert.equal(output(appRun, ['--tui', '--version'], headless), `prism-tui ${version}`)
  assert.match(output(appRun, ['--tui', '--help'], headless), /^Usage: prism-tui/)
  const invalid = spawnSync(appRun, ['--tui', '--profile', 'Studio Mix', '--invalid'], { ...headless, encoding: 'utf8' })
  if (invalid.error) throw invalid.error
  assert.equal(invalid.status, 2, invalid.stderr)
  assert.match(invalid.stderr, /^prism-tui: Unknown argument: --invalid\n/)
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

function verifyAppImage(image) {
  checkBinary(image)
  withExtraction(dir => {
    execFileSync(image, ['--appimage-extract'], { cwd: dir, stdio: ['ignore', 'ignore', 'inherit'] })
    const app = join(dir, 'squashfs-root')
    checkApp(app, { appImage: true })
    checkAppImageLaunch(app, image, dir)
  })
}

if (platform === 'linux' && dist.endsWith('.AppImage')) {
  verifyAppImage(dist)
} else if (isMac) {
  withExtraction(dir => {
    const zip = artifact(`${basename}.zip`)
    output('ditto', ['-x', '-k', zip, dir])
    checkApp(join(dir, `${productName}.app`))
  })
  withExtraction(dir => {
    const pkg = artifact(`${basename}.pkg`)
    const expanded = join(dir, 'expanded')
    output('pkgutil', ['--expand-full', pkg, expanded])
    checkApp(join(expanded, `${build.appId}.pkg`, 'Payload', `${productName}.app`))
  })
} else if (platform === 'linux') {
  verifyAppImage(artifact(`${basename}.AppImage`))
  withExtraction(dir => {
    output('tar', ['-xzf', artifact(`${basename}.tar.gz`), '-C', dir])
    checkApp(join(dir, basename))
  })
  withExtraction(dir => {
    const deb = artifact(`${basename}.deb`)
    assert.equal(output('dpkg-deb', ['-f', deb, 'Architecture']), debArch)
    output('dpkg-deb', ['-x', deb, dir])
    checkApp(join(dir, 'opt', productName))
  })
  withExtraction(dir => {
    const rpm = artifact(`${basename}.rpm`)
    assert.equal(output('rpm', ['-qp', '--queryformat', '%{ARCH}', rpm]), linuxMachine)
    output('bsdtar', ['-xf', rpm, '-C', dir])
    checkApp(join(dir, 'opt', productName))
  })
} else if (platform === 'win32') {
  // The release workflow also installs and exercises the NSIS package.
  artifact(`${basename}-setup.exe`)
  artifact(`${basename}-portable.exe`)
} else {
  throw new Error(`Unsupported release platform: ${platform}`)
}
