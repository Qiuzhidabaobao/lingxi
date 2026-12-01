const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { Arch, build, Platform } = require('electron-builder')

const builderRequire = createRequire(require.resolve('electron-builder'))
const { nsisTemplatesDir, UninstallerReader } = builderRequire('app-builder-lib/out/targets/nsis/nsisUtil')
const projectDir = resolve(__dirname, '..')
const electronDist = process.argv[2] ? resolve(process.argv[2]) : undefined

async function run() {
  const staging = mkdtempSync(join(tmpdir(), 'lingxi-nsis-'))
  try {
    const template = readFileSync(join(nsisTemplatesDir, 'installer.nsi'), 'utf8')
    const stubScript = join(staging, 'uninstaller-stub.nsi')
    const installerScript = join(staging, 'installer.nsi')
    const uninstaller = join(staging, 'uninstaller.exe')

    // Derive both scripts from the pinned builder template. The first pass produces an
    // NSIS stub from which the builder's reader can extract the uninstaller as bytes.
    writeFileSync(stubScript,
      '!define BUILD_UNINSTALLER\n!undef UNINSTALLER_OUT_FILE\n!define UNINSTALLER_OUT_FILE "lingxi-uninstaller.exe"\n' + template)
    const targets = Platform.WINDOWS.createTarget(['nsis'], Arch.x64)
    await build({
      projectDir,
      targets,
      publish: 'never',
      config: {
        electronDist,
        directories: { output: staging },
        compression: 'store',
        win: { signExecutable: false },
        nsis: { script: stubScript, differentialPackage: false, artifactName: 'lingxi-stub.exe' }
      }
    })
    await UninstallerReader.exec(join(staging, 'lingxi-stub.exe'), uninstaller)

    writeFileSync(installerScript, '!undef UNINSTALLER_OUT_FILE\n!define UNINSTALLER_OUT_FILE "' + uninstaller + '"\n' + template)
    await build({
      projectDir,
      targets,
      publish: 'never',
      config: {
        electronDist,
        compression: 'normal',
        win: { signExecutable: false },
        nsis: { script: installerScript, differentialPackage: false, useZip: true }
      }
    })
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
