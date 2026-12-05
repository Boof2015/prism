const packageJson = require('./package.json')

// The legacy AppImage tool bundle ships an x86 mksquashfs.
if (process.platform === 'linux' && process.arch === 'arm64') {
  process.env.USE_SYSTEM_MKSQUASHFS ??= 'true'
}

const excludedResources = new Set(['plugins/', 'tui/'])

module.exports = {
  ...packageJson.build,
  extraResources: packageJson.build.extraResources.filter(
    (resource) => !excludedResources.has(resource.to),
  ),
}
