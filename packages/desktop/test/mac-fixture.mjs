import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';

export function temporary(t) {
  const dir = fs.mkdtempSync(join(import.meta.dirname, 'mac 测试-'));
  t.after(() => {
    if (!fs.readdirSync(dir).some(name => name.startsWith('.verify-'))) fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export function put(path, content) {
  fs.mkdirSync(join(path, '..'), { recursive: true });
  fs.writeFileSync(path, content);
}

export function tinyApp(app) {
  const resources = join(app, 'Contents/Resources');
  const main = join(app, 'Contents/MacOS/Sample');
  put(join(app, 'Contents/Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.agentflagship.desktop</string>
<key>CFBundleExecutable</key><string>Sample</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>1.3.0</string>
</dict></plist>`);
  for (const path of ['kernel/package.json', 'kernel/node_modules/@agent-office/shared/package.json', 'ui/build-info.json']) {
    put(join(resources, path), '{"version":"1.3.0"}');
  }
  fs.mkdirSync(join(main, '..'), { recursive: true });
  execFileSync('clang', ['-x', 'c', '-o', main, '-'], { input: 'int main(){return 0;}' });
}
