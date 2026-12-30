/** 组合设置可以有多行文本和开关。输入时刷新整个组合的界面草稿，在失焦时提交最新的完整项。 */
export class SettingEdits {
  private input?: string;
  private readonly pending = new Map<string, {input: string; save: () => void}>();

  type(input: string, change: () => void) {
    this.input = input;
    try {change();} finally {this.input = undefined;}
  }

  submit(key: string, save: () => void) {
    if (this.input) {
      this.pending.set(key, {input: this.input, save});
      return;
    }
    // 删除行、切换开关等操作已包含最新文本，后到的原输入框失焦不能再把它覆盖回去。
    this.pending.delete(key);
    save();
  }

  flush(input?: string) {
    for (const [key, edit] of this.pending) {
      if (input && edit.input !== input) continue;
      this.pending.delete(key);
      edit.save();
    }
  }

  discardSection(section: string) {
    for (const key of this.pending.keys()) {
      if (key.startsWith(section + '.')) this.pending.delete(key);
    }
  }
}
