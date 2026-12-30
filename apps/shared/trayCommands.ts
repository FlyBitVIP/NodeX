import type {ClientController, ClientState} from '@nodex/contracts';

// Windows 和 macOS 的原生菜单共用这些位，只在菜单状态变化时通知宿主。
export const trayBits = {
  running: 1, power: 2, mode: 4, rule: 8, global: 16, direct: 32,
  startup: 64, autoEnabled: 128, changingCore: 512,
};

export function trayFlags(state: ClientState): number {
  if (!state.ready) return 0;
  const {core, busy, startup} = state;
  const observed = state.coreObserved && !state.coreError;
  const running = core.state === 'running' || core.state === 'stopping';
  const changing = !!(busy.start || busy.stop || core.state === 'starting' || core.state === 'stopping');
  let flags = changing ? trayBits.changingCore : 0;
  if (observed) {
    if (running) flags |= trayBits.running;
    if (!changing && (running || state.activeProfileId)) flags |= trayBits.power;
    // 内核停止时也接受 core.mode，菜单中的当前模式来自内核快照。
    flags |= trayBits[core.mode];
    if (!changing && !busy.setMode) flags |= trayBits.mode;
  }
  if (startup?.enabled) flags |= trayBits.autoEnabled;
  if (startup?.supported && !busy.setStartup && !busy.loadStartup) flags |= trayBits.startup;
  return flags;
}

/** 原生只传明确意图；执行前检查最新快照，过期的“启动”不会反向变为“停止”。 */
export async function runTrayCommand(client: ClientController, action: string, group: string | undefined) {
  const state = client.getState();
  const flags = trayFlags(state);
  if (action === 'start' || action === 'stop') {
    if ((flags & trayBits.power) && (action === 'stop') === !!(flags & trayBits.running)) await client.command(action);
  } else if (action === 'rule' || action === 'global' || action === 'direct') {
    if ((flags & trayBits.mode) && action !== state.core.mode) {
      await client.command('setMode', {mode: action, ...(action === 'global' && group && group !== 'GLOBAL' ? {group} : {})});
    }
  } else if (action === 'autoOn' || action === 'autoOff') {
    const enabled = action === 'autoOn';
    if ((flags & trayBits.startup) && enabled !== !!state.startup?.enabled) await client.command('setStartup', {enabled});
  }
}
