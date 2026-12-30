// 仅 Linux 浏览器入口通过此兼容层调用 React Native API。
export * from 'react-native-web';

export const Clipboard = {
  setString(text: string) { void window.nodexDesktop.invoke('platform.copyText', JSON.stringify({text})); },
};

export const BackHandler = {
  addEventListener(_event: string, handler: () => boolean | null | undefined) {
    const onBack = (event: KeyboardEvent) => {
      if (!event.defaultPrevented && event.key === 'Escape' && handler()) event.preventDefault();
    };
    window.addEventListener('keydown', onBack);
    return {remove: () => window.removeEventListener('keydown', onBack)};
  },
};

export const TurboModuleRegistry = {get: () => null};
export const requireNativeComponent = () => undefined;
