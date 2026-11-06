// Run the existing JavaScriptCore-style suite on any platform with Node.js.
const fs = require('node:fs');
const vm = require('node:vm');
const context = vm.createContext({ print: console.log, TextDecoder, TextEncoder });
context.load = file => vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
context.load('test/smoke.js');
if (context.failures) process.exitCode = 1;
