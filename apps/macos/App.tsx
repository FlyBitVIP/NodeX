import React from 'react';
import {NativeEventEmitter, NativeModules} from 'react-native';
import {DesktopTrayApp, type TrayBridge} from '../shared/DesktopTrayApp';

function getBridge(): TrayBridge | undefined {
  const native = NativeModules.NodexMacTray;
  if (!native) return;
  const events = new NativeEventEmitter(native);
  return {
    setTrayCommands: flags => native.setCommands(flags),
    onTrayCommand: handler => events.addListener('NodexTrayCommand', handler),
    finishTrayCommand: show => native.finishCommand(show),
    onWindowHidden: handler => events.addListener('NodexWindowHidden', handler),
    onWindowRestored: handler => events.addListener('NodexWindowRestored', handler),
    setWindowRestoreEvents: enabled => native.setWindowRestoreEvents(enabled),
  };
}

export default function App() {
  return <DesktopTrayApp getBridge={getBridge} />;
}
