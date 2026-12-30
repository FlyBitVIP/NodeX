import {normalizeCustomChainHop} from '@nodex/client';
import type {ProxyChain, ProxyChainCustomHop, ProxyChainView, ProxyNode, SubscriptionProxyChain} from '@nodex/contracts';

export interface ChainHopDraft {
  mode: 'subscription' | ProxyChainCustomHop['type'];
  profileId: string;
  node: string;
  server: string;
  port: string;
  username: string;
  password: string;
}

export interface ProxyChainDraft {
  name: string;
  entry: ChainHopDraft;
  exit: ChainHopDraft;
}

export function subscriptionChainRows(snapshot: ProxyChainView, runtimeNodes?: readonly ProxyNode[]): SubscriptionProxyChain[] {
  const chains = new Map(snapshot.subscriptionChains?.map(chain => [chain.name, chain]));
  const localNames = new Set(snapshot.chains.filter(chain => chain.enabled && !snapshot.unavailable?.[chain.id]).map(chain => chain.name));
  // 外部代理集合的成员由内核解析，本地链路使用独立的可编辑记录。
  for (const node of runtimeNodes ?? []) {
    if (node.providerName && node.dialerProxy && !localNames.has(node.name)) {
      chains.set(node.name, {name: node.name, firstHop: node.dialerProxy});
    }
  }
  return [...chains.values()];
}

function hopDraft(profileId: string, node: string, custom?: ProxyChainCustomHop): ChainHopDraft {
  return {
    mode: custom?.type ?? 'subscription', profileId, node,
    server: custom?.server ?? '',
    port: custom ? String(custom.port) : '',
    username: custom?.username ?? '',
    password: custom?.password ?? '',
  };
}

export function chainDraft(chain: ProxyChain, owner: string): ProxyChainDraft {
  return {
    name: chain.name,
    entry: hopDraft(chain.firstHopProfileId ?? owner, chain.firstHop, chain.customFirstHop),
    exit: hopDraft(chain.exitProfileId ?? owner, chain.exit, chain.customExit),
  };
}

export function chainNodeChoices(snapshot: ProxyChainView, draft: ProxyChainDraft, owner: string, originalName: string) {
  const entry = snapshot.profiles.find(profile => profile.id === draft.entry.profileId);
  const exit = snapshot.profiles.find(profile => profile.id === draft.exit.profileId);
  // 切换为手动模式后，暂存的订阅选择不能再排除另一侧的同名节点。
  const sameSource = draft.entry.mode === 'subscription' && draft.exit.mode === 'subscription'
    && draft.entry.profileId === draft.exit.profileId;
  const entryNodes = (entry?.entries ?? entry?.nodes ?? []).filter(node =>
    !(entry?.id === owner && (node === originalName || node === draft.name.trim())) &&
    !(sameSource && node === draft.exit.node));
  const exitNodes = (exit?.nodes ?? []).filter(node => !(sameSource && node === draft.entry.node));
  return {entryNodes, exitNodes};
}

const invalidControl = /[\x00-\x1f\x7f]/u;

function manualHop(draft: ChainHopDraft) {
  if (draft.mode === 'subscription' || !/^\d{1,5}$/u.test(draft.port)) return;
  return normalizeCustomChainHop({
    type: draft.mode, server: draft.server, port: Number(draft.port), username: draft.username, password: draft.password,
  });
}

export function normalizeChainDraft(chain: ProxyChain, draft: ProxyChainDraft, snapshot: ProxyChainView, owner: string): {
  nameTaken: boolean; entryNodes: string[]; exitNodes: string[]; entryValid: boolean; exitValid: boolean; chain?: ProxyChain;
} {
  const name = draft.name.trim();
  const nameTaken = snapshot.chains.some(item => item.id !== chain.id && item.name === name)
    || snapshot.subscriptionChains?.some(item => item.name === name) === true
    || snapshot.targets?.includes(name) === true;
  const {entry, exit} = draft;
  const {entryNodes, exitNodes} = chainNodeChoices(snapshot, draft, owner, chain.name);
  const customFirstHop = manualHop(entry);
  const customExit = manualHop(exit);
  const entryValid = entry.mode === 'subscription' ? entryNodes.includes(entry.node) : !!customFirstHop;
  const exitValid = exit.mode === 'subscription' ? exitNodes.includes(exit.node) : !!customExit;
  const options = {nameTaken, entryNodes, exitNodes, entryValid, exitValid};
  if (!name || name.includes(',') || invalidControl.test(name) || nameTaken || !entryValid || !exitValid) return options;
  // 仅提交当前模式的值。切回订阅时不能留下手动凭据，切到手动时也不能保留跨订阅依赖。
  return {
    ...options,
    chain: {
      id: chain.id, name, enabled: chain.enabled,
      ...(customFirstHop ? {firstHop: '', customFirstHop}
        : {firstHop: entry.node, firstHopProfileId: entry.profileId === owner ? undefined : entry.profileId}),
      ...(customExit ? {exit: '', customExit}
        : {exit: exit.node, exitProfileId: exit.profileId === owner ? undefined : exit.profileId}),
    },
  };
}
