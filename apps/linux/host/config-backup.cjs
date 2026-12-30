const {randomUUID} = require('node:crypto');
const {extname, join} = require('node:path');
const {failure, success} = require('./core.cjs');
const {ORIGIN, backgroundName, imageType} = require('./protocol.cjs');
const {atomicWrite, readRegular} = require('./storage.cjs');

const MAX_BACKUP = 16 * 1024 * 1024;
const BACKUP_WIRE_LIMIT = 48 * 1024 * 1024;
const MAX_BACKGROUND = 10 * 1024 * 1024;
const filters = [{name: 'Nodex 配置', extensions: ['nodex']}];

function configBackup(dialog, windowHandle, images) {
  return async (method, data) => {
    try {
      if (method === 'configBackup.exportFile') {
        if (typeof data.content !== 'string' || !data.content || Buffer.byteLength(data.content) > MAX_BACKUP) {
          return failure('BACKUP_SIZE', '配置备份必须是大小不超过 16 MiB 的 UTF-8 文本');
        }
        const choice = await dialog.showSaveDialog(windowHandle(), {title: '导出 Nodex 配置', defaultPath: 'config.nodex', filters});
        if (choice.canceled || !choice.filePath) return success({cancelled: true});
        await atomicWrite(choice.filePath, data.content);
        return success({saved: true});
      }
      if (method === 'configBackup.importFile') {
        const choice = await dialog.showOpenDialog(windowHandle(), {title: '导入 Nodex 配置', properties: ['openFile'], filters});
        if (choice.canceled || !choice.filePaths[0]) return success({cancelled: true});
        const bytes = await readRegular(choice.filePaths[0], MAX_BACKUP);
        return success({content: new TextDecoder('utf-8', {fatal: true}).decode(bytes)});
      }
      if (method === 'configBackup.readBackground') {
        const name = backgroundName(data.uri);
        if (!name) return failure('BACKGROUND_URI_INVALID', '仅允许读取 Nodex 管理的背景图片');
        const bytes = await readRegular(join(images, name), MAX_BACKGROUND);
        const extension = imageType(bytes);
        if (!extension || extension !== extname(name).slice(1)) {
          return failure('BACKGROUND_INVALID', '背景图片格式无效');
        }
        return success({base64: bytes.toString('base64'), extension});
      }
      if (method === 'configBackup.writeBackground') {
        if (typeof data.base64 !== 'string' || !data.base64 || data.base64.length > 4 * Math.ceil(MAX_BACKGROUND / 3)) {
          return failure('BACKGROUND_INVALID', '配置备份中的背景图片无效或超过大小限制');
        }
        const bytes = Buffer.from(data.base64, 'base64');
        const extension = imageType(bytes);
        if (!extension || extension !== data.extension || bytes.length > MAX_BACKGROUND || bytes.toString('base64') !== data.base64) {
          return failure('BACKGROUND_INVALID', '配置备份中的背景图片无效或超过大小限制');
        }
        // 数据仅写入应用管理目录，用户传入的名称只用于展示。
        const name = typeof data.name === 'string' ? data.name.slice(0, 200) : '背景图片';
        const file = `background-${randomUUID()}.${extension}`;
        await atomicWrite(join(images, file), bytes);
        return success({uri: ORIGIN + '/background/' + file, name});
      }
      return failure('UNSUPPORTED_METHOD', '配置备份操作无效');
    } catch {
      // 系统错误可能包含配置所在路径，回包只使用固定消息。
      return failure('BACKUP_FILE_ERROR', '无法读写配置备份文件，请检查文件大小、格式和权限');
    }
  };
}

module.exports = {BACKUP_WIRE_LIMIT, configBackup};
