/**
 * The server build: every file under src/ turned into JavaScript in dist/, the way `tsc -p .` writes it, one file at a
 * time with TypeScript's own transpiler — without type-checking, which held every type the packages declare in memory
 * at once (googleapis, twilio, the Prisma client…): past 2.5 GB, and Render's build stopped with "Exited with status
 * 134" from #649 on, so no update after it went live. Types are checked before committing (`npx tsc --noEmit -p .`,
 * CLAUDE.md), not on the build machine. Uses a few hundred MB and a few seconds.
 */
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const root = path.join(__dirname, '..');
const configPath = path.join(root, 'tsconfig.json');
const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, root);
const options = { ...parsed.options, declaration: false, declarationMap: false, noEmit: false, isolatedModules: true };
const srcDir = options.rootDir ?? path.join(root, 'src');
const outDir = options.outDir ?? path.join(root, 'dist');

let count = 0, failed = 0;
for (const file of parsed.fileNames) {
  if (file.endsWith('.d.ts')) continue;
  const rel = path.relative(srcDir, file);
  const out = path.join(outDir, rel.replace(/\.tsx?$/, '.js'));
  const r = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: options, fileName: file, reportDiagnostics: true });
  const errors = (r.diagnostics ?? []).filter(d => d.category === ts.DiagnosticCategory.Error);
  if (errors.length) {
    failed++;
    for (const d of errors) console.error(`${rel}: ${ts.flattenDiagnosticMessageText(d.messageText, '\n')}`);
    continue;
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, r.outputText);
  if (r.sourceMapText) fs.writeFileSync(`${out}.map`, r.sourceMapText);
  count++;
}
if (failed) { console.error(`[build] ${failed} file(s) could not be transpiled`); process.exit(1); }
console.log(`[build] ${count} files → ${path.relative(root, outDir)}/`);
