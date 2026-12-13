// Compiles Solidity files with the bundled solc (no internet needed).
const fs = require('fs');
const path = require('path');
const solc = require('solc');

function compile(files) {
  const sources = {};
  for (const f of files) sources[path.basename(f)] = { content: fs.readFileSync(f, 'utf8') };
  const input = {
    language: 'Solidity',
    sources,
    settings: {
      optimizer: { enabled: true, runs: 200 },
      // 'shanghai' runs on Arbitrum One and on the local ganache test chain
      // (newer solc defaults to 'cancun'/'prague', which ganache cannot run).
      evmVersion: 'shanghai',
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
    },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (out.errors || []).filter((e) => e.severity === 'error');
  if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join('\n'));
  const result = {};
  for (const file of Object.keys(out.contracts)) {
    for (const [name, c] of Object.entries(out.contracts[file])) {
      result[name] = { abi: c.abi, bytecode: '0x' + c.evm.bytecode.object };
    }
  }
  return result;
}

module.exports = { compile };
