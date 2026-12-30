import React from 'react';
import {NativeModules, TurboModuleRegistry, type TurboModule} from 'react-native';
import {DesktopTrayApp, type TrayBridge} from '../shared/DesktopTrayApp';

function getBridge(): TrayBridge | undefined {
  return TurboModuleRegistry.get<TrayBridge & TurboModule>('NodexBridge') ?? NativeModules.NodexBridge;
}

export default function App() {
  return <DesktopTrayApp getBridge={getBridge} />;
}
