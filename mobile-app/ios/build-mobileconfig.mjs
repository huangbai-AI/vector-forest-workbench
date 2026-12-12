import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const appUrl = process.env.WORKBENCH_MOBILE_URL || 'http://118.196.95.140:4173/'
const iconBytes = await readFile(join(root, 'public', 'apple-touch-icon.png'))
const iconBase64 = iconBytes.toString('base64').match(/.{1,76}/g).join('\n\t\t\t\t')

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>PayloadContent</key>
\t<array>
\t\t<dict>
\t\t\t<key>FullScreen</key>
\t\t\t<true/>
\t\t\t<key>Icon</key>
\t\t\t<data>
\t\t\t\t${iconBase64}
\t\t\t</data>
\t\t\t<key>IgnoreManifestScope</key>
\t\t\t<false/>
\t\t\t<key>IsRemovable</key>
\t\t\t<true/>
\t\t\t<key>Label</key>
\t\t\t<string>向量森林</string>
\t\t\t<key>PayloadDescription</key>
\t\t\t<string>将「向量森林 · 项目工作台」作为独立全屏 App 安装到主屏幕</string>
\t\t\t<key>PayloadDisplayName</key>
\t\t\t<string>向量森林工作台 App</string>
\t\t\t<key>PayloadIdentifier</key>
\t\t\t<string>com.vectorforest.workbench.webclip</string>
\t\t\t<key>PayloadType</key>
\t\t\t<string>com.apple.webClip.managed</string>
\t\t\t<key>PayloadUUID</key>
\t\t\t<string>8D9E2A14-5B71-4C83-9F12-6E402B71C8A1</string>
\t\t\t<key>PayloadVersion</key>
\t\t\t<integer>1</integer>
\t\t\t<key>Precomposed</key>
\t\t\t<true/>
\t\t\t<key>URL</key>
\t\t\t<string>${appUrl}</string>
\t\t</dict>
\t</array>
\t<key>PayloadDescription</key>
\t<string>安装「向量森林 · 项目工作台」独立全屏手机端应用，与桌面端实时同步数据。</string>
\t<key>PayloadDisplayName</key>
\t<string>向量森林 · 项目工作台</string>
\t<key>PayloadIdentifier</key>
\t<string>com.vectorforest.workbench.profile</string>
\t<key>PayloadOrganization</key>
\t<string>杭州向量森林科技有限公司</string>
\t<key>PayloadRemovalDisallowed</key>
\t<false/>
\t<key>PayloadType</key>
\t<string>Configuration</string>
\t<key>PayloadUUID</key>
\t<string>3A4F1C90-8E22-4D56-B091-1C77E5F93D20</string>
\t<key>PayloadVersion</key>
\t<integer>1</integer>
</dict>
</plist>
`

const targets = [
  join(root, 'public', 'downloads', 'workbench-ios.mobileconfig'),
  join(root, 'installers', '向量森林工作台-苹果版.mobileconfig'),
]

for (const out of targets) {
  await mkdir(dirname(out), { recursive: true })
  await writeFile(out, xml, 'utf8')
}
console.log('Generated iOS standalone installer:', targets.join(', '))
