import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outdir = path.resolve(__dirname, '../media/dist');
const isDebug = process.argv.includes('--debug');
const shouldAnalyze = process.argv.includes('--analyze');

fs.rmSync(outdir, { force: true, recursive: true });

// Stub optional peer dependencies and unused heavy subsystems (Shiki 500+ langs,
// @pierre/highlights/diffs, @lobehub/charts) referenced via barrel exports so
// browser ESM output stays tiny, fast, and free of unresolved bare specifiers.
const unusedSubsystemsStubPlugin = {
  name: 'unused-subsystems-stub',
  setup(build) {
    build.onResolve(
      {
        filter:
          /^(maplibre-gl|pele|@lobehub\/fluent-emoji|@lobehub\/icons(\/.*)?|@splinetool\/runtime|shiki(\/.*)?|@shikijs\/.*|@pierre\/highlights(\/.*)?|@pierre\/diffs(\/.*)?|@lobehub\/charts(\/.*)?)$/,
      },
      (args) => ({
        namespace: 'unused-stub',
        path: args.path,
      }),
    );

    build.onLoad({ filter: /.*/, namespace: 'unused-stub' }, (args) => {
      if (args.path === '@lobehub/fluent-emoji') {
        return { contents: 'export const getEmoji = () => null; export default {};', loader: 'js' };
      }
      if (args.path === '@lobehub/icons/es/features/getLobeIconCDN') {
        return { contents: 'export const getLobeIconCDN = () => ""; export default getLobeIconCDN;', loader: 'js' };
      }
      if (args.path === '@lobehub/icons/es/toc') {
        return { contents: 'export const toc = []; export default toc;', loader: 'js' };
      }
      // Generic proxy stub so any named/default import in dead barrel branches resolves cleanly.
      return {
        contents: `
          const noop = () => null;
          export const render = () => ({ svg: '' });
          export const bundledLanguages = {};
          export const bundledThemes = {};
          export const createHighlighter = async () => ({ codeToHtml: () => '', getLoadedLanguages: () => [], loadLanguage: async () => {} });
          export const codeToHtml = async () => '';
          export const createJavaScriptRegexEngine = () => ({});
          export const createOnigurumaEngine = async () => ({});
          export const transformerNotationDiff = noop;
          export const transformerNotationErrorLevel = noop;
          export const transformerNotationFocus = noop;
          export const transformerNotationHighlight = noop;
          export const transformerNotationWordHighlight = noop;
          export const loadTheme = async () => ({});
          export const highlight = () => [];
          export const codeToTokens = () => ({ tokens: [] });
          export const isSupportedLanguage = () => false;
          export const registerCustomTheme = noop;
          export const resolveTheme = async () => ({});
          export const MultiFileDiff = noop;
          export const PatchDiff = noop;
          export const AreaChart = noop;
          export const BarChart = noop;
          export const LineChart = noop;
          export const DonutChart = noop;
          export const PieChart = noop;
          export default {};
        `,
        loader: 'js',
      };
    });
  },
};

const result = await esbuild.build({
  assetNames: 'assets/[name]-[hash]',
  bundle: true,
  chunkNames: 'chunks/[name]-[hash]',
  define: {
    'process.env.NODE_ENV': isDebug ? '"development"' : '"production"',
  },
  entryPoints: [path.resolve(__dirname, 'src/main.tsx')],
  format: 'esm',
  loader: {
    '.gif': 'file',
    '.jpeg': 'file',
    '.jpg': 'file',
    '.png': 'file',
    '.svg': 'file',
    '.ttf': 'file',
    '.webp': 'file',
    '.woff': 'file',
    '.woff2': 'file',
  },
  metafile: shouldAnalyze,
  minify: !isDebug,
  outdir,
  platform: 'browser',
  plugins: [unusedSubsystemsStubPlugin],
  sourcemap: isDebug,
  splitting: true,
  target: ['es2022', 'chrome120'],
});

if (shouldAnalyze && result.metafile) {
  console.log(await esbuild.analyzeMetafile(result.metafile, { verbose: false }));
}
