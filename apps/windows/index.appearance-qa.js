import 'react-native-url-polyfill/auto';
import React, {useEffect, useState} from 'react';
import {AppRegistry, Text, View} from 'react-native';
import {INITIAL_CORE} from '@nodex/contracts';
import {createClient} from '@nodex/client';
import {NodexApp} from '@nodex/ui';
import {nativeTransport} from '../shared/native';

const client = createClient({async invoke(method, raw) {
  const input = JSON.parse(raw);
  if (method.startsWith('appearance.background.') || method === 'window.state') return nativeTransport.invoke(method, raw);
  if (method === 'storage.set' || method === 'storage.get') {
    const answer = await nativeTransport.invoke(method, JSON.stringify({...input, key: 'isolated.appearance.qa.20261123.' + input.key}));
    if (method === 'storage.get' && input.key === 'nodex.client.v1' && JSON.parse(answer).data?.value == null) {
      return JSON.stringify({ok: true, data: {value: {version: 1, theme: 'light', appearance: {backgroundOpacity: .35}, profiles: []}}});
    }
    return answer;
  }
  const data = method === 'core.snapshot' ? {...INITIAL_CORE, instanceId: 'isolated-appearance-qa', generation: 1}
    : method === 'settings.sync' ? {settings: input.settings, validationLevel: 'structure'}
    : method === 'links.poll' ? [] : {};
  return JSON.stringify({ok: true, data});
}}, {platform: 'windows', pollIntervalMs: 0, autoUpdateIntervalMs: 0});

function Fixture() {
  const [message, setMessage] = useState('Awaiting wallpaper');
  useEffect(() => {
    globalThis.notifyAppearanceQA = incoming => setMessage(previous => (previous + '\n' + incoming).split('\n').slice(-4).join('\n'));
    return () => {delete globalThis.notifyAppearanceQA;};
  }, []);
  return <View style={{flex: 1}}>
    <NodexApp client={client} />
    <View pointerEvents="none" style={{position: 'absolute', right: 20, bottom: 20, padding: 8, backgroundColor: '#001932'}}>
      <Text style={{color: 'white', fontSize: 13}}>{message}</Text>
    </View>
  </View>;
}
AppRegistry.registerComponent('NodexDesktop', () => Fixture);
