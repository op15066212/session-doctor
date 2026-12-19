// 构建和验收共享映射，不读待验程序的清单来决定应该检查什么。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

function files(root, visit, rel = '') {
  const file = path.join(root, rel);
  const stat = fs.lstatSync(file);
  if (stat.isFile()) return visit(rel, fs.readFileSync(file));
  assert(stat.isDirectory(), '不支持链接或特殊文件：' + rel);
  for (const entry of fs.readdirSync(file)) files(root, visit, path.posix.join(rel, entry));
}

export function layout(root) {
  const out = new Map();
  const desktop = path.join(root, 'tools/session-doctor-desktop');
  const source = fs.readFileSync(path.join(desktop, 'main.mjs'), 'utf8');
  const main = source.replace('from "../../bin/session-doctor.mjs"', 'from "./bin/session-doctor.mjs"');
  assert.notEqual(main, source, '无法定位桌面入口的服务导入');
  out.set('main.mjs', Buffer.from(main));
  for (const icon of ['icon.ico', 'icon.png']) out.set(icon, fs.readFileSync(path.join(desktop, icon)));
  const { version, description } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const pkg = { name: 'session-doctor', productName: '会话医生', version, private: true,
    type: 'module', main: 'main.mjs', description, author: 'session-doctor' };
  out.set('package.json', Buffer.from(JSON.stringify(pkg, null, 2) + '\n'));
  for (const rel of ['bin/session-doctor.mjs', 'bin/lib', 'bin/session-doctor']) {
    files(root, (name, bytes) => {
      if (!/\.(bak|orig|tmp|log|rej)$|~$/.test(name)) out.set(name, bytes);
    }, rel);
  }
  return out;
}

export function verifyLayout(expected, app, allowEol = false) {
  const missing = new Set(expected.keys());
  const eol = [];
  files(app, (name, actual) => {
    assert(missing.delete(name), '多余文件：' + name);
    const source = expected.get(name);
    if (actual.equals(source)) return;
    // latin1 单字节往返，不能把两种损坏的 UTF-8 都解码成同一个替换字符。
    const lf = bytes => bytes.toString('latin1').replaceAll('\r\n', '\n');
    assert(allowEol && /\.(mjs|cjs|js|html|css|md|LICENSE)$/.test(name) &&
      lf(actual) === lf(source), '内容不同：' + name);
    eol.push(name);
  });
  assert(!missing.size, '缺少文件：' + [...missing].join(', '));
  return { files: expected.size, exact: expected.size - eol.length, eol };
}
