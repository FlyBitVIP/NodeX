import {CLIENT_LIMITS} from '@nodex/contracts';
import {ClientError, record, requiredText} from './native';

export function editorSession(payload: Record<string, unknown>): string {
  const session = requiredText(payload.session, '编辑器会话');
  if (session.length > 128 || /[\u0000-\u0020\u007f]/.test(session)) throw new ClientError('编辑器会话无效', 'EDITOR_SESSION');
  return session;
}

export function editorPayload(name: string, input: Record<string, unknown>): Record<string, unknown> {
  const session = editorSession(input);
  if (name === 'closeEditor') return {session};
  if (name === 'findEditor' || name === 'replaceEditor') {
    const query = typeof input.query === 'string' ? input.query : '';
    if (!query.length || query.length > CLIENT_LIMITS.editorQueryUnits || query.includes('\0')) throw new ClientError('查找内容无效或过长', 'INVALID_INPUT');
    for (const flag of ['caseSensitive', 'wholeWord', 'all']) if (input[flag] !== undefined && typeof input[flag] !== 'boolean') throw new ClientError('查找选项无效', 'INVALID_INPUT');
    if (input.direction !== undefined && !['next', 'previous'].includes(String(input.direction))) throw new ClientError('查找方向无效', 'INVALID_INPUT');
    if (name === 'replaceEditor' && (typeof input.replacement !== 'string' || input.replacement.length > CLIENT_LIMITS.documentUnits || input.replacement.includes('\0'))) throw new ClientError('替换内容无效或过长', 'INVALID_INPUT');
    return {session, query, caseSensitive: input.caseSensitive === true, wholeWord: input.wholeWord === true,
      ...(name === 'findEditor' ? {direction: input.direction || 'next'} : {replacement: input.replacement, all: input.all === true})};
  }
  if (name === 'readEditor') {
    if (input.version !== undefined && (!Number.isSafeInteger(input.version) || Number(input.version) < 0)) throw new ClientError('编辑器版本无效', 'INVALID_INPUT');
    return {session, ...(input.version === undefined ? {} : {version: input.version})};
  }
  const rect = record(input.rect);
  if (!['x', 'y', 'width', 'height'].every(key => Number.isFinite(rect[key]) && Number(rect[key]) >= 0 && Number(rect[key]) <= 100000)) throw new ClientError('编辑器位置无效', 'INVALID_INPUT');
  const position = {x: rect.x, y: rect.y, width: rect.width, height: rect.height};
  if (name === 'layoutEditor') {
    if (input.dark !== undefined && typeof input.dark !== 'boolean') throw new ClientError('编辑器主题值无效', 'INVALID_INPUT');
    return {session, rect: position, ...(typeof input.visible === 'boolean' ? {visible: input.visible} : {}), ...(input.showFind === true ? {showFind: true} : {}), ...(input.dark === undefined ? {} : {dark: input.dark})};
  }
  if (typeof input.content !== 'string' || input.content.length > CLIENT_LIMITS.documentUnits || typeof input.readOnly !== 'boolean' || typeof input.dark !== 'boolean') throw new ClientError('编辑器内容或显示设置无效', 'INVALID_INPUT');
  if (input.language !== undefined && input.language !== 'javascript' && input.language !== 'yaml') throw new ClientError('编辑器语言无效', 'INVALID_INPUT');
  return {session, content: input.content, readOnly: input.readOnly, dark: input.dark, rect: position,
    ...(typeof input.visible === 'boolean' ? {visible: input.visible} : {}),
    ...(input.language && {language: input.language})};
}
