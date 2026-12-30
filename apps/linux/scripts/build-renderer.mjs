import {build} from 'esbuild';
import {copyFile, mkdir} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const source = join(project, 'src');
const output = join(project, 'dist', 'renderer');
await mkdir(output, {recursive: true});
const {warnings} = await build({
  absWorkingDir: project,
  entryPoints: [join(source, 'renderer.tsx')],
  outfile: join(output, 'renderer.js'),
  bundle: true,
  minify: true,
  jsx: 'automatic',
  platform: 'browser',
  target: 'chrome130',
  define: {'process.env.NODE_ENV': '"production"', '__DEV__': 'false'},
  resolveExtensions: ['.web.tsx', '.web.ts', '.web.js', '.tsx', '.ts', '.jsx', '.js', '.json'],
  loader: {'.png': 'file', '.jpg': 'file', '.svg': 'file', '.ttf': 'file'},
  assetNames: 'assets/[name]-[hash]',
  plugins: [{
    name: 'nodex-react-native-web',
    setup(builder) {
      builder.onResolve({filter: /^react-native$/}, () => ({path: join(source, 'react-native-compat.ts')}));
    },
  }],
});
if (warnings.length) throw new Error('Linux 界面构建存在告警');
await Promise.all([
  ...['index.html', 'window.css'].map(file => copyFile(join(source, file), join(output, file))),
  copyFile(resolve(project, '../../packages/ui/src/assets/icons/nodex.png'), join(project, 'dist', 'icon.png')),
]);
