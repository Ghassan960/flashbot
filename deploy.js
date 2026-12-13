// Deploys FlashBot.sol from YOUR wallet. Usage: npm run deploy
require('dotenv').config({ path: process.env.ENV_FILE || '.env', quiet: true });
const fs = require('fs');
const { ethers } = require('ethers');
const { compile } = require('./compile');

async function main() {
  const cfg = JSON.parse(fs.readFileSync(process.env.CONFIG || 'config.json', 'utf8'));
  if (!process.env.RPC_URL || !process.env.PRIVATE_KEY) throw new Error('Set RPC_URL and PRIVATE_KEY in .env');
  const provider = new ethers.JsonRpcProvider(process.env.RPC_URL);
  const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
  const net = await provider.getNetwork();
  console.log(`Chain ${net.chainId} | wallet ${wallet.address} | ${ethers.formatEther(await provider.getBalance(wallet.address))} ETH`);
  const { FlashBot } = compile(['contracts/FlashBot.sol']);
  const weth = cfg.baseTokens.find((t) => t.symbol === 'WETH');
  if (!weth) throw new Error('config.baseTokens must include WETH');
  const c = await new ethers.ContractFactory(FlashBot.abi, FlashBot.bytecode, wallet).deploy(cfg.aavePoolAddressesProvider, weth.address);
  await c.waitForDeployment();
  const addr = await c.getAddress();
  console.log(`\nFlashBot deployed at ${addr}\nAdd to .env:\nCONTRACT_ADDRESS=${addr}`);
}
main().catch((e) => { console.error(e.shortMessage || e.message); process.exit(1); });
