/** 读取失败时草稿状态未知。只让当前文档的用户确认决定是否放弃，旧会话不能关闭新文档。 */
export async function requestEditorLeave(options: {
  original: string;
  read: () => Promise<string | undefined>;
  current: () => boolean;
  leave: () => void;
  confirm: (title: string, message: string, action: () => void) => void;
}) {
  const finish = () => {if (options.current()) options.leave();};
  let value: string | undefined;
  try {value = await options.read();} catch { /* 浏览器可能已退出，不能把最后一份旧快照当作当前草稿。 */ }
  if (!options.current()) return;
  if (value === undefined) {
    options.confirm('无法读取编辑器，仍要离开？', '尚未保存的修改可能会丢失。取消后可以重试读取。', finish);
  } else if (value !== options.original) {
    options.confirm('放弃未保存的修改？', '返回后将保留上次保存的配置。', finish);
  } else finish();
}
