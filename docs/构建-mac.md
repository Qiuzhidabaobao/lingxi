# 构建 macOS 版（灵析管理）

> Windows 安装包 `灵析管理-Setup-0.20.0.exe` **不能**安装到 macOS，macOS 需要单独的 `.app`（打包成 dmg / zip）。
> electron-builder 明确禁止在 Windows 上构建 macOS 版本（`Build for macOS is supported only on macOS`），且 dmg、代码签名、公证都要 macOS 工具链，所以 mac 包必须在 Mac 上构建。

## 一、在 Mac 上构建（推荐）

前置：
- macOS 11+（Intel 或 Apple 芯片均可）
- Node.js 18+（建议 20/22）
- Xcode Command Line Tools：终端执行 `xcode-select --install`

步骤：

```bash
# 1. 把源码目录拷到 Mac（不要带 node_modules、release、out，体积大且平台相关）
cd 设计文件管理系统-源码-0.9.0

# 2. 安装依赖（会下载 macOS 版 Electron）
npm install

# 3. 构建并打包（配置里已同时启用 dmg + zip，x64 + arm64）
npm run dist:mac
```

产物在 `release/`：
- `灵析管理-0.20.0-mac-x64.dmg` / `-arm64.dmg`（Intel / Apple 芯片）
- `灵析管理-0.20.0-mac-x64.zip` / `-arm64.zip`（解压即得 `.app`）

只出当前机器架构时可以用：

```bash
npx electron-builder --mac --arm64   # Apple 芯片
npx electron-builder --mac --x64     # Intel
```

## 二、未签名应用的首次打开

项目没有配置 Apple 开发者证书（Developer ID），打出来的 app 未签名/未公证，macOS 会拦一下：

1. 把 `.app` 拖进「应用程序」；
2. **右键点 app → 打开 → 仍要打开**（或「系统设置 → 隐私与安全性 → 仍要打开」）。
3. 如果提示“已损坏”，终端执行一次：

```bash
xattr -dr com.apple.quarantine "/Applications/灵析管理.app"
```

如果 app 完全无法启动（尤其 Apple 芯片），在 Mac 上做一次本机临时签名：

```bash
codesign --force --deep --sign - "release/mac*/灵析管理.app"
```

> 正式分发给别人用，建议购买 Apple Developer ID 证书并公证（notarize），否则对方首次打开同样要手动放行。

## 三、macOS 上的数据位置（0.18.0 起）

- 数据目录：`~/Library/Application Support/design-file-manager/数据`
- 新建项目默认位置：「文稿」目录（不会写进 `.app` 包内）
- 旧版本的首选项/数据不在这些位置时，可在「设置 → 存储」里迁移

## 四、可选：GitHub Actions 构建（没有 Mac 时）

把项目推到 GitHub 私有仓库后，可以用 macOS runner 出包（需要自行添加仓库、跑一次 workflow）：

```yaml
name: build-mac
on: [workflow_dispatch]
jobs:
  build:
    runs-on: macos-14
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - run: npm install
      - run: npm run dist:mac
        env:
          CSC_IDENTITY_AUTO_DISCOVERY: 'false'
      - uses: actions/upload-artifact@v4
        with:
          name: mac-installers
          path: release/*.dmg
```

`runs-on: macos-14` 是 Apple 芯片环境，默认会出 arm64（如需要 x64 可加 `--x64`）。


