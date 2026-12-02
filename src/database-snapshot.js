'use strict';

// 只在临时副本重放 WAL，不打开原库连接、不执行 checkpoint，也不修改源文件。
const fs = require('node:fs');

function fingerprint(file, optional = false) {
  try {
    const s = fs.statSync(file, { bigint: true });
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  }
}

/** SQLite WAL 校验：输入字节序由 magic 指定，存储的两项校验值始终为大端。 */
function checksum(bytes, state, littleEndian) {
  let [a, b] = state;
  for (let offset = 0; offset < bytes.length; offset += 8) {
    const x = littleEndian ? bytes.readUInt32LE(offset) : bytes.readUInt32BE(offset);
    const y = littleEndian ? bytes.readUInt32LE(offset + 4) : bytes.readUInt32BE(offset + 4);
    a = (a + x + b) >>> 0;
    b = (b + y + a) >>> 0;
  }
  return [a, b];
}

function readExact(fd, buffer, position) {
  let offset = 0;
  while (offset < buffer.length) {
    const count = fs.readSync(fd, buffer, offset, buffer.length - offset, position + offset);
    if (!count) throw new Error('数据库快照不完整，下次刷新将重试');
    offset += count;
  }
}

/** 两遍顺序读取 WAL：先找最后有效提交，再写页，避免未提交帧覆盖已提交值。 */
function replayWal(database, walFile, pageSize) {
  const info = { committedFrames: 0, ignoredFrames: 0, tailBytes: 0, invalidTail: false };
  const wal = fs.openSync(walFile, 'r');
  try {
    const bytes = fs.fstatSync(wal).size;
    if (!bytes) return info;
    if (bytes < 32) throw new Error('WAL 文件头不完整，下次刷新将重试');
    const header = Buffer.alloc(32);
    readExact(wal, header, 0);
    const magic = header.readUInt32BE(0);
    if ((magic !== 0x377f0682 && magic !== 0x377f0683)
      || header.readUInt32BE(4) !== 3007000 || header.readUInt32BE(8) !== pageSize) {
      throw new Error('WAL 格式或页大小不兼容，未使用过期主库统计');
    }
    const littleEndian = magic === 0x377f0682;
    let state = checksum(header.subarray(0, 24), [0, 0], littleEndian);
    if (state[0] !== header.readUInt32BE(24) || state[1] !== header.readUInt32BE(28)) {
      throw new Error('WAL 文件头校验失败，未使用过期主库统计');
    }
    const frameSize = 24 + pageSize;
    const frame = Buffer.alloc(frameSize);
    const frames = Math.floor((bytes - 32) / frameSize);
    const mainPages = fs.statSync(database).size / pageSize;
    let databasePages = mainPages;
    for (let index = 0; index < frames; index++) {
      readExact(wal, frame, 32 + index * frameSize);
      const next = checksum(frame.subarray(24), checksum(frame.subarray(0, 8), state, littleEndian), littleEndian);
      // SQLite 在盐值或校验不匹配处停止；旧代 WAL 留在末尾的帧不能参与本代快照。
      if (!frame.subarray(8, 16).equals(header.subarray(16, 24))
        || next[0] !== frame.readUInt32BE(16) || next[1] !== frame.readUInt32BE(20)) {
        info.invalidTail = true;
        if (!info.committedFrames) throw new Error('WAL 首次提交前校验失败，下次刷新将重试');
        break;
      }
      const page = frame.readUInt32BE(0);
      if (!page || page === 0xffffffff) throw new Error('WAL 页号无效');
      state = next;
      const committedSize = frame.readUInt32BE(4);
      if (committedSize) {
        // 新增页必须在主库或本次 WAL 帧中有来源，拒绝不合理大小的稀疏文件。
        if (committedSize > mainPages + index + 1) throw new Error('WAL 提交页数无效');
        info.committedFrames = index + 1;
        databasePages = committedSize;
      }
    }
    info.ignoredFrames = frames - info.committedFrames;
    info.tailBytes = (bytes - 32) % frameSize;
    if (!info.committedFrames) return info;

    const target = fs.openSync(database, 'r+');
    try {
      for (let index = 0; index < info.committedFrames; index++) {
        readExact(wal, frame, 32 + index * frameSize);
        const page = frame.readUInt32BE(0);
        // 缩库事务可能带有最终大小以外的旧页；最终快照不需要写入这些页。
        if (page <= databasePages) {
          let written = 0;
          while (written < pageSize) {
            const count = fs.writeSync(target, frame, 24 + written, pageSize - written, (page - 1) * pageSize + written);
            if (!count) throw new Error('数据库快照页写入不完整，未进行统计');
            written += count;
          }
        }
      }
      fs.ftruncateSync(target, databasePages * pageSize);
    } finally { fs.closeSync(target); }
    return info;
  } finally { fs.closeSync(wal); }
}

/** 复制前后核对主库及 WAL 身份、大小和纳秒修改时间，覆盖追加、checkpoint 和轮转。 */
function createDatabaseSnapshot(source, destination, pageSize = 4096) {
  const sourceWal = source + '-wal';
  const targetWal = destination + '.wal-copy';
  let captured = false;
  let hasWal = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const before = [fingerprint(source), fingerprint(sourceWal, true)];
      fs.copyFileSync(source, destination);
      hasWal = before[1] !== null;
      if (hasWal) fs.copyFileSync(sourceWal, targetWal);
      const after = [fingerprint(source), fingerprint(sourceWal, true)];
      if (before.every((value, index) => value === after[index])) { captured = true; break; }
    } catch (error) {
      // 复制时 WAL 被正常删除或替换可重试；权限和真实 IO 错误直接交给宿主展示。
      if (error.code !== 'ENOENT' && error.code !== 'EBUSY') throw error;
    }
  }
  if (!captured) throw new Error('Trae 数据库持续更新，暂未取得一致快照，下次刷新将自动重试');
  const size = fs.statSync(destination).size;
  if (!size || size % pageSize) throw new Error('数据库主文件页不完整，未进行统计');
  const wal = hasWal ? replayWal(destination, targetWal, pageSize)
    : { committedFrames: 0, ignoredFrames: 0, tailBytes: 0, invalidTail: false };
  return { hasWal, ...wal };
}

module.exports = { createDatabaseSnapshot };
