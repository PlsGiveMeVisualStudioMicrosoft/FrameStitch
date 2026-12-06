// Builds the portable Windows app into dist/FrameStitch-win32-x64/
// (works from Windows, Linux or macOS; no installer, no code signing).
import { packager } from '@electron/packager';

const paths = await packager({
  dir: '.',
  out: 'dist',
  name: 'FrameStitch',
  executableName: 'FrameStitch',
  platform: 'win32',
  arch: 'x64',
  asar: true,
  prune: true,
  overwrite: true,
  ignore: [/^\/dist($|\/)/, /^\/scripts($|\/)/, /^\/\.git/, /^\/\.gitignore$/],
});
console.log(`Built ${paths.join(', ')}`);
