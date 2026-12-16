import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

const desktop = resolve(import.meta.dirname, '..');
const readJson = path => JSON.parse(fs.readFileSync(path, 'utf8'));
const { version, build } = readJson(join(desktop, 'package.json'));
const output = join(desktop, build.directories.output);
const appName = `${build.productName}.app`;
const dmg = join(output, `${build.productName}-${version}-${process.arch}.dmg`);
const run = (command, args) => execFileSync(command, args, { cwd: desktop, stdio: 'inherit' });

// node-pty 同时附带 Windows、macOS 等平台的预编译文件，不能只按 .node 后缀签名。
const machO = new Set([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);
function isMachO(path) {
  const header = Buffer.alloc(4);
  const fd = fs.openSync(path, 'r');
  try {
    return fs.readSync(fd, header) === 4 && machO.has(header.readUInt32BE());
  } finally {
    fs.closeSync(fd);
  }
}

export function signingTargets(app) {
  const targets = [];
  function visit(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = fs.lstatSync(path);
      if (stat.isDirectory()) visit(path);
      else if (stat.isFile() && (stat.mode & 0o111 || /\.(node|dylib|so)$/.test(name)) && isMachO(path)) {
        targets.push(path);
      }
    }
    if (/\.(app|framework|xpc|appex)$/.test(dir)) targets.push(dir);
  }
  if (!fs.lstatSync(app).isDirectory()) throw new Error(`无效的应用目录 ${app}`);
  visit(app);
  return targets;
}

export function signApp(app) {
  for (const target of signingTargets(app)) {
    execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', target], { stdio: 'pipe' });
  }
}

export function verifyApp(app, expected) {
  if (!fs.lstatSync(app).isDirectory()) throw new Error(`无效的应用目录 ${app}`);
  execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], { stdio: 'pipe' });
  const contents = join(app, 'Contents');
  const plist = key => execFileSync('plutil', ['-extract', key, 'raw', join(contents, 'Info.plist')], { encoding: 'utf8' }).trim();
  if (plist('CFBundleIdentifier') !== build.appId) throw new Error(`应用标识不符 ${app}`);
  const versions = [plist('CFBundleShortVersionString')];
  for (const file of ['ui/build-info.json', 'kernel/package.json', 'kernel/node_modules/@agent-office/shared/package.json']) {
    versions.push(readJson(join(contents, 'Resources', file)).version);
  }
  if (versions.some(value => value !== expected)) throw new Error(`应用、UI、内核或共享包版本不符 ${versions.join(' / ')}`);
  console.log(`[mac] 验签和版本检查通过 ${app} ${expected}`);
}

export async function checksumLine(path) {
  const hash = createHash('sha256');
  for await (const data of fs.createReadStream(path)) hash.update(data);
  return `${hash.digest('hex')}  ${basename(path)}\n`;
}

export async function verifyChecksum(path) {
  const line = fs.readFileSync(`${path}.sha256`, 'utf8');
  if (line !== await checksumLine(path)) throw new Error(`SHA-256 校验失败 ${path}`);
  return line;
}

function checkHistory(db, schema) {
  if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
      db.prepare('PRAGMA user_version').get().user_version !== schema ||
      db.prepare('PRAGMA foreign_key_check').get()) throw new Error('SQLite 结构或完整性校验失败');
  const message = db.prepare(`SELECT m.content FROM messages m JOIN sessions s ON s.id=m.session_id
    WHERE s.id='old' AND m.id='message'`).get();
  if (message?.content !== '旧版历史消息') throw new Error('无法读取旧版历史消息');
}

// 只处理独立目录内的模拟数据，先生成一致性备份，再分别演练升级和恢复。
export async function rehearseUpgrade(dir, kernel) {
  const source = new DatabaseSync(':memory:');
  const backup = join(dir, 'backup.db');
  const upgraded = join(dir, 'upgrade.db');
  const restored = join(dir, 'restore.db');
  try {
    source.exec(fs.readFileSync(join(desktop, 'test/history-v1.2.0.sql'), 'utf8'));
    source.exec(`INSERT INTO sessions (id,title,workspace_path,supervisor_agent_id,created_at,updated_at)
      VALUES ('old','旧版会话','/fixture','test',1,1);
      INSERT INTO messages (id,session_id,sender_id,type,content,timestamp)
      VALUES ('message','old','test','USER_TEXT','旧版历史消息',1);`);
    source.prepare('VACUUM INTO ?').run(backup);
  } finally {
    source.close();
  }
  const original = await checksumLine(backup);
  fs.copyFileSync(backup, upgraded, fs.constants.COPYFILE_EXCL);
  const db = kernel.initDatabase(upgraded);
  try {
    checkHistory(db, kernel.LATEST_SCHEMA_VERSION);
  } finally {
    db.close();
  }
  if (original !== await checksumLine(backup)) throw new Error('升级前备份已被改写');
  fs.copyFileSync(backup, restored, fs.constants.COPYFILE_EXCL);
  const old = new DatabaseSync(restored, { readOnly: true });
  try {
    checkHistory(old, 4);
  } finally {
    old.close();
  }
  console.log(`[mac] v1.2.0 样本备份、升级和恢复通过，schema 4 → ${kernel.LATEST_SCHEMA_VERSION}`);
}

export async function verifyImage(image, expected, local = join(desktop, '../kernel/dist/db/database.js'), expectedCommit) {
  run('hdiutil', ['verify', image]);
  const dir = fs.mkdtempSync(join(dirname(image), '.verify-'));
  const mount = join(dir, 'mount');
  const installed = join(dir, 'Applications', appName);
  let mounted = false;
  try {
    fs.mkdirSync(mount);
    run('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mount, image]);
    mounted = true;
    const source = join(mount, appName);
    verifyApp(source, expected);
    if (expectedCommit) {
      const info = readJson(join(source, 'Contents/Resources/ui/build-info.json'));
      if (info.gitCommit !== expectedCommit || info.channel !== 'stable') throw new Error('镜像提交或通道不符');
    }
    run('ditto', [source, installed]);
    run('hdiutil', ['detach', mount]);
    mounted = false;
    verifyApp(installed, expected);
    // 只运行与当前工作区编译产物一致的数据库模块，不启动桌面程序或后台进程。
    const modulePath = join(installed, 'Contents/Resources/kernel/dist/db/database.js');
    if (await checksumLine(modulePath) !== await checksumLine(local)) throw new Error('安装包数据库模块与本地构建不符');
    await rehearseUpgrade(dir, await import(pathToFileURL(modulePath).href));
  } finally {
    // 必须先成功卸载，防止递归清理进入仍挂载的卷。
    if (mounted) run('hdiutil', ['detach', mount]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main(args) {
  if (process.platform !== 'darwin') throw new Error('此命令需要 macOS');
  if (args.length === 1 && args[0] === '--verify') {
    const line = await verifyChecksum(dmg);
    await verifyImage(dmg, version);
    console.log(`[mac] SHA-256 ${line.trim()}`);
    return;
  }
  if (args.length) throw new Error('仅支持无参数打包或 --verify 复验');
  const arch = process.arch;
  const app = join(output, arch === 'x64' ? 'mac' : `mac-${arch}`, appName);
  const builder = (...args) => run('electron-builder', ['--mac', ...args, `--${arch}`, '--publish', 'never']);
  run('pnpm', ['run', 'prepare:bundle']);
  builder('dir');
  signApp(app);
  verifyApp(app, version);
  fs.rmSync(`${dmg}.sha256`, { force: true });
  builder('dmg', '--prepackaged', app);
  await verifyImage(dmg, version);
  const line = await checksumLine(dmg);
  fs.writeFileSync(`${dmg}.sha256`, line, { flag: 'wx' });
  console.log(`[mac] 仅供本地验签，未公证。SHA-256 ${line.trim()}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
