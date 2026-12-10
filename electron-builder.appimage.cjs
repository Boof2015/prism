const { constants } = require('node:fs')
const { access, chmod, copyFile, rename } = require('node:fs/promises')
const { join } = require('node:path')
const packageJson = require('./package.json')

// The legacy AppImage tool bundle ships an x86 mksquashfs.
if (process.platform === 'linux' && process.arch === 'arm64') {
  process.env.USE_SYSTEM_MKSQUASHFS ??= 'true'
}

module.exports = {
  ...packageJson.build,
  extraResources: packageJson.build.extraResources
    .filter(({ to }) => to !== 'plugins/')
    .map(resource => resource.to === 'tui/' ? { ...resource, filter: ['prism-tui'] } : resource),
  async afterPack({ appOutDir }) {
    await access(join(appOutDir, 'resources/tui/prism-tui'), constants.X_OK)
    // AppRun invokes prism. Select the frontend before Electron starts.
    const launcher = join(appOutDir, 'prism')
    await rename(launcher, join(appOutDir, 'prism-gui'))
    await copyFile(join(__dirname, 'resources/installer/linux/appimage-launcher.sh'), launcher)
    await chmod(launcher, 0o755)
  },
}
